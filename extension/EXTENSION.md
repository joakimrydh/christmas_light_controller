# GNOME Extension for controlling the christmas lights.

Small GNOME Extension that creates a star on the top bar that lets you select the 
light level with a slider or by scrolling with the pointer over the icon.

A settings window enables selection of the serial port, baud rate is fixed at 115200.

## Test

To test the extension during development, start a separate GNOME session:

```bash
dbus-run-session -- gnome-shell --nested --wayland
```

Open a terminal in the new session and enable/disable the extension

```bash
gnome-extensions enable christmas_light_controller@joakimrydh.github.io
gnome-extensions disable christmas_light_controller@joakimrydh.github.io
```

If there are schema updates, run the command below to re-pack it.

```bash
glib-compile-schemas ~/.local/share/gnome-shell/extensions/christmas_light_controller\@joakimrydh.github.io/schemas/
```

## Build

When building to deploy, run this command

```bash
gnome-extensions pack \
  --extra-source=prefs.js \
  --extra-source=stylesheet.css \
  --schema=schemas/org.gnome.shell.extensions.christmas_light_controller.gschema.xml \
  --force
```

## Install

Install using

```bash
gnome-extensions install --force christmas_light_controller@joakimrydh.github.io.shell-extension.zip
```

_(Might need to log out and back in—or restart your nested Wayland test shell—after installing a newly packaged extension so GNOME Shell loads the updated archive.)_
