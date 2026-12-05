//! Live mouse speed for the curve charts.
//!
//! Registers for Windows Raw Input from mice with RIDEV_INPUTSINK, so movement
//! is seen even while the cursor is outside the app. Raw Input delivers the
//! counts RawAccel has already processed (the UI undoes the active settings).
//! Movement is summed and sent to the UI about 60 times a second as a
//! "mouse-speed" event. It only runs between start and stop, and unregisters
//! itself when stopped.

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, State};

#[derive(Default)]
pub struct MouseMonitor {
    running: Arc<AtomicBool>,
}

#[derive(Clone, Serialize)]
pub struct SpeedSample {
    /// Summed movement since the previous sample, in counts (y down).
    pub dx: i64,
    pub dy: i64,
    /// Time covered by this sample, in ms.
    pub ms: f64,
    /// Mouse reports in this sample.
    pub reports: u32,
}

#[tauri::command]
pub fn start_mouse_monitor(app: AppHandle, state: State<'_, MouseMonitor>) -> Result<(), String> {
    if state.running.swap(true, Ordering::SeqCst) {
        return Ok(()); // already running
    }
    let running = state.running.clone();
    std::thread::Builder::new()
        .name("mouse-monitor".into())
        .spawn(move || {
            #[cfg(windows)]
            win::run(&app, &running);
            #[cfg(not(windows))]
            let _ = &app;
            running.store(false, Ordering::SeqCst);
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn stop_mouse_monitor(state: State<'_, MouseMonitor>) {
    state.running.store(false, Ordering::SeqCst);
}

#[cfg(windows)]
mod win {
    use super::SpeedSample;
    use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, Ordering};
    use std::time::{Duration, Instant};
    use tauri::{AppHandle, Emitter};
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::Input::{
        GetRawInputData, RegisterRawInputDevices, HRAWINPUT, RAWINPUT, RAWINPUTDEVICE, RAWINPUTHEADER,
        RIDEV_INPUTSINK, RIDEV_REMOVE, RID_INPUT, RIM_TYPEMOUSE,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, MsgWaitForMultipleObjects, PeekMessageW,
        RegisterClassExW, TranslateMessage, HWND_MESSAGE, MSG, PM_REMOVE, QS_ALLINPUT, WM_INPUT, WNDCLASSEXW,
    };

    // Movement summed by the window procedure, drained by the loop below.
    static DX: AtomicI64 = AtomicI64::new(0);
    static DY: AtomicI64 = AtomicI64::new(0);
    static REPORTS: AtomicU32 = AtomicU32::new(0);

    const MOUSE_MOVE_ABSOLUTE: u16 = 1;
    // ~125 samples a second: the UI animates between them on every display frame.
    const FRAME: Duration = Duration::from_millis(8);

    unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if msg == WM_INPUT {
            let mut raw: RAWINPUT = std::mem::zeroed();
            let mut size = std::mem::size_of::<RAWINPUT>() as u32;
            let read = GetRawInputData(
                lparam as HRAWINPUT,
                RID_INPUT,
                (&mut raw as *mut RAWINPUT).cast(),
                &mut size,
                std::mem::size_of::<RAWINPUTHEADER>() as u32,
            );
            if read != u32::MAX && raw.header.dwType == RIM_TYPEMOUSE {
                let m = raw.data.mouse;
                // Relative movement only (tablets and remote desktops send absolute).
                if m.usFlags & MOUSE_MOVE_ABSOLUTE == 0 {
                    DX.fetch_add(m.lLastX as i64, Ordering::Relaxed);
                    DY.fetch_add(m.lLastY as i64, Ordering::Relaxed);
                    REPORTS.fetch_add(1, Ordering::Relaxed);
                }
            }
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    pub fn run(app: &AppHandle, running: &AtomicBool) {
        unsafe {
            let hinst = GetModuleHandleW(std::ptr::null());
            let class = wide("AccelSuiteMouseMonitor");
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(wndproc),
                hInstance: hinst,
                lpszClassName: class.as_ptr(),
                ..std::mem::zeroed()
            };
            RegisterClassExW(&wc); // fails harmlessly if already registered by a previous run
            let hwnd = CreateWindowExW(
                0, class.as_ptr(), class.as_ptr(), 0, 0, 0, 0, 0,
                HWND_MESSAGE, std::ptr::null_mut(), hinst, std::ptr::null(),
            );
            if hwnd.is_null() {
                return;
            }
            let mut dev = RAWINPUTDEVICE { usUsagePage: 0x01, usUsage: 0x02, dwFlags: RIDEV_INPUTSINK, hwndTarget: hwnd };
            if RegisterRawInputDevices(&dev, 1, std::mem::size_of::<RAWINPUTDEVICE>() as u32) == 0 {
                DestroyWindow(hwnd);
                return;
            }
            DX.store(0, Ordering::Relaxed);
            DY.store(0, Ordering::Relaxed);
            REPORTS.store(0, Ordering::Relaxed);

            let mut last = Instant::now();
            let mut msg: MSG = std::mem::zeroed();
            while running.load(Ordering::SeqCst) {
                while PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                let now = Instant::now();
                if now - last >= FRAME {
                    let sample = SpeedSample {
                        dx: DX.swap(0, Ordering::Relaxed),
                        dy: DY.swap(0, Ordering::Relaxed),
                        reports: REPORTS.swap(0, Ordering::Relaxed),
                        ms: (now - last).as_secs_f64() * 1000.0,
                    };
                    last = now;
                    let _ = app.emit("mouse-speed", sample);
                }
                // Sleep until input arrives or a couple of ms pass.
                MsgWaitForMultipleObjects(0, std::ptr::null(), 0, 2, QS_ALLINPUT);
            }

            dev.dwFlags = RIDEV_REMOVE;
            dev.hwndTarget = std::ptr::null_mut();
            RegisterRawInputDevices(&dev, 1, std::mem::size_of::<RAWINPUTDEVICE>() as u32);
            DestroyWindow(hwnd);
        }
    }
}
