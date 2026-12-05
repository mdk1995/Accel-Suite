//! App config and saved profiles, stored as JSON in the app data folder.
//! A profile = a curve + an optional DPI (applied to the mouse via HID).

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

use crate::rawaccel::Curve;

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// Folder holding RawAccel's writer.exe and settings.json.
    pub rawaccel_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub name: String,
    pub curve: Curve,
    pub dpi: Option<u32>,
    /// Executable names (e.g. "game.exe") for automatic switching (planned).
    #[serde(default)]
    pub apps: Vec<String>,
}

pub fn app_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn read_json<T: for<'de> Deserialize<'de> + Default>(path: PathBuf) -> T {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_json<T: Serialize>(path: PathBuf, v: &T) -> Result<(), String> {
    let text = serde_json::to_string_pretty(v).map_err(|e| e.to_string())?;
    // Write-then-rename so a crash never leaves a half-written file.
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

pub fn load_config(app: &AppHandle) -> Config {
    app_dir(app).map(|d| read_json(d.join("config.json"))).unwrap_or_default()
}

#[tauri::command]
pub fn get_config(app: AppHandle) -> Config {
    load_config(&app)
}

#[tauri::command]
pub fn set_rawaccel_dir(app: AppHandle, dir: String) -> Result<Config, String> {
    let path = PathBuf::from(dir.trim());
    if !path.join("writer.exe").is_file() {
        return Err(format!("No writer.exe in {}", path.display()));
    }
    let mut cfg = load_config(&app);
    cfg.rawaccel_dir = Some(path.display().to_string());
    write_json(app_dir(&app)?.join("config.json"), &cfg)?;
    Ok(cfg)
}

fn profiles_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_dir(app)?.join("profiles.json"))
}

#[tauri::command]
pub fn list_profiles(app: AppHandle) -> Result<Vec<Profile>, String> {
    Ok(read_json(profiles_path(&app)?))
}

#[tauri::command]
pub fn save_profile(app: AppHandle, profile: Profile) -> Result<Vec<Profile>, String> {
    let name = profile.name.trim();
    if name.is_empty() || name.len() > 64 {
        return Err("Profile name must be 1–64 characters.".into());
    }
    let mut all: Vec<Profile> = read_json(profiles_path(&app)?);
    match all.iter_mut().find(|p| p.name == name) {
        Some(existing) => *existing = profile.clone(),
        None => all.push(profile),
    }
    write_json(profiles_path(&app)?, &all)?;
    Ok(all)
}

#[tauri::command]
pub fn delete_profile(app: AppHandle, name: String) -> Result<Vec<Profile>, String> {
    let mut all: Vec<Profile> = read_json(profiles_path(&app)?);
    all.retain(|p| p.name != name);
    write_json(profiles_path(&app)?, &all)?;
    Ok(all)
}
