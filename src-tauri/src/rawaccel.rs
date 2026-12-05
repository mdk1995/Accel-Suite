//! Talks to the official, signed RawAccel driver. The driver itself is never
//! modified.
//!
//! - Status: GET_VERSION ioctl on `\\.\rawaccel` (read-only, safe).
//! - Apply: edit a copy of RawAccel's own `settings.json` and hand it to the
//!   official `writer.exe`. Writing the binary structs directly would require
//!   porting RawAccel's C++ curve pre-computation (`modifier_settings::data`),
//!   so v1 deliberately goes through writer.exe instead.
//!
//! The driver sleeps WRITE_DELAY (1000 ms) on every write, so apply is slow by
//! design; it runs off the UI thread.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::{AppHandle, State};

use crate::profiles::{app_dir, load_config};
use crate::ApplyLock;

/// RawAccel version this JSON mapping was written against.
pub const SUPPORTED_MAJOR_MINOR: (i32, i32) = (1, 7);

// JSON keys used by RawAccel 1.7's wrapper (DriverConfig). Kept in one place
// so a format change only needs fixing here. `apply` refuses to write if any
// of them is missing from the template instead of guessing.
const K_PROFILES: &str = "profiles";
const K_ARGS_X: &str = "Whole or horizontal accel parameters";
const K_OUTPUT_DPI: &str = "Output DPI";
const K_MODE: &str = "mode";
const K_GAIN: &str = "Gain / Velocity";
const K_ACCEL: &str = "acceleration";
const K_EXP_CLASSIC: &str = "exponentClassic";
const K_DECAY: &str = "decayRate";
const K_LIMIT: &str = "limit";
const K_SCALE: &str = "scale";
const K_EXP_POWER: &str = "exponentPower";
const K_INPUT_OFFSET: &str = "inputOffset";
const K_CAP: &str = "Cap / Jump";
const K_CAP_MODE: &str = "Cap mode";
// Directional settings (profile level).
const K_YX_RATIO: &str = "Y/X output DPI ratio (vertical sens multiplier)";
const K_LR_RATIO: &str = "L/R output DPI ratio (left sens multiplier)";
const K_UD_RATIO: &str = "U/D output DPI ratio (up sens multiplier)";
const K_ROTATION: &str = "Degrees of rotation";

/// Allowed ranges for directional settings. Wider than what calibration will
/// suggest (0.80–1.25, ±10°) so manual tuning still has room.
const RATIO_RANGE: std::ops::RangeInclusive<f64> = 0.5..=2.0;
const ROTATION_RANGE: std::ops::RangeInclusive<f64> = -45.0..=45.0;

fn one() -> f64 {
    1.0
}

/// Order matches RawAccel's native `accel_mode` enum.
const MODES: [&str; 7] = ["classic", "jump", "natural", "synchronous", "power", "lut", "noaccel"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Curve {
    /// One of: classic, natural, power, noaccel.
    pub mode: String,
    pub gain: bool,
    /// Overall multiplier; written as Output DPI = sensitivity * 1000.
    pub sensitivity: f64,
    pub acceleration: f64,
    pub exponent_classic: f64,
    pub decay_rate: f64,
    pub limit: f64,
    pub scale: f64,
    pub exponent_power: f64,
    pub input_offset: f64,
    /// Output cap (max sensitivity multiplier from accel). 0 = no cap.
    pub cap: f64,
    // Directional settings. Defaults keep profiles saved before these existed
    // loading as neutral.
    /// Vertical sensitivity relative to horizontal.
    #[serde(default = "one")]
    pub yx_ratio: f64,
    /// Left sensitivity relative to right.
    #[serde(default = "one")]
    pub lr_ratio: f64,
    /// Up sensitivity relative to down.
    #[serde(default = "one")]
    pub ud_ratio: f64,
    /// Input rotation in degrees.
    #[serde(default)]
    pub rotation: f64,
    // Point-based curve (mode "lut"). The editor's control points and spline
    // type are kept so a profile stays editable; `lut_data` is what RawAccel
    // gets: flat [x0, y0, x1, y1, ...] with y = sensitivity multiplier.
    #[serde(default)]
    pub lut_points: Vec<[f64; 2]>,
    #[serde(default = "default_interp")]
    pub lut_interp: String,
    #[serde(default)]
    pub lut_data: Vec<f64>,
}

fn default_interp() -> String {
    "monotone".into()
}

/// RawAccel's LUT_RAW_DATA_CAPACITY (floats) → 257 points.
const LUT_MAX_FLOATS: usize = 514;
/// Sensitivity multipliers allowed in a LUT.
const LUT_Y_RANGE: std::ops::RangeInclusive<f64> = 0.01..=100.0;
const K_DATA: &str = "data";
const SUPPORTED_MODES: [&str; 5] = ["classic", "natural", "power", "noaccel", "lut"];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub driver_installed: bool,
    pub driver_version: Option<String>,
    pub version_supported: bool,
    pub rawaccel_dir: Option<String>,
    pub writer_found: bool,
    pub template_found: bool,
}

#[tauri::command]
pub fn rawaccel_status(app: AppHandle) -> Status {
    let ver = driver_version();
    let dir = load_config(&app).rawaccel_dir.map(PathBuf::from);
    Status {
        driver_installed: ver.is_some(),
        driver_version: ver.map(|(a, b, c)| format!("{a}.{b}.{c}")),
        version_supported: ver.map_or(false, |(a, b, _)| (a, b) == SUPPORTED_MAJOR_MINOR),
        writer_found: dir.as_ref().map_or(false, |d| d.join("writer.exe").is_file()),
        template_found: dir.as_ref().map_or(false, |d| d.join("settings.json").is_file()),
        rawaccel_dir: dir.map(|d| d.display().to_string()),
    }
}

#[tauri::command]
pub async fn apply_curve(
    app: AppHandle,
    lock: State<'_, ApplyLock>,
    curve: Curve,
) -> Result<String, String> {
    let _guard = lock.try_acquire().ok_or("An apply is already running.")?;

    let dir = load_config(&app)
        .rawaccel_dir
        .map(PathBuf::from)
        .ok_or("Set the RawAccel folder first.")?;
    let out = app_dir(&app)?.join("rawaccel-settings.json");

    // writer.exe + the driver's 1 s delay would block the UI thread.
    tauri::async_runtime::spawn_blocking(move || apply_blocking(&dir, &out, &curve))
        .await
        .map_err(|e| e.to_string())?
}

fn apply_blocking(dir: &Path, out: &Path, curve: &Curve) -> Result<String, String> {
    validate(curve)?;
    let template_path = dir.join("settings.json");
    let writer = dir.join("writer.exe");
    if !writer.is_file() {
        return Err(format!("writer.exe not found in {}", dir.display()));
    }
    let text = std::fs::read_to_string(&template_path).map_err(|e| {
        format!(
            "Could not read {} ({e}). Open the RawAccel GUI once so it creates settings.json.",
            template_path.display()
        )
    })?;
    let mut cfg: Value = serde_json::from_str(&text).map_err(|e| format!("settings.json is not valid JSON: {e}"))?;

    patch_template(&mut cfg, curve)?;

    std::fs::write(out, serde_json::to_string_pretty(&cfg).unwrap()).map_err(|e| e.to_string())?;

    // writer.exe validates the file, checks the driver version and shows its
    // own message box on error; exit code 0 means the driver accepted it.
    let status = Command::new(&writer)
        .arg(out)
        .current_dir(dir)
        .status()
        .map_err(|e| format!("Could not start writer.exe: {e}"))?;
    if status.success() {
        Ok("Applied.".into())
    } else {
        Err(format!("writer.exe rejected the settings (exit code {:?}).", status.code()))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveCurve {
    /// The active settings as a Curve, if every value is representable.
    pub curve: Option<Curve>,
    /// Why `curve` is missing (unsupported mode, unreadable file...).
    pub message: Option<String>,
    /// Which file the values came from.
    pub source: Option<String>,
}

/// The settings RawAccel is most likely running with: whichever is newer of
/// the file Accel Suite last applied and RawAccel's own settings.json (the
/// RawAccel GUI writes the latter).
fn active_settings_path(app: &AppHandle) -> Option<PathBuf> {
    let ours = app_dir(app).ok().map(|d| d.join("rawaccel-settings.json"));
    let theirs = load_config(app).rawaccel_dir.map(|d| PathBuf::from(d).join("settings.json"));
    let mtime = |p: &PathBuf| std::fs::metadata(p).and_then(|m| m.modified()).ok();
    match (ours.filter(|p| p.is_file()), theirs.filter(|p| p.is_file())) {
        (Some(a), Some(b)) => Some(if mtime(&a) >= mtime(&b) { a } else { b }),
        (a, b) => a.or(b),
    }
}

#[tauri::command]
pub fn read_rawaccel_curve(app: AppHandle) -> ActiveCurve {
    let Some(path) = active_settings_path(&app) else {
        return ActiveCurve { curve: None, message: Some("RawAccel settings not found. Set the RawAccel folder in Setup.".into()), source: None };
    };
    let source = Some(path.display().to_string());
    let parsed = std::fs::read_to_string(&path)
        .map_err(|e| e.to_string())
        .and_then(|t| serde_json::from_str::<Value>(&t).map_err(|e| e.to_string()))
        .and_then(|v| read_curve(&v));
    match parsed {
        Ok(curve) => ActiveCurve { curve: Some(curve), message: None, source },
        Err(e) => ActiveCurve { curve: None, message: Some(e), source },
    }
}

/// Inverse of `patch_template`: reads profile 0 into a Curve.
fn read_curve(cfg: &Value) -> Result<Curve, String> {
    let profile = cfg
        .get(K_PROFILES)
        .and_then(|p| p.get(0))
        .ok_or("settings.json has no profiles; unexpected RawAccel format.")?;
    let num = |obj: &Value, key: &str| obj.get(key).and_then(Value::as_f64).ok_or_else(|| missing(key));
    let args = profile.get(K_ARGS_X).ok_or_else(|| missing(K_ARGS_X))?;

    let mode = match args.get(K_MODE) {
        Some(Value::Number(n)) => n.as_u64().and_then(|i| MODES.get(i as usize)).map(|s| s.to_string()),
        Some(Value::String(s)) => Some(s.clone()),
        _ => None,
    }
    .ok_or_else(|| missing(K_MODE))?;
    if !SUPPORTED_MODES.contains(&mode.as_str()) {
        return Err(format!(
            "Your active RawAccel curve uses the '{mode}' mode, which Accel Suite can't edit yet. \
             Directional settings can still be changed in RawAccel itself."
        ));
    }
    let mut gain = args.get(K_GAIN).and_then(Value::as_bool).ok_or_else(|| missing(K_GAIN))?;
    let cap = args.get(K_CAP).ok_or_else(|| missing(K_CAP))?;

    // Lookup table: always presented as sensitivity. A velocity table
    // (gain on: y = output speed) is converted with sensitivity = y / x.
    let (mut lut_points, mut lut_data) = (Vec::new(), Vec::new());
    if mode == "lut" {
        let raw: Vec<f64> = args
            .get(K_DATA)
            .and_then(Value::as_array)
            .ok_or_else(|| missing(K_DATA))?
            .iter()
            .map(|v| v.as_f64().ok_or("LUT data contains a non-number."))
            .collect::<Result<_, _>>()?;
        for pair in raw.chunks_exact(2) {
            let (x, y) = (pair[0], pair[1]);
            let sens = if gain {
                if x <= 0.0 {
                    continue; // velocity at speed 0 carries no sensitivity
                }
                y / x
            } else {
                y
            };
            lut_points.push([x, sens]);
            lut_data.extend([x, sens]);
        }
        gain = false;
    }

    Ok(Curve {
        mode,
        gain,
        lut_points,
        lut_interp: "linear".into(), // the table's own points reproduce it exactly
        lut_data,
        sensitivity: num(profile, K_OUTPUT_DPI)? / 1000.0,
        acceleration: num(args, K_ACCEL)?,
        exponent_classic: num(args, K_EXP_CLASSIC)?,
        decay_rate: num(args, K_DECAY)?,
        limit: num(args, K_LIMIT)?,
        scale: num(args, K_SCALE)?,
        exponent_power: num(args, K_EXP_POWER)?,
        input_offset: num(args, K_INPUT_OFFSET)?,
        cap: num(cap, "y")?,
        yx_ratio: num(profile, K_YX_RATIO)?,
        lr_ratio: num(profile, K_LR_RATIO)?,
        ud_ratio: num(profile, K_UD_RATIO)?,
        rotation: num(profile, K_ROTATION)?,
    })
}

/// RawAccel only checks the LUT's size; it doesn't check ordering or values,
/// and a repeated x even divides by zero in the driver. So we check it all.
fn validate_lut(data: &[f64]) -> Result<(), String> {
    if data.len() % 2 != 0 {
        return Err("Curve data must come in (speed, sensitivity) pairs.".into());
    }
    if data.len() < 4 {
        return Err("A point-based curve needs at least 2 points.".into());
    }
    if data.len() > LUT_MAX_FLOATS {
        return Err(format!("A point-based curve can have at most {} points.", LUT_MAX_FLOATS / 2));
    }
    let mut prev_x: Option<f32> = None;
    for (i, pair) in data.chunks_exact(2).enumerate() {
        let (x, y) = (pair[0], pair[1]);
        if !x.is_finite() || !y.is_finite() {
            return Err(format!("Curve point {} is not a valid number.", i + 1));
        }
        if x < 0.0 {
            return Err(format!("Curve point {}: speed can't be negative.", i + 1));
        }
        if !LUT_Y_RANGE.contains(&y) {
            return Err(format!(
                "Curve point {}: sensitivity must be between {} and {}.",
                i + 1,
                LUT_Y_RANGE.start(),
                LUT_Y_RANGE.end()
            ));
        }
        // The driver stores 32-bit floats: speeds must still increase there.
        let xf = x as f32;
        if prev_x.is_some_and(|p| xf <= p) {
            return Err(format!("Curve point {}: speeds must strictly increase.", i + 1));
        }
        prev_x = Some(xf);
    }
    Ok(())
}

fn validate(c: &Curve) -> Result<(), String> {
    if !SUPPORTED_MODES.contains(&c.mode.as_str()) {
        return Err(format!("Unsupported mode '{}'.", c.mode));
    }
    if c.mode == "lut" {
        validate_lut(&c.lut_data)?;
    }
    // Rotation may be negative; it is checked separately below.
    let finite = [c.sensitivity, c.acceleration, c.exponent_classic, c.decay_rate, c.limit,
                  c.scale, c.exponent_power, c.input_offset, c.cap,
                  c.yx_ratio, c.lr_ratio, c.ud_ratio];
    if finite.iter().any(|v| !v.is_finite() || *v < 0.0) {
        return Err("All values must be non-negative numbers.".into());
    }
    if !(0.01..=100.0).contains(&c.sensitivity) {
        return Err("Sensitivity must be between 0.01 and 100.".into());
    }
    for (name, v) in [("Y/X ratio", c.yx_ratio), ("L/R ratio", c.lr_ratio), ("U/D ratio", c.ud_ratio)] {
        if !RATIO_RANGE.contains(&v) {
            return Err(format!("{name} must be between {} and {}.", RATIO_RANGE.start(), RATIO_RANGE.end()));
        }
    }
    if !c.rotation.is_finite() || !ROTATION_RANGE.contains(&c.rotation) {
        return Err(format!(
            "Rotation must be between {}° and {}°.",
            ROTATION_RANGE.start(),
            ROTATION_RANGE.end()
        ));
    }
    Ok(())
}

/// Edits only the keys we own, on profile 0. Everything else in the user's
/// RawAccel config (devices, Y-axis args, smoothing...) is left untouched.
fn patch_template(cfg: &mut Value, c: &Curve) -> Result<(), String> {
    let profile = cfg
        .get_mut(K_PROFILES)
        .and_then(|p| p.get_mut(0))
        .ok_or("settings.json has no profiles; unexpected RawAccel format.")?;

    set_existing(profile, K_OUTPUT_DPI, json!(c.sensitivity * 1000.0))?;
    set_existing(profile, K_YX_RATIO, json!(c.yx_ratio))?;
    set_existing(profile, K_LR_RATIO, json!(c.lr_ratio))?;
    set_existing(profile, K_UD_RATIO, json!(c.ud_ratio))?;
    set_existing(profile, K_ROTATION, json!(c.rotation))?;

    let args = profile
        .get_mut(K_ARGS_X)
        .ok_or_else(|| missing(K_ARGS_X))?;

    // Mode may be serialised as a string or an enum index; keep the same form.
    let idx = MODES.iter().position(|m| *m == c.mode).unwrap();
    let mode_val = match args.get(K_MODE) {
        Some(Value::Number(_)) => json!(idx),
        Some(_) => json!(c.mode),
        None => return Err(missing(K_MODE)),
    };
    set_existing(args, K_MODE, mode_val)?;
    if c.mode == "lut" {
        // Our table holds sensitivity values, so "Gain / Velocity" must be off
        // (on would make RawAccel read y as output speed).
        set_existing(args, K_GAIN, json!(false))?;
        set_existing(args, K_DATA, json!(c.lut_data))?;
    } else {
        set_existing(args, K_GAIN, json!(c.gain))?;
    }
    set_existing(args, K_ACCEL, json!(c.acceleration))?;
    set_existing(args, K_EXP_CLASSIC, json!(c.exponent_classic))?;
    set_existing(args, K_DECAY, json!(c.decay_rate))?;
    set_existing(args, K_LIMIT, json!(c.limit))?;
    set_existing(args, K_SCALE, json!(c.scale))?;
    set_existing(args, K_EXP_POWER, json!(c.exponent_power))?;
    set_existing(args, K_INPUT_OFFSET, json!(c.input_offset))?;

    let cap = args.get_mut(K_CAP).ok_or_else(|| missing(K_CAP))?;
    set_existing(cap, "y", json!(c.cap))?;
    // Cap the output side only; keep the template's representation.
    let cap_mode_val = match args.get(K_CAP_MODE) {
        Some(Value::Number(_)) => json!(2), // cap_mode { io, in, out }
        Some(_) => json!("output"),
        None => return Err(missing(K_CAP_MODE)),
    };
    set_existing(args, K_CAP_MODE, cap_mode_val)?;
    Ok(())
}

fn set_existing(obj: &mut Value, key: &str, val: Value) -> Result<(), String> {
    match obj.get_mut(key) {
        Some(slot) => {
            *slot = val;
            Ok(())
        }
        None => Err(missing(key)),
    }
}

fn missing(key: &str) -> String {
    format!(
        "RawAccel settings.json has no key \"{key}\". This app supports RawAccel {}.{}; \
         nothing was written.",
        SUPPORTED_MAJOR_MINOR.0, SUPPORTED_MAJOR_MINOR.1
    )
}

/// Reads the driver version via GET_VERSION. None = driver not installed.
#[cfg(windows)]
pub fn driver_version() -> Option<(i32, i32, i32)> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{CreateFileW, OPEN_EXISTING};
    use windows_sys::Win32::System::IO::DeviceIoControl;

    // CTL_CODE(0x8888, 0x88a, METHOD_BUFFERED, FILE_ANY_ACCESS)
    const GET_VERSION: u32 = 0x8888_2228;

    let path: Vec<u16> = r"\\.\rawaccel".encode_utf16().chain(Some(0)).collect();
    unsafe {
        let h = CreateFileW(path.as_ptr(), 0, 0, std::ptr::null(), OPEN_EXISTING, 0, std::ptr::null_mut());
        if h == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut ver = [0i32; 3];
        let mut bytes = 0u32;
        let ok = DeviceIoControl(
            h,
            GET_VERSION,
            std::ptr::null(),
            0,
            ver.as_mut_ptr().cast(),
            std::mem::size_of_val(&ver) as u32,
            &mut bytes,
            std::ptr::null_mut(),
        );
        CloseHandle(h);
        (ok != 0 && bytes as usize == std::mem::size_of_val(&ver)).then(|| (ver[0], ver[1], ver[2]))
    }
}

#[cfg(not(windows))]
pub fn driver_version() -> Option<(i32, i32, i32)> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn template() -> Value {
        json!({
            "profiles": [{
                "name": "default",
                "Output DPI": 1000.0,
                "Y/X output DPI ratio (vertical sens multiplier)": 1.0,
                "L/R output DPI ratio (left sens multiplier)": 1.0,
                "U/D output DPI ratio (up sens multiplier)": 1.0,
                "Degrees of rotation": 0.0,
                "Whole or horizontal accel parameters": {
                    "mode": "noaccel", "Gain / Velocity": true, "inputOffset": 0.0,
                    "acceleration": 0.005, "decayRate": 0.1, "exponentClassic": 2.0,
                    "scale": 1.0, "exponentPower": 0.05, "limit": 1.5,
                    "Cap / Jump": { "x": 15.0, "y": 1.5 }, "Cap mode": "output"
                }
            }]
        })
    }

    fn curve() -> Curve {
        Curve { mode: "classic".into(), gain: true, sensitivity: 0.8, acceleration: 0.02,
                exponent_classic: 2.0, decay_rate: 0.1, limit: 1.5, scale: 1.0,
                exponent_power: 0.05, input_offset: 1.0, cap: 2.0,
                yx_ratio: 1.1, lr_ratio: 0.95, ud_ratio: 1.0, rotation: -3.0,
                lut_points: vec![], lut_interp: "monotone".into(), lut_data: vec![] }
    }

    fn lut_curve(data: Vec<f64>) -> Curve {
        Curve { mode: "lut".into(), gain: true, lut_data: data, ..curve() }
    }

    fn template_with_data() -> Value {
        let mut t = template();
        t["profiles"][0][K_ARGS_X]["data"] = json!([]);
        t
    }

    #[test]
    fn lut_patch_writes_sensitivity_table_with_gain_off() {
        let mut t = template_with_data();
        patch_template(&mut t, &lut_curve(vec![0.0, 1.0, 20.0, 1.3, 60.0, 1.6])).unwrap();
        let args = &t["profiles"][0][K_ARGS_X];
        assert_eq!(args["mode"], json!("lut"));
        assert_eq!(args[K_GAIN], json!(false), "data is sensitivity, so velocity mode must be off");
        assert_eq!(args["data"], json!([0.0, 1.0, 20.0, 1.3, 60.0, 1.6]));
    }

    #[test]
    fn lut_round_trips_through_read() {
        let mut t = template_with_data();
        patch_template(&mut t, &lut_curve(vec![0.0, 1.0, 20.0, 1.3, 60.0, 1.6])).unwrap();
        let back = read_curve(&t).unwrap();
        assert_eq!(back.mode, "lut");
        assert!(!back.gain);
        assert_eq!(back.lut_data, vec![0.0, 1.0, 20.0, 1.3, 60.0, 1.6]);
        assert_eq!(back.lut_points, vec![[0.0, 1.0], [20.0, 1.3], [60.0, 1.6]]);
    }

    #[test]
    fn reading_a_velocity_lut_converts_to_sensitivity() {
        let mut t = template_with_data();
        t["profiles"][0][K_ARGS_X]["mode"] = json!("lut");
        t["profiles"][0][K_ARGS_X][K_GAIN] = json!(true);
        // Output speed y at input speed x → sensitivity y/x. The x = 0 point carries none.
        t["profiles"][0][K_ARGS_X]["data"] = json!([0.0, 0.0, 10.0, 10.0, 40.0, 60.0]);
        let back = read_curve(&t).unwrap();
        assert_eq!(back.lut_points, vec![[10.0, 1.0], [40.0, 1.5]]);
        assert!(!back.gain);
    }

    #[test]
    fn lut_validation_catches_what_rawaccel_does_not() {
        let ok = |d: Vec<f64>| validate(&lut_curve(d));
        assert!(ok(vec![0.0, 1.0, 10.0, 1.2]).is_ok());
        assert!(ok(vec![0.0, 1.0]).unwrap_err().contains("at least 2"));
        assert!(ok(vec![0.0, 1.0, 10.0]).unwrap_err().contains("pairs"));
        assert!(ok(vec![10.0, 1.0, 5.0, 1.2]).unwrap_err().contains("strictly increase"));
        assert!(ok(vec![10.0, 1.0, 10.0, 1.2]).unwrap_err().contains("strictly increase"));
        // Distinct as f64 but identical as the driver's f32: would divide by zero.
        assert!(ok(vec![10.0, 1.0, 10.000_000_1, 1.2]).unwrap_err().contains("strictly increase"));
        assert!(ok(vec![0.0, 1.0, 10.0, 500.0]).unwrap_err().contains("sensitivity"));
        assert!(ok(vec![-1.0, 1.0, 10.0, 1.2]).unwrap_err().contains("negative"));
        assert!(ok(vec![0.0, 1.0, 10.0, f64::NAN]).unwrap_err().contains("valid number"));
        let too_many: Vec<f64> = (0..258).flat_map(|i| [i as f64, 1.0]).collect();
        assert!(ok(too_many).unwrap_err().contains("at most 257"));
        let max: Vec<f64> = (0..257).flat_map(|i| [i as f64, 1.0]).collect();
        assert!(ok(max).is_ok());
    }

    #[test]
    fn switching_away_from_lut_keeps_gain_setting() {
        let mut t = template_with_data();
        let mut c = curve();
        c.gain = true;
        patch_template(&mut t, &c).unwrap();
        assert_eq!(t["profiles"][0][K_ARGS_X][K_GAIN], json!(true));
    }

    #[test]
    fn patches_directional_keys() {
        let mut t = template();
        patch_template(&mut t, &curve()).unwrap();
        let p = &t["profiles"][0];
        assert_eq!(p[K_YX_RATIO], json!(1.1));
        assert_eq!(p[K_LR_RATIO], json!(0.95));
        assert_eq!(p[K_ROTATION], json!(-3.0));
    }

    #[test]
    fn rejects_out_of_range_directional() {
        let mut c = curve();
        c.lr_ratio = 3.0;
        assert!(validate(&c).is_err());
        let mut c = curve();
        c.rotation = 90.0;
        assert!(validate(&c).is_err());
        let mut c = curve();
        c.rotation = -10.0;
        assert!(validate(&c).is_ok());
    }

    #[test]
    fn read_curve_round_trips_patch() {
        let mut t = template();
        let c = curve();
        patch_template(&mut t, &c).unwrap();
        let back = read_curve(&t).unwrap();
        assert_eq!(back.mode, c.mode);
        assert!((back.sensitivity - c.sensitivity).abs() < 1e-12);
        assert_eq!((back.yx_ratio, back.lr_ratio, back.ud_ratio, back.rotation), (1.1, 0.95, 1.0, -3.0));
        assert_eq!(back.cap, c.cap);
    }

    #[test]
    fn read_curve_handles_numeric_mode_and_rejects_unsupported() {
        let mut t = template();
        t["profiles"][0][K_ARGS_X]["mode"] = json!(2); // natural
        assert_eq!(read_curve(&t).unwrap().mode, "natural");
        t["profiles"][0][K_ARGS_X]["mode"] = json!("jump");
        assert!(read_curve(&t).unwrap_err().contains("'jump'"));
    }

    /// Real end-to-end Apply against an installed RawAccel: reads the active
    /// settings.json, writes the SAME values back through writer.exe and the
    /// driver (no behaviour change). Skipped unless explicitly requested:
    ///   $env:RAWACCEL_DIR = "C:\path\to\RawAccel"; cargo test -- --ignored real_apply
    #[test]
    #[ignore]
    fn real_apply_roundtrip_is_a_no_op() {
        let dir = std::path::PathBuf::from(std::env::var("RAWACCEL_DIR").expect("set RAWACCEL_DIR"));
        let original: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("settings.json")).unwrap()).unwrap();
        let current = read_curve(&original).expect("active settings readable");

        let out = std::env::temp_dir().join("accel-suite-real-apply-test.json");
        let msg = apply_blocking(&dir, &out, &current).expect("writer.exe accepted the settings");
        assert_eq!(msg, "Applied.");

        // What we sent decodes to exactly what was active.
        let sent: Value = serde_json::from_str(&std::fs::read_to_string(&out).unwrap()).unwrap();
        let back = read_curve(&sent).unwrap();
        assert_eq!(serde_json::to_value(&back).unwrap(), serde_json::to_value(&current).unwrap());
        // And nothing outside the keys we own was touched.
        let mut a = original.clone();
        let mut b = sent.clone();
        for v in [&mut a, &mut b] {
            let p = &mut v["profiles"][0];
            for k in [K_OUTPUT_DPI, K_YX_RATIO, K_LR_RATIO, K_UD_RATIO, K_ROTATION] {
                p[k] = Value::Null;
            }
            for k in [K_MODE, K_GAIN, K_ACCEL, K_EXP_CLASSIC, K_DECAY, K_LIMIT, K_SCALE, K_EXP_POWER, K_INPUT_OFFSET, K_CAP, K_CAP_MODE] {
                p[K_ARGS_X][k] = Value::Null;
            }
        }
        assert_eq!(a, b, "keys outside Accel Suite's scope must be unchanged");
        let _ = std::fs::remove_file(out);
    }

    #[test]
    fn old_profiles_load_as_neutral() {
        let c: Curve = serde_json::from_value(json!({
            "mode": "classic", "gain": true, "sensitivity": 1.0, "acceleration": 0.01,
            "exponentClassic": 2.0, "decayRate": 0.1, "limit": 1.5, "scale": 1.0,
            "exponentPower": 0.05, "inputOffset": 0.0, "cap": 0.0
        }))
        .unwrap();
        assert_eq!((c.yx_ratio, c.lr_ratio, c.ud_ratio, c.rotation), (1.0, 1.0, 1.0, 0.0));
    }

    #[test]
    fn patches_known_keys() {
        let mut t = template();
        patch_template(&mut t, &curve()).unwrap();
        let p = &t["profiles"][0];
        assert_eq!(p["Output DPI"], json!(800.0));
        assert_eq!(p[K_ARGS_X]["mode"], json!("classic"));
        assert_eq!(p[K_ARGS_X]["Cap / Jump"]["y"], json!(2.0));
    }

    #[test]
    fn refuses_unknown_format() {
        let mut t = json!({ "profiles": [{ "Output DPI": 1000.0 }] });
        assert!(patch_template(&mut t, &curve()).is_err());
    }

    #[test]
    fn rejects_bad_values() {
        let mut c = curve();
        c.acceleration = f64::NAN;
        assert!(validate(&c).is_err());
    }
}
