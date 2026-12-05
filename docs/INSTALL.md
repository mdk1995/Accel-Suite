# Installing Accel Suite

Accel Suite is a Windows app for editing mouse acceleration curves, tuning DPI
and running **Dynamic Directional Aim (DDA)**. It drives the signed RawAccel
driver; it never installs or modifies a driver itself.

## 1. Install RawAccel first

1. Download RawAccel **1.7.x** from its official releases page:
   <https://github.com/RawAccelOfficial/rawaccel/releases>
2. Run its installer and reboot when asked (the driver loads at boot).
3. Open `rawaccel.exe` once so it creates `settings.json`.

Accel Suite looks for RawAccel and its `writer.exe`; if RawAccel is missing or
a different settings format is found, applying is refused and nothing is written.

## 2. Install Accel Suite

1. Run `Accel Suite_0.1.0_x64-setup.exe`.
2. Windows SmartScreen may warn because the installer isn't code-signed yet:
   choose **More info → Run anyway** if you trust where you got it.
3. The installer installs for the current user (no admin needed), adds a Start
   menu entry, and downloads the WebView2 runtime only if it's missing
   (Windows 11 already has it).

To uninstall: **Settings → Apps → Installed apps → Accel Suite → Uninstall**.
Your profiles and DDA runs stay in `%APPDATA%\app.accelsuite.desktop` unless
you delete that folder.

## 3. Updating

There's no automatic updater yet. To update, run the newer setup exe; it
replaces the old version and keeps your profiles and runs.

## 4. First steps

- **Curve tab:** pick a curve type or drag custom points, then **Apply**.
- **DDA tab:** set your game's sensitivity, DPI and FOV, play a few runs, then
  apply the suggestion under Precision tuning. Each new run is compared with
  the previous one (+/− accuracy, precision and every setting).
- **DPI tab:** scan, connect to your mouse, type a DPI and set it. Works with
  mice that have an OpenMouse driver; close the maker's own software first so
  the two don't fight over the mouse.
- **Setup tab:** theme, transparency and window glass.

## Other programs and sources

| Program | What Accel Suite uses it for | Source | License |
| --- | --- | --- | --- |
| RawAccel | Acceleration driver and `writer.exe`, which applies settings. Installed separately. | <https://github.com/RawAccelOfficial/rawaccel> | MIT |
| OpenMouse protocol (`@openmouse/protocol`) | Reading and setting DPI on supported mice. Bundled. | <https://github.com/OpenMouse-Project/mouse-protocol> | AGPL-3.0-or-later |
| OpenMouse Bridge | Optional local service for DPI (detected on `127.0.0.1:17846`). Installed separately, not bundled. | <https://github.com/OpenMouse-Project> | not yet published |
| Tauri | App framework | <https://github.com/tauri-apps/tauri> | MIT / Apache-2.0 |
| Microsoft WebView2 | Renders the interface | <https://developer.microsoft.com/microsoft-edge/webview2/> | Microsoft |

Accel Suite itself is open source under AGPL-3.0-or-later, matching the
OpenMouse protocol package it bundles.
