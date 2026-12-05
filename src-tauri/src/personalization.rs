//! Reads the user's Windows personalization so the window can match it:
//! accent colour, whether transparency effects are on, and light/dark apps.
//! Read-only registry access (HKCU), nothing is changed.

use serde::Serialize;

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Personalization {
    /// Accent colour as "#rrggbb", if set.
    pub accent: Option<String>,
    /// Settings → Personalization → Colors → Transparency effects.
    pub transparency: bool,
    /// Apps use the light theme (false = dark).
    pub light_apps: bool,
}

#[cfg(windows)]
fn read_dword(subkey: &str, value: &str) -> Option<u32> {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
    let w = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let (k, v) = (w(subkey), w(value));
    let mut data: u32 = 0;
    let mut size = std::mem::size_of::<u32>() as u32;
    let rc = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            k.as_ptr(),
            v.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&mut data as *mut u32).cast(),
            &mut size,
        )
    };
    (rc == 0).then_some(data)
}

/// AccentColor is stored as 0xAABBGGRR.
fn abgr_to_hex(v: u32) -> String {
    let (r, g, b) = (v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff);
    format!("#{r:02x}{g:02x}{b:02x}")
}

#[tauri::command]
pub fn get_personalization() -> Personalization {
    #[cfg(windows)]
    {
        const DWM: &str = r"Software\Microsoft\Windows\DWM";
        const THEME: &str = r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize";
        Personalization {
            accent: read_dword(DWM, "AccentColor").map(abgr_to_hex),
            transparency: read_dword(THEME, "EnableTransparency").map_or(true, |v| v != 0),
            light_apps: read_dword(THEME, "AppsUseLightTheme").map_or(true, |v| v != 0),
        }
    }
    #[cfg(not(windows))]
    Personalization { accent: None, transparency: false, light_apps: true }
}

/// Asks Windows 11 not to round this window's corners (the app is square
/// throughout). Documented DWM attribute; ignored on Windows 10, which
/// doesn't round windows anyway.
#[cfg(windows)]
pub fn square_corners(hwnd: *mut std::ffi::c_void) {
    use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;
    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWCP_DONOTROUND: u32 = 1;
    let pref = DWMWCP_DONOTROUND;
    unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            (&pref as *const u32).cast(),
            std::mem::size_of::<u32>() as u32,
        );
    }
}

/// Opens Settings > Personalization > Colors (where transparency effects and
/// the accent colour live). Fixed URI; nothing from the page is passed through.
#[tauri::command]
pub fn open_color_settings() -> Result<(), String> {
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg("ms-settings:colors")
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    Err("Only available on Windows.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accent_byte_order() {
        // 0xAABBGGRR: alpha ff, blue d7, green 78, red 00 → #0078d7 (Windows default blue).
        assert_eq!(abgr_to_hex(0xffd7_7800), "#0078d7");
    }

    #[cfg(windows)]
    #[test]
    fn reads_without_panicking() {
        let p = get_personalization();
        if let Some(a) = p.accent {
            assert!(a.starts_with('#') && a.len() == 7);
        }
    }
}
