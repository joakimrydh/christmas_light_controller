import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const STEP_CHARS = '0123456789ABCDEFM'; // 17 steps: indices 0 through 16
const MAX_STEP = STEP_CHARS.length - 1; // 16

export default class PersistentSerialExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._serialStream = null;
        this._plugDebounceId = null;
        this._saveDebounceId = null;
        this._devMonitorTimerId = null;
        this._lastStep = null;
        this._encoder = new TextEncoder();

        // 1. Restore saved slider step (0 to 16)
        const savedStep = Math.max(0, Math.min(MAX_STEP, this._settings.get_int('slider-value')));
        this._lastStep = savedStep;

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
        this._slider = new Slider(savedStep / MAX_STEP);
        this._valueLabel = new St.Label({text: STEP_CHARS[savedStep]});

        this._sliderItem.add_child(this._slider);
        this._sliderItem.add_child(this._valueLabel);
        this._indicator.menu.addMenuItem(this._sliderItem);

        // Start locked/dimmed until serial stream opens
        this._updateConnectionState(false);

        this._sliderSignalId = this._slider.connect('notify::value', () => {
            const step = Math.round(this._slider.value * MAX_STEP);

            if (step === this._lastStep) return;
            this._lastStep = step;

            const charToSend = STEP_CHARS[step];
            this._valueLabel.set_text(charToSend);

            this._writeSerial(`${charToSend}\n`);
            this._scheduleSaveSetting(step);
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
        if (!this._serialStream) {
            return Clutter.EVENT_PROPAGATE;
        }

        const stepSize = 1 / MAX_STEP;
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
        const snappedStep = Math.round(clamped * MAX_STEP);
        const normalizedLevel = snappedStep / MAX_STEP;

        this._slider.value = normalizedLevel;

        Main.osdWindowManager.show(
            global.display.get_current_monitor(),
            this._icon.gicon,
            STEP_CHARS[snappedStep],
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

                    this._serialStream = file.append_to(Gio.FileCreateFlags.NONE, null);
                    this._updateConnectionState(true);

                    if (notifyUser) {
                        Main.notify(this.metadata.name, 'USB serial device connected');
                    }
                    if (syncSavedValue && this._settings) {
                        const savedStep = Math.max(0, Math.min(MAX_STEP, this._settings.get_int('slider-value')));
                        this._writeSerial('${STEP_CHARS[savedStep]}\n');
                    }
                } catch (e) {
                    console.error('Failed to open serial stream: ${e.message}');
                    this._serialStream = null;
                    this._updateConnectionState(false);
                }
            });
        } catch (e) {
            console.error('Failed to configure serial port: ${e.message}');
        }
    }

    _closeSerialPort(notifyUser) {
        const wasConnected = this._serialStream !== null;
        if (this._serialStream) {
            try {
                this._serialStream.close(null);
            } catch (e) {
                // Ignore errors if device was already physically unplugged
            }
            this._serialStream = null;
        }
        this._updateConnectionState(false);
        if (wasConnected && notifyUser) {
            Main.notify(this.metadata.name, 'USB serial device disconnected');
        }
    }
  
    _writeSerial(text) {
        if (!this._serialStream) return;
        try {
            const bytes = this._encoder.encode(text);
            this._serialStream.write_all(bytes, null);
            this._serialStream.flush(null);
        } catch (e) {
            console.error('Serial write error (device disconnected?): ${e.message}');
            this._closeSerialPort(true);
        }
    }
  
    _scheduleSaveSetting(step) {
        if (this._saveDebounceId) {
            GLib.Source.remove(this._saveDebounceId);
        }
        this._saveDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._saveDebounceId = null;
            if (this._settings) {
                this._settings.set_int('slider-value', step);
            }
            return GLib.SOURCE_REMOVE;
        });
    }
}