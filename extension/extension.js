import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const MAX_VALUE = 100;

export default class PersistentSerialExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._serialOut = null;
        this._serialIn = null;
        this._readCancellable = null;
        this._plugDebounceId = null;
        this._saveDebounceId = null;
        this._devMonitorTimerId = null;
        this._lastValue = null;
        this._updatingFromSerial = false;
        this._encoder = new TextEncoder();
        this._decoder = new TextDecoder();

        // 1. Restore saved slider value (0 to 100)
        const savedValue = Math.max(0, Math.min(MAX_VALUE, this._settings.get_int('slider-value')));
        this._lastValue = savedValue;

        // 2. Build Top Bar Indicator
        this._indicator = new PanelMenu.Button(0.0, this.metadata.name, false);
        this._icon = new St.Icon({
            icon_name: 'non-starred-symbolic',
            style_class: 'system-status-icon serial-disconnected',
        });
        this._indicator.add_child(this._icon);

        this._scrollSignalId = this._indicator.connect('scroll-event', (_actor, event) => {
            return this._onScroll(event);
        });

        this._sliderItem = new PopupMenu.PopupBaseMenuItem({activate: false});
        this._slider = new Slider(savedValue / MAX_VALUE);
        this._valueLabel = new St.Label({text: `${savedValue}%`});

        this._sliderItem.add_child(this._slider);
        this._sliderItem.add_child(this._valueLabel);
        this._indicator.menu.addMenuItem(this._sliderItem);

        // Start locked/dimmed until serial stream opens
        this._updateConnectionState(false);

        this._sliderSignalId = this._slider.connect('notify::value', () => {
            const value = Math.round(this._slider.value * MAX_VALUE);

            if (value === this._lastValue) return;
            this._lastValue = value;

            this._valueLabel.set_text(`${value}%`);

            // Only transmit to microcontroller if changed by user (not incoming serial)
            if (!this._updatingFromSerial) {
                this._writeSerial(`${value}\n`);
            }

            this._scheduleSaveSetting(value);
        });

        this._indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._indicator.menu.addAction('Settings', () => this.openPreferences());
        Main.panel.addToStatusArea(this.uuid, this._indicator);

        // 3. Reconnect automatically if user changes Serial Port in Preferences
        this._settingsSignalId = this._settings.connect('changed::serial-port', () => {
            this._closeSerialPort(false);
            this._openSerialPort(false, true);
        });

        // 4. Monitor /dev/serial/by-id for USB hot-plugging
        this._setupMonitors();

        // 5. Open silently on startup if already plugged in
        this._openSerialPort(false, false);
    }

    disable() {
        this._closeSerialPort(false);
        this._cleanupMonitors();

        if (this._indicator && this._scrollSignalId) {
            this._indicator.disconnect(this._scrollSignalId);
            this._scrollSignalId = null;
        }
        if (this._slider && this._sliderSignalId) {
            this._slider.disconnect(this._sliderSignalId);
            this._sliderSignalId = null;
        }
        if (this._settings && this._settingsSignalId) {
            this._settings.disconnect(this._settingsSignalId);
            this._settingsSignalId = null;
        }
        if (this._plugDebounceId) {
            GLib.Source.remove(this._plugDebounceId);
            this._plugDebounceId = null;
        }
        if (this._saveDebounceId) {
            GLib.Source.remove(this._saveDebounceId);
            this._saveDebounceId = null;
        }
        if (this._devMonitorTimerId) {
            GLib.Source.remove(this._devMonitorTimerId);
            this._devMonitorTimerId = null;
        }
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }

        this._icon = null;
        this._sliderItem = null;
        this._slider = null;
        this._valueLabel = null;
        this._settings = null;
    }

    _updateConnectionState(connected) {
        if (this._icon) {
            if (connected) {
                this._icon.remove_style_class_name('serial-disconnected');
                this._icon.add_style_class_name('serial-connected');
            } else {
                this._icon.remove_style_class_name('serial-connected');
                this._icon.add_style_class_name('serial-disconnected');
            }
        }

        if (this._sliderItem) {
            this._sliderItem.sensitive = connected;
        }
        if (this._slider) {
            this._slider.reactive = connected;
        }
    }

    _setupMonitors() {
        this._cleanupMonitors();

        const byIdDir = Gio.File.new_for_path('/dev/serial/by-id');
        if (byIdDir.query_exists(null)) {
            this._byIdMonitor = byIdDir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._byIdSignalId = this._byIdMonitor.connect('changed', (_monitor, file, _otherFile, eventType) => {
                const targetPort = this._settings.get_string('serial-port');
                if (file.get_path() !== targetPort) return;

                if (eventType === Gio.FileMonitorEvent.CREATED) {
                    this._scheduleOpenPort();
                } else if (eventType === Gio.FileMonitorEvent.DELETED) {
                    this._closeSerialPort(true);
                    this._setupMonitors();
                }
            });
        } else {
            const devDir = Gio.File.new_for_path('/dev');
            this._devMonitor = devDir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._devSignalId = this._devMonitor.connect('changed', (_monitor, file, _otherFile, eventType) => {
                if (eventType === Gio.FileMonitorEvent.CREATED && file.get_path() === '/dev/serial') {
                    if (this._devMonitorTimerId) {
                        GLib.Source.remove(this._devMonitorTimerId);
                    }
                    this._devMonitorTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                        this._devMonitorTimerId = null;
                        if (this._settings) {
                            this._setupMonitors();
                            this._scheduleOpenPort();
                        }
                        return GLib.SOURCE_REMOVE;
                    });
                }
            });
        }
    }

    _cleanupMonitors() {
        if (this._byIdMonitor) {
            if (this._byIdSignalId) {
                this._byIdMonitor.disconnect(this._byIdSignalId);
                this._byIdSignalId = null;
            }
            this._byIdMonitor.cancel();
            this._byIdMonitor = null;
        }
        if (this._devMonitor) {
            if (this._devSignalId) {
                this._devMonitor.disconnect(this._devSignalId);
                this._devSignalId = null;
            }
            this._devMonitor.cancel();
            this._devMonitor = null;
        }
    }

    _onScroll(event) {
        if (!this._serialOut) {
            return Clutter.EVENT_PROPAGATE;
        }

        const stepPercent = Math.max(1, Math.min(25, this._settings.get_int('scroll-step')));
        const stepSize = stepPercent / MAX_VALUE;
        const direction = event.get_scroll_direction();

        let newValue = this._slider.value;

        if (direction === Clutter.ScrollDirection.UP) {
            newValue += stepSize;
        } else if (direction === Clutter.ScrollDirection.DOWN) {
            newValue -= stepSize;
        } else if (direction === Clutter.ScrollDirection.SMOOTH) {
            const [, dy] = event.get_scroll_delta();
            newValue -= dy * stepSize;
        } else {
            return Clutter.EVENT_PROPAGATE;
        }

        const clamped = Math.max(0.0, Math.min(1.0, newValue));
        const snappedValue = Math.round(clamped * MAX_VALUE);
        const normalizedLevel = snappedValue / MAX_VALUE;

        this._slider.value = normalizedLevel;

        Main.osdWindowManager.show(
            global.display.get_current_monitor(),
            this._icon.gicon,
            `${snappedValue}%`,
            normalizedLevel
        );

        return Clutter.EVENT_STOP;
    }

    _scheduleOpenPort() {
        if (this._plugDebounceId) {
            GLib.Source.remove(this._plugDebounceId);
        }

        this._plugDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            this._plugDebounceId = null;
            this._openSerialPort(true, true);
            return GLib.SOURCE_REMOVE;
        });
    }

    _openSerialPort(syncSavedValue, notifyUser) {
        this._closeSerialPort(false);

        const port = this._settings.get_string('serial-port');
        const file = Gio.File.new_for_path(port);
        if (!port || !file.query_exists(null)) return;

        try {
            const proc = Gio.Subprocess.new(
                ['stty', '-F', port, '115200', 'raw', '-echo'],
                Gio.SubprocessFlags.STDERR_PIPE
            );

            proc.wait_async(null, (source, res) => {
                try {
                    source.wait_finish(res);
                    if (!source.get_successful()) {
                        console.error(`stty failed on ${port}`);
                        return;
                    }
                    // 1. Open persistent output stream for sending
                    this._serialOut = file.append_to(Gio.FileCreateFlags.NONE, null);
                    // 2. Open persistent input stream for reading button updates
                    const rawIn = file.read(null);
                    this._serialIn = new Gio.DataInputStream({base_stream: rawIn});
                    this._readCancellable = new Gio.Cancellable();
                    this._readNextLine();
                    this._updateConnectionState(true);
                    if (notifyUser) {
                        Main.notify(this.metadata.name, 'USB serial device connected');
                    }
                    if (syncSavedValue && this._settings) {
                        const savedValue = Math.max(0, Math.min(MAX_VALUE, this._settings.get_int('slider-value')));
                        this._writeSerial('${savedValue}\n');
                    }
                } catch (e) {
                    console.error('Failed to open serial stream: ${e.message}');
                    this._closeSerialPort(false);
                }
            });
        } catch (e) {
            console.error('Failed to configure serial port: ${e.message}');
        }
    }

    _readNextLine() {
        if (!this._serialIn || !this._readCancellable) return;
        this._serialIn.read_line_async(GLib.PRIORITY_DEFAULT, this._readCancellable, (stream, res) => {
            try {
                const [lineBytes] = stream.read_line_finish(res);
                // null indicates EOF (device disconnected)
                if (lineBytes === null) {
                    return;
                }
                const line = this._decoder.decode(lineBytes).trim();
                this._handleIncomingLine(line);
                // Queue the next async line read
                this._readNextLine();
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        console.error('Serial read error: ${e.message}');
                }
            }
        });
    }

    _handleIncomingLine(line) {
        // Extract an integer 0..100 (handles "75", "75\r", or "LEVEL:75")
        const match = line.match(/(\d+)/);
        if (!match) return;
        const incoming = parseInt(match[1], 10);
        if (isNaN(incoming) || incoming < 0 || incoming > MAX_VALUE) return;

        // Apply incoming hardware button level without echoing back over serial
        this._updatingFromSerial = true;
        try {
            const normalizedLevel = incoming / MAX_VALUE;
            this._slider.value = normalizedLevel;
            // Show OSD feedback when physical buttons change the level
            if (this._icon) {
                Main.osdWindowManager.show(
                    global.display.get_current_monitor(),
                    this._icon.gicon,
                    `${incoming}%`,
                    normalizedLevel
                );
            }
        } finally {
            this._updatingFromSerial = false;
        }
    }

    _closeSerialPort(notifyUser) {
        const wasConnected = this._serialOut !== null || this._serialIn !== null;
        if (this._readCancellable) {
            this._readCancellable.cancel();
            this._readCancellable = null;
        }
        if (this._serialIn) {
            try {
                this._serialIn.close(null);
            } catch (e) {
                // Ignore errors if already unplugged
            }
            this._serialIn = null;
        }
        if (this._serialOut) {
            try {
                this._serialOut.close(null);
            } catch (e) {
                // Ignore errors if already unplugged
            }
            this._serialOut = null;
        }
        this._updateConnectionState(false);
        if (wasConnected && notifyUser) {
            Main.notify(this.metadata.name, 'USB serial device disconnected');
        }
    }

    _writeSerial(text) {
        if (!this._serialOut) return;
        try {
            const bytes = this._encoder.encode(text);
            this._serialOut.write_all(bytes, null);
            this._serialOut.flush(null);
        } catch (e) {
            console.error('Serial write error (device disconnected?): ${e.message}');
            this._closeSerialPort(true);
        }
    }

    _scheduleSaveSetting(value) {
        if (this._saveDebounceId) {
            GLib.Source.remove(this._saveDebounceId);
        }
        this._saveDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._saveDebounceId = null;
            if (this._settings) {
                this._settings.set_int('slider-value', value);
            }
            return GLib.SOURCE_REMOVE;
        });
    }
}