import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class SerialSliderPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        this._devices = [];

        const page = new Adw.PreferencesPage();
        const group = new Adw.PreferencesGroup({
            title: 'Serial Connection',
            description: 'Select your persistent USB device (fixed at 115200 baud).',
        });
        page.add(group);

        const portModel = new Gtk.StringList();
        const portRow = new Adw.ComboRow({
            title: 'USB Device',
            model: portModel,
        });

        const refreshBtn = new Gtk.Button({
            icon_name: 'view-refresh-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Rescan USB serial devices',
            css_classes: ['flat'],
        });
        refreshBtn.connect('clicked', () => this._populatePorts(portModel, portRow, settings));
        portRow.add_suffix(refreshBtn);
        group.add(portRow);

        this._populatePorts(portModel, portRow, settings);

        portRow.connect('notify::selected', () => {
            const index = portRow.selected;
            if (index >= 0 && index < this._devices.length) {
                settings.set_string('serial-port', this._devices[index].fullPath);
            }
        });

        window.add(page);
    }

    _formatDeviceName(filename) {
        return filename
            .replace(/^usb-/, '')
            .replace(/-if\d+(-port\d+)?$/, '')
            .replace(/__/g, ' ')
            .replace(/_/g, ' ')
            .trim();
    }

    _populatePorts(model, comboRow, settings) {
        model.splice(0, model.get_n_items(), []);
        this._devices = [];

        try {
            const byIdDir = Gio.File.new_for_path('/dev/serial/by-id');
            if (byIdDir.query_exists(null)) {
                const enumerator = byIdDir.enumerate_children(
                    'standard::name',
                    Gio.FileQueryInfoFlags.NONE,
                    null
                );

                let info;
                while ((info = enumerator.next_file(null)) !== null) {
                    const filename = info.get_name();
                    this._devices.push({
                        label: this._formatDeviceName(filename),
                        fullPath: `/dev/serial/by-id/${filename}`,
                    });
                }

                this._devices.sort((a, b) => a.label.localeCompare(b.label));
            }
        } catch (e) {
            console.error(`Error scanning /dev/serial/by-id: ${e.message}`);
        }

        if (this._devices.length === 0) {
            model.append('No USB serial devices found');
            comboRow.set_selected(0);
            return;
        }

        this._devices.forEach(dev => model.append(dev.label));

        const savedPort = settings.get_string('serial-port');
        const savedIndex = this._devices.findIndex(dev => dev.fullPath === savedPort);
        comboRow.set_selected(savedIndex >= 0 ? savedIndex : 0);
    }
}
