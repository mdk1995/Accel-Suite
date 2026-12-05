//! Raw HID transport. The OpenMouse codecs (TypeScript, in the UI) build the
//! vendor packets; these commands only move bytes to and from the device.

use hidapi::HidApi;
use serde::Serialize;
use std::ffi::CString;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HidDevice {
    pub path: String,
    pub vendor_id: u16,
    pub product_id: u16,
    pub manufacturer: Option<String>,
    pub product: Option<String>,
    pub usage_page: u16,
    pub usage: u16,
    pub interface_number: i32,
    /// Report descriptor, when the collection could be opened (Windows keeps
    /// the pointer and keyboard collections to itself).
    pub descriptor: Option<Vec<u8>>,
}

fn api() -> Result<HidApi, String> {
    HidApi::new().map_err(|e| e.to_string())
}

fn open(api: &HidApi, path: &str) -> Result<hidapi::HidDevice, String> {
    let c = CString::new(path).map_err(|e| e.to_string())?;
    api.open_path(&c).map_err(|e| format!("Could not open device: {e}"))
}

const MAX_REPORT: usize = 4096;

#[tauri::command]
pub fn hid_list() -> Result<Vec<HidDevice>, String> {
    let api = api()?;
    Ok(api
        .device_list()
        .map(|d| HidDevice {
            path: d.path().to_string_lossy().into_owned(),
            vendor_id: d.vendor_id(),
            product_id: d.product_id(),
            manufacturer: d.manufacturer_string().map(str::to_owned),
            product: d.product_string().map(str::to_owned),
            usage_page: d.usage_page(),
            usage: d.usage(),
            interface_number: d.interface_number(),
            descriptor: d.open_device(&api).ok().and_then(|dev| {
                let mut buf = vec![0u8; 4096];
                dev.get_report_descriptor(&mut buf).ok().map(|n| buf[..n].to_vec())
            }),
        })
        .collect())
}

/// `data[0]` is the report ID (0 if the device uses none).
#[tauri::command]
pub fn hid_send_feature(path: String, data: Vec<u8>) -> Result<(), String> {
    if data.is_empty() || data.len() > MAX_REPORT {
        return Err("Bad report length.".into());
    }
    let api = api()?;
    open(&api, &path)?.send_feature_report(&data).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn hid_get_feature(path: String, report_id: u8, len: usize) -> Result<Vec<u8>, String> {
    if len == 0 || len > MAX_REPORT {
        return Err("Bad report length.".into());
    }
    let api = api()?;
    let mut buf = vec![0u8; len];
    buf[0] = report_id;
    let n = open(&api, &path)?.get_feature_report(&mut buf).map_err(|e| e.to_string())?;
    buf.truncate(n);
    Ok(buf)
}

/// Output report. `data[0]` is the report ID.
#[tauri::command]
pub fn hid_write(path: String, data: Vec<u8>) -> Result<usize, String> {
    if data.is_empty() || data.len() > MAX_REPORT {
        return Err("Bad report length.".into());
    }
    let api = api()?;
    open(&api, &path)?.write(&data).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn hid_read(path: String, len: usize, timeout_ms: i32) -> Result<Vec<u8>, String> {
    if len == 0 || len > MAX_REPORT {
        return Err("Bad report length.".into());
    }
    let api = api()?;
    let mut buf = vec![0u8; len];
    let n = open(&api, &path)?
        .read_timeout(&mut buf, timeout_ms.clamp(0, 5000))
        .map_err(|e| e.to_string())?;
    buf.truncate(n);
    Ok(buf)
}
