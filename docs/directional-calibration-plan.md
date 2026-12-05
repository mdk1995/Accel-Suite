# Directional calibration — plan

Goal: a built-in, ~4-minute 3D aim test that measures how a player's aim
differs by direction and turns the result into a **static** RawAccel profile.
No Aimlabs, no extra installs, nothing running during play.

Inspired by the idea behind Corsair PureVector (per-direction sensitivity,
calibrated once). This is an independent implementation on top of RawAccel's
existing directional settings.

## What we can change (RawAccel 1.7, unmodified driver)

| Parameter | JSON key in settings.json (verify against template) | Meaning |
|---|---|---|
| Sensitivity `S` | `Output DPI` (÷1000) | overall multiplier |
| Y/X ratio | `Y/X output DPI ratio (vertical sens multiplier)` | vertical vs horizontal |
| L/R ratio | `L/R output DPI ratio (left sens multiplier)` | left vs right |
| U/D ratio | `U/D output DPI ratio (up sens multiplier)` | up vs down |
| Rotation | `Degrees of rotation` | rotates input before everything else |

Effective per-direction gains:

```
right = S        left = S·LR
down  = S·YX     up   = S·YX·UD
```

Four gains + rotation. Diagonals blend per component. A fully independent
per-angle curve is **not** possible without modifying the driver (which would
break its signature) — out of scope.

`apply` keeps the existing rule: if any key is missing from the template,
refuse and write nothing.

## User flow

1. **Calibration tab** → short explanation, settings (target size, test
   length, "match my game" yaw preset), Start.
2. App applies a **baseline**: the user's current curve with LR = UD = YX = 1
   and rotation = 0 (one write, ~1 s driver delay).
3. Test runs fullscreen with pointer lock. Esc pauses / aborts at any time.
4. Results: per-direction chart, suggested values, confidence, before/after.
5. **Apply as new profile** (never silently overwrites the current one).
6. Optional **verify run** (short test) comparing old vs new.

## The test

- Simple 3D room (grid walls, no textures, no flashing). three.js (MIT).
- Camera = FPS yaw/pitch. Counts → degrees via a fixed yaw (default 0.022°/count
  × user's game sens, so it feels like their game).
- **Flick trials:** start target at centre; click it → next target appears at
  a fixed angular distance in one of **8 directions** (0°, 45°, …, 315°), two
  distances (≈15° and ≈35°). Randomised, balanced order.
- Default 8 directions × 2 distances × 5 reps = **80 flicks (~3–4 min)**.
  "Quick" (40) and "Thorough" (160) options.
- First 8 trials are warm-up and discarded.

## Input capture

Primary: `requestPointerLock({ unadjustedMovement: true })` + the
`pointerrawupdate` event (and `getCoalescedEvents()`), which in Chromium/WebView2
delivers raw-input deltas at full polling rate with no Windows pointer
ballistics. RawAccel is a filter driver below Raw Input, so these deltas
already include the user's RawAccel curve — which is what we want to measure.

**Spike first (gate):** confirm in WebView2 that unadjusted movement is honoured
and `pointerrawupdate` fires at ≥1000 Hz. Fallback if not: Rust Raw Input
(`WM_INPUT` on a hidden window) streaming deltas to the UI via Tauri events.

## Metrics per trial

From the sample stream (timestamped dx, dy):

1. Movement onset = speed above threshold.
2. **Primary submovement end** = first speed minimum after peak (the ballistic
   flick, before corrections).
3. Primary vector `p` (in degrees) vs target vector `t`:
   - **gain error** = |p·t̂| / |t| (>1 overshoot, <1 undershoot)
   - **angle error** = signed angle between p and t
4. Time to click, number of corrective submovements, miss clicks.

Outliers (no clear primary movement, > 3 MAD) are dropped.

## Fitting

1. **Rotation:** circular mean of angle errors (weighted by distance) →
   rotation = −mean. Applied to the samples before step 2.
2. **Per-component scale**, least squares per sign:
   `k_right = Σ pₓtₓ / Σ pₓ²` over trials with pₓ > 0, likewise k_left,
   k_down, k_up (diagonal trials contribute to both axes).
3. Convert to RawAccel: `S' = S·k_right`, `LR = k_left/k_right`,
   `YX = k_down/k_right`, `UD = k_up/k_down`.
4. **Default: rebalance only** — normalise so the geometric mean of the four
   gains is unchanged, so overall feel stays the same. Option to also adjust
   overall sensitivity.
5. **Safety:** apply only 60 % of the measured correction by default
   (damping), clamp ratios to 0.80–1.25 and rotation to ±10°, and only
   suggest a change when it exceeds the 95 % confidence interval
   (bootstrap over trials). Otherwise report "no meaningful difference".

## Anti-cheat / abuse stance

- Calibration only from the GUI, result saved as an ordinary profile.
- No background process, no live adjustment — same as normal RawAccel use.
- Writes still pass through the driver's built-in 1 s delay.

## Accessibility

- Adjustable target size and colour (colour-blind-safe defaults, high contrast).
- Reduced-motion mode (no camera effects), no flashing.
- Pause/abort anytime with Esc; resumable.
- Results also as a plain-text table for screen readers.
- Note in UI: the test needs mouse aiming; everything else in the suite stays
  fully keyboard-accessible.

## Status (2026-12-05)

All 7 phases done (phase 6: analysis in the Calibration tab, runs grouped
by the RawAccel settings and test instructions recorded at test start,
save/apply as profile, verify run, before/after comparison; phase 7:
accessibility pass and real-hardware apply checks). Changes from the original
design, made during testing:

- **Test flow:** one shot per target, 1500 ms timeout, view recentres after
  every shot (no home target). A 450–800 ms reset pause ignores mouse input so
  the player can reposition; target order is drift-aware (net hand offset stays
  under 75° of turn). Clicks within 100 ms of a target appearing are ignored.
- **Display:** FOV slider 60–120 with Source (4:3 horizontal), horizontal or
  vertical interpretation; vsync disabled; FPS cap (default 1000) implemented
  by waiting inside each animation-frame callback (skipping callbacks, or
  drawing outside them, leaves Chromium presenting at 60 Hz).
- **Per-shot data:** precision (distance from centre), overshoot/undershoot
  along the flick, sideways error, closest approach on timeouts.
- **Fitting confidence:** 99% bootstrap intervals per check (5 checks at once
  → ≈5% chance of any false suggestion), stratified by direction, 2000
  iterations. Verified on synthetic players (≤10% false positives over 40
  balanced sessions; known biases recovered).
- **Output is relative** to the settings active during the test. Phase 6
  multiplies it with the live RawAccel values read from `settings.json`.
- **Rotation sign (verified on hardware, 2026-12-05):** RawAccel rotation
  +20° turned movement clockwise on screen, −20° counter-clockwise. RawAccel
  rotates in mouse coordinates (y down), so its positive angle is clockwise on
  screen — the opposite of the fitter's counter-clockwise-positive convention
  (`RAWACCEL_ROTATION_SIGN = -1`). The same check confirmed the Apply button
  works with non-neutral values.
- **Accessibility (phase 7):** axe-core audit of every tab and the test
  overlay in light and dark mode — 0 violations after fixes (tabs landmark,
  graph name, empty table header). Test overlay makes the page behind it
  inert; every tab has a heading.

First real result (4 runs, 314 flicks): no significant directional
difference; nothing suggested.

## Implementation phases

1. **Prep:** `npm install` in the new folder; build without the temp target
   dir; extend `Curve` (Rust + TS) with `yxRatio`, `lrRatio`, `udRatio`,
   `rotation` and their template keys; unit tests.
2. **Input spike** (gate above).
3. **Test scene:** three.js room, targets, pointer lock, trial runner.
4. **Metrics module** (pure TS) + unit tests on synthetic movement traces.
5. **Fitter** (pure TS) + tests: synthetic "player" with known bias → fitter
   recovers it within tolerance.
6. **Results UI**, apply-as-profile, verify run.
7. Accessibility pass and real-hardware testing.

## Open decisions (defaults chosen)

- Test length: 80 flicks default.
- Rebalance only (keep overall sens) by default.
- Tracking test (smooth following of a moving target): **not** in v1; flicks
  only. Could be added later for tracking-heavy games.
