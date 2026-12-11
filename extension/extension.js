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

export default class SafeSerialExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._isConnected = false;
        this._readerProc = null;
        this._readerStream = null;
        this._readCancellable = null;
        this._plugDebounceId = null;
        this._sendDebounceId = null;
        this._saveDebounceId = null;
        this._devMonitorTimerId = null;
        this._lastValue = null;
        this._updatingFromSerial = false;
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

        // Start locked/dimmed until device is detected
        this._updateConnectionState(false);

        this._sliderSignalId = this._slider.connect('notify::value', () => {
            const value = Math.round(this._slider.value * MAX_VALUE);

            if (value === this._lastValue) return;
            this._lastValue = value;

            this._valueLabel.set_text(`${value}%`);

            // Only transmit to microcontroller if changed by user (not incoming serial)
            if (!this._updatingFromSerial) {
                this._scheduleSerialSend(value);
            }

            this._scheduleSaveSetting(value);
        });

        this._indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._indicator.menu.addAction('Settings', () => this.openPreferences());
        Main.panel.addToStatusArea(this.uuid, this._indicator);

        // 3. Reconnect automatically if user changes Serial Port in Preferences
        this._settingsSignalId = this._settings.connect('changed::serial-port', () => {
            this._disconnectDevice(false);
            this._connectDevice(false, true);
        });

        // 4. Monitor /dev/serial/by-id for USB hot-plugging
        this._setupMonitors();

        // 5. Connect silently on startup if already plugged in
        this._connectDevice(false, false);
    }

    disable() {
        this._disconnectDevice(false);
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
        if (this._sendDebounceId) {
            GLib.Source.remove(this._sendDebounceId);
            this._sendDebounceId = null;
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
        this._isConnected = connected;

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
                    this._scheduleConnect();
                } else if (eventType === Gio.FileMonitorEvent.DELETED) {
                    this._disconnectDevice(true);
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
                            this._scheduleConnect();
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
        if (!this._isConnected) {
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

    _scheduleConnect() {
        if (this._plugDebounceId) {
            GLib.Source.remove(this._plugDebounceId);
        }

        this._plugDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            this._plugDebounceId = null;
            this._connectDevice(true, true);
            return GLib.SOURCE_REMOVE;
        });
    }

    _connectDevice(syncSavedValue, notifyUser) {
        this._disconnectDevice(false);

        const port = this._settings.get_string('serial-port');
        if (!port || !Gio.File.new_for_path(port).query_exists(null)) return;

        this._updateConnectionState(true);

        if (notifyUser) {
            Main.notify(this.metadata.name, 'USB serial device connected');
        }

        // Start a subprocess reader so GNOME Shell never holds a raw TTY file descriptor
        this._startReaderSubprocess(port);

        if (syncSavedValue && this._settings) {
            const savedValue = Math.max(0, Math.min(MAX_VALUE, this._settings.get_int('slider-value')));
            this._sendSerialOnce(`${savedValue}\n`);
        }
    }

    _disconnectDevice(notifyUser) {
        const wasConnected = this._isConnected;
        if (this._sendDebounceId) {
            GLib.Source.remove(this._sendDebounceId);
            this._sendDebounceId = null;
        }
        this._stopReaderSubprocess();
        this._updateConnectionState(false);
        if (wasConnected && notifyUser) {
            Main.notify(this.metadata.name, 'USB serial device disconnected');
        }
    }

    _startReaderSubprocess(port) {
        this._stopReaderSubprocess();

        try {
            const safePort = port.replace(/'/g, "'\\''");
            const cmd = `stty -F '${safePort}' 115200 raw -echo && exec cat '${safePort}'`;

            this._readerProc = Gio.Subprocess.new(
                ['/bin/bash', '-c', cmd],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );

            const stdoutPipe = this._readerProc.get_stdout_pipe();
            this._readerStream = new Gio.DataInputStream({base_stream: stdoutPipe});
            this._readCancellable = new Gio.Cancellable();

            this._readNextLine();
        } catch (e) {
            console.error(`Failed to start serial reader subprocess: ${e.message}`);
        }
    }

    _stopReaderSubprocess() {
        if (this._readCancellable) {
            this._readCancellable.cancel();
            this._readCancellable = null;
        }

        if (this._readerStream) {
            try {
                this._readerStream.close(null);
            } catch (e) {
                // Ignore stream close errors
            }
            this._readerStream = null;
        }

        if (this._readerProc) {
            try {
                this._readerProc.force_exit();
            } catch (e) {
                // Process already exited
            }
            this._readerProc = null;
        }
    }

    _readNextLine() {
        if (!this._readerStream || !this._readCancellable) return;

        this._readerStream.read_line_async(GLib.PRIORITY_DEFAULT, this._readCancellable, (stream, res) => {
            try {
                const [lineBytes] = stream.read_line_finish(res);

                // EOF: cat exited cleanly when the USB device was unplugged
                if (lineBytes === null) {
                    return;
                }

                const line = this._decoder.decode(lineBytes).trim();
                this._handleIncomingLine(line);

                this._readNextLine();
            } catch (e) {
                if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                    console.error(`Serial pipe read error: ${e.message}`);
                }
            }
        });
    }

    _handleIncomingLine(line) {
        const match = line.match(/(\d+)/);
        if (!match) return;

        const incoming = parseInt(match[1], 10);
        if (isNaN(incoming) || incoming < 0 || incoming > MAX_VALUE) return;

        this._updatingFromSerial = true;
        try {
            const normalizedLevel = incoming / MAX_VALUE;
            this._slider.value = normalizedLevel;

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

    _scheduleSerialSend(value) {
        if (!this._isConnected) return;

        if (this._sendDebounceId) {
            GLib.Source.remove(this._sendDebounceId);
        }

        // Short 80ms debounce avoids spawning overlapping processes while dragging
        this._sendDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
            this._sendDebounceId = null;
            this._sendSerialOnce(`${value}\n`);
            return GLib.SOURCE_REMOVE;
        });
    }

    _sendSerialOnce(text) {
        if (!this._isConnected || !this._settings) return;

        const port = this._settings.get_string('serial-port');
        if (!port || !Gio.File.new_for_path(port).query_exists(null)) {
            this._disconnectDevice(true);
            return;
        }

        const safePort = port.replace(/'/g, "'\\''");
        const safeText = text.replace(/'/g, "'\\''");
        const cmd = `stty -F '${safePort}' 115200 raw -echo && printf '${safeText}' > '${safePort}'`;

        try {
            const proc = Gio.Subprocess.new(
                ['/bin/bash', '-c', cmd],
                Gio.SubprocessFlags.STDERR_PIPE
            );
            proc.communicate_utf8_async(null, null, null);
        } catch (e) {
            console.error(`Serial send error: ${e.message}`);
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