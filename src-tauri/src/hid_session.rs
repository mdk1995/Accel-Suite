//! Open HID sessions for the WebHID stand-in used by the OpenMouse drivers.
//!
//! On Windows every top-level collection of a HID interface has its own path.
//! A session opens each path twice: one handle is read on a background thread
//! (input reports are emitted as `hid-input` events), the other is used for
//! writes and feature reports, so a blocking read never holds up a write.
//! Collections Windows keeps for itself (the mouse pointer, the keyboard) fail
//! to open; those are skipped.

use hidapi::{HidApi, HidDevice};
use serde::Serialize;
use std::collections::HashMap;
use std::ffi::CString;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use tauri::{AppHandle, Emitter, State};

const MAX_REPORT: usize = 4096;

struct Session {
    writers: HashMap<String, HidDevice>,
    stop: Arc<AtomicBool>,
    readers: Vec<JoinHandle<()>>,
}

#[derive(Default)]
pub struct HidSessions {
    next: AtomicU32,
    open: Mutex<HashMap<u32, Session>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedPath {
    path: String,
    /// Report descriptor (reconstructed by Windows for this collection).
    descriptor: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenResult {
    session: u32,
    paths: Vec<OpenedPath>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct InputEvent {
    session: u32,
    path: String,
    /// As returned by hidapi: report ID first when the collection numbers its reports.
    data: Vec<u8>,
}

fn open_path(api: &HidApi, path: &str) -> Result<HidDevice, String> {
    let c = CString::new(path).map_err(|e| e.to_string())?;
    api.open_path(&c).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn hid_open(app: AppHandle, state: State<HidSessions>, paths: Vec<String>) -> Result<OpenResult, String> {
    let api = HidApi::new().map_err(|e| e.to_string())?;
    let id = state.next.fetch_add(1, Ordering::Relaxed) + 1;
    let stop = Arc::new(AtomicBool::new(false));
    let mut writers = HashMap::new();
    let mut readers = Vec::new();
    let mut opened = Vec::new();
    let mut last_err = String::from("No collections given.");

    for path in paths {
        let writer = match open_path(&api, &path) {
            Ok(d) => d,
            Err(e) => {
                last_err = e;
                continue;
            }
        };
        let mut buf = vec![0u8; 4096];
        let descriptor = match writer.get_report_descriptor(&mut buf) {
            Ok(n) => buf[..n].to_vec(),
            Err(_) => Vec::new(),
        };
        if let Ok(reader) = open_path(&api, &path) {
            let (stop, app, p) = (stop.clone(), app.clone(), path.clone());
            readers.push(std::thread::spawn(move || {
                let mut buf = vec![0u8; MAX_REPORT];
                while !stop.load(Ordering::Relaxed) {
                    match reader.read_timeout(&mut buf, 50) {
                        Ok(0) => {}
                        Ok(n) => {
                            let _ = app.emit("hid-input", InputEvent { session: id, path: p.clone(), data: buf[..n].to_vec() });
                        }
                        Err(_) => break, // unplugged
                    }
                }
            }));
        }
        writers.insert(path.clone(), writer);
        opened.push(OpenedPath { path, descriptor });
    }

    if writers.is_empty() {
        return Err(format!("Could not open the device: {last_err}"));
    }
    state.open.lock().unwrap().insert(id, Session { writers, stop, readers });
    Ok(OpenResult { session: id, paths: opened })
}

#[tauri::command]
pub fn hid_close(state: State<HidSessions>, session: u32) {
    let s = state.open.lock().unwrap().remove(&session);
    if let Some(s) = s {
        s.stop.store(true, Ordering::Relaxed);
        for r in s.readers {
            let _ = r.join();
        }
    }
}

fn with_dev<T>(
    state: &State<HidSessions>,
    session: u32,
    path: &str,
    f: impl FnOnce(&HidDevice) -> Result<T, String>,
) -> Result<T, String> {
    let open = state.open.lock().unwrap();
    let dev = open
        .get(&session)
        .ok_or("The device was closed.")?
        .writers
        .get(path)
        .ok_or("That collection isn't open.")?;
    f(dev)
}

fn check_len(data: &[u8]) -> Result<(), String> {
    if data.is_empty() || data.len() > MAX_REPORT {
        Err("Bad report length.".into())
    } else {
        Ok(())
    }
}

/// `data[0]` is the report ID (0 when the collection numbers none).
#[tauri::command]
pub fn hid_session_write(state: State<HidSessions>, session: u32, path: String, data: Vec<u8>) -> Result<(), String> {
    check_len(&data)?;
    with_dev(&state, session, &path, |d| d.write(&data).map(|_| ()).map_err(|e| e.to_string()))
}

#[tauri::command]
pub fn hid_session_send_feature(state: State<HidSessions>, session: u32, path: String, data: Vec<u8>) -> Result<(), String> {
    check_len(&data)?;
    with_dev(&state, session, &path, |d| d.send_feature_report(&data).map_err(|e| e.to_string()))
}

/// Returns the report with its ID as the first byte. `len` includes that byte.
#[tauri::command]
pub fn hid_session_get_feature(
    state: State<HidSessions>,
    session: u32,
    path: String,
    report_id: u8,
    len: usize,
) -> Result<Vec<u8>, String> {
    if len == 0 || len > MAX_REPORT {
        return Err("Bad report length.".into());
    }
    with_dev(&state, session, &path, |d| {
        let mut buf = vec![0u8; len];
        buf[0] = report_id;
        let n = d.get_feature_report(&mut buf).map_err(|e| e.to_string())?;
        buf.truncate(n);
        Ok(buf)
    })
}
