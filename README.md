# Accel Suite

Accessible GUI for mouse acceleration curves (via the official, signed
[RawAccel](https://github.com/RawAccelOfficial/rawaccel) driver) and
mouse DPI (via [`@openmouse/protocol`](https://github.com/OpenMouse-Project/mouse-protocol)).

## A quick note from the Author

100% Vibecoded for transparency sake.
I'm just writing this to clarify my thoughts and reasoning behind Accel Suite.
The first of which is that I've seen other mouse acceleration programs that offer similar functionality but are either paid for or lock features behind paywalls.
The second reason is how RawAccel functions within it's LUT, I and other people probably do understand it with some difficulty but typing in coordinates to get a desired result is a little frustrating sometimes.
There are a couple other reasons, I'll try to keep it brief but the gist of it is that I wanted to unify dpi, acceleration and sensitivity into an easy to use free and open source program.

## An explanation of the DDA feature

DDA "Dynamic Dirrection Aim" is a hacked together attempt to emulate what Corsair is doing with PureVector.
I figured PureVector or at least the idea behind it is wonderful and something I've been interested in exploring in the past and feels like an extended expansion on the rotational sensor correction that is present in a lot of mice.
Using a very simple 3d aiming test you can find overshoot and undershoot among other variables like, time to target, precision, accuracy etc. It will then apply changes with sufficient data (160 flicks) to the left, right, up, down and even rotational data independently.
The next runs use that new value and basically aggregate and average out selected runs, to then provide directional sensitivity changes based on an internal algorithm.
To be honest I'm not entirely sure the feature will change anyone's aim drastically, after testing it for a few hours I only had recommended changes of less than a percent in any dirrection.
However it is to be noted that the less accurate and the worse the overall performance the higher the changes, so taking that into consideration there is the potential that this will help or affect new players much more than experienced players.

![Accel Suite's Curve tab: a custom spline curve with live mouse speed shown under it](docs/screenshot.png)

## How it works

| Part | How |
| --- | --- |
| Curves | Edits a copy of RawAccel's `settings.json` (profile 0, horizontal/whole args + Output DPI) and applies it with RawAccel's own `writer.exe`. The driver is never modified. |
| Custom curves | "Custom (points)": drag or type control points; a monotone-cubic, natural-cubic or linear spline runs through them and is sampled adaptively into RawAccel's lookup table (≤ 257 points, applied as sensitivity, typically < 0.01% from the spline). Order, spacing and ranges are validated before writing, since RawAccel itself doesn't check them. |
| Driver status | Read-only `GET_VERSION` ioctl on `\\.\rawaccel`. |
| Rate limit | Enforced by the RawAccel driver itself (`WRITE_DELAY = 1000` ms per write). |
| DPI | The OpenMouse WebHID drivers run unchanged on a WebHID stand-in (`src/hid-shim.ts`) backed by Rust hidapi sessions (`hid_session.rs`): report descriptors are parsed into WebHID collections, writes are routed to the collection that declares the report, and input reports stream as events. Connect, read and set DPI from the DPI tab. |
| OpenMouse Bridge | Optional, installed separately (no license published yet, so not bundled). Detected on `127.0.0.1:17846`. |
| Profiles | Saved as JSON in the app data folder. Per-game auto-switching is planned. |

Supported RawAccel version: **1.7.x**. If the settings format differs, apply
refuses and writes nothing.

## Prerequisites (Windows)

- Rust (stable) and Node.js 20+
- **Microsoft C++ Build Tools** with the "Desktop development with C++" workload (provides `link.exe`)
- WebView2 runtime (preinstalled on Windows 11)
- RawAccel 1.7 installed; open its GUI once so `settings.json` exists

## Run

```powershell
npm install
npm run tauri dev
```

Tests:

```powershell
npm test                      # UI logic: calibration schedule, metrics, fitting
cd src-tauri; cargo test      # settings patcher, run storage
```

Real end-to-end Apply against an installed RawAccel (writes the currently
active settings back unchanged, through `writer.exe` and the driver):

```powershell
cd src-tauri; $env:RAWACCEL_DIR = "C:\path\to\RawAccel"; cargo test -- --ignored real_apply
```

Analyse saved calibration runs from the command line: `npm run analyze`.

## License

AGPL-3.0-or-later (required by `@openmouse/protocol`). RawAccel is MIT and is
used unmodified as a separate install.
