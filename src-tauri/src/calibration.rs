//! Stores raw calibration runs as JSON in the app data folder, so results can
//! be re-analysed when the metrics/fitting code improves. Local only.

use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::AppHandle;

use crate::profiles::app_dir;

/// Upper bound on a run file; a thorough run is a few MB at 2–8 kHz polling.
const MAX_RUN_BYTES: usize = 64 * 1024 * 1024;

fn runs_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app_dir(app)?.join("calibration"))
}

/// Only plain `run-<digits>.json` names are accepted, so a request can never
/// reach outside the calibration folder.
fn is_run_name(name: &str) -> bool {
    name.strip_prefix("run-")
        .and_then(|r| r.strip_suffix(".json"))
        .is_some_and(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit()))
}

/// File names of saved runs, oldest first.
#[tauri::command]
pub fn list_calibration_runs(app: AppHandle) -> Result<Vec<String>, String> {
    let dir = runs_dir(&app)?;
    let Ok(entries) = std::fs::read_dir(&dir) else { return Ok(vec![]) };
    let mut names: Vec<String> = entries
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|n| is_run_name(n))
        .collect();
    names.sort_by_key(|n| n.trim_start_matches("run-").trim_end_matches(".json").parse::<u128>().unwrap_or(0));
    Ok(names)
}

#[tauri::command]
pub fn load_calibration_run(app: AppHandle, name: String) -> Result<Value, String> {
    if !is_run_name(&name) {
        return Err("Invalid run name.".into());
    }
    let text = std::fs::read_to_string(runs_dir(&app)?.join(&name)).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| format!("{name} is not valid JSON: {e}"))
}

/// "Deletes" a run by moving it into `calibration/deleted/`, so a mistake can
/// be undone by moving the file back. Returns the new path.
#[tauri::command]
pub fn delete_calibration_run(app: AppHandle, name: String) -> Result<String, String> {
    if !is_run_name(&name) {
        return Err("Invalid run name.".into());
    }
    let dir = runs_dir(&app)?;
    let from = dir.join(&name);
    if !from.is_file() {
        return Err(format!("{name} not found."));
    }
    let bin = dir.join("deleted");
    std::fs::create_dir_all(&bin).map_err(|e| e.to_string())?;
    let to = bin.join(&name);
    std::fs::rename(&from, &to).map_err(|e| e.to_string())?;
    Ok(to.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::is_run_name;

    #[test]
    fn run_names_are_strict() {
        assert!(is_run_name("run-1796431271381.json"));
        for bad in ["run-.json", "run-12.json.bak", "../run-1.json", "run-1a.json", "x/run-1.json", "run-1.JSON"] {
            assert!(!is_run_name(bad), "{bad}");
        }
    }
}

#[tauri::command]
pub fn save_calibration_run(app: AppHandle, run: Value) -> Result<String, String> {
    let version = run.get("version").and_then(Value::as_u64);
    if !matches!(version, Some(1 | 2)) || !run.get("trials").is_some_and(Value::is_array) {
        return Err("Not a calibration run.".into());
    }
    let text = serde_json::to_string(&run).map_err(|e| e.to_string())?;
    if text.len() > MAX_RUN_BYTES {
        return Err("Run data is unexpectedly large; not saved.".into());
    }
    let dir = app_dir(&app)?.join("calibration");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|e| e.to_string())?.as_millis();
    let path = dir.join(format!("run-{ms}.json"));
    std::fs::write(&path, text).map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}
