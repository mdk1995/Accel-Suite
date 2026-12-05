mod bridge;
mod calibration;
mod hid;
mod hid_session;
mod mouse_monitor;
mod personalization;
mod profiles;
mod rawaccel;

use std::sync::atomic::{AtomicBool, Ordering};

/// Prevents two Apply operations from overlapping. The RawAccel driver already
/// serialises writes and sleeps ~1 s per write; this just keeps the UI honest.
#[derive(Default)]
pub struct ApplyLock(AtomicBool);

/// Releases the ApplyLock when dropped. Unlike a MutexGuard it is Send, so it
/// can be held across `.await` in an async Tauri command.
pub struct ApplyGuard<'a>(&'a AtomicBool);

impl ApplyLock {
    pub fn try_acquire(&self) -> Option<ApplyGuard<'_>> {
        self.0
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .ok()
            .map(|_| ApplyGuard(&self.0))
    }
}

impl Drop for ApplyGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

pub fn run() {
    tauri::Builder::default()
        .manage(ApplyLock::default())
        .manage(mouse_monitor::MouseMonitor::default())
        .manage(hid_session::HidSessions::default())
        .setup(|_app| {
            // Same starting size on every PC (1280×860 logical px, so display
            // scaling doesn't change it), shrunk to fit small screens.
            {
                use tauri::Manager;
                if let Some(win) = _app.get_webview_window("main") {
                    if let Ok(Some(mon)) = win.current_monitor() {
                        let scale = mon.scale_factor();
                        let area = mon.work_area().size.to_logical::<f64>(scale);
                        let w = 1280f64.min(area.width * 0.95);
                        let h = 860f64.min(area.height * 0.95);
                        let _ = win.set_size(tauri::LogicalSize::new(w, h));
                        let _ = win.center();
                    }
                }
            }
            // Square window corners on Windows 11 (the whole app is square).
            #[cfg(windows)]
            {
                use tauri::Manager;
                if let Some(win) = _app.get_webview_window("main") {
                    if let Ok(hwnd) = win.hwnd() {
                        personalization::square_corners(hwnd.0 as _);
                    }
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            rawaccel::rawaccel_status,
            rawaccel::apply_curve,
            rawaccel::read_rawaccel_curve,
            profiles::get_config,
            profiles::set_rawaccel_dir,
            profiles::list_profiles,
            profiles::save_profile,
            profiles::delete_profile,
            hid::hid_list,
            hid::hid_send_feature,
            hid::hid_get_feature,
            hid::hid_write,
            hid::hid_read,
            hid_session::hid_open,
            hid_session::hid_close,
            hid_session::hid_session_write,
            hid_session::hid_session_send_feature,
            hid_session::hid_session_get_feature,
            bridge::bridge_status,
            personalization::get_personalization,
            personalization::open_color_settings,
            mouse_monitor::start_mouse_monitor,
            mouse_monitor::stop_mouse_monitor,
            calibration::save_calibration_run,
            calibration::list_calibration_runs,
            calibration::load_calibration_run,
            calibration::delete_calibration_run,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Accel Suite");
}
