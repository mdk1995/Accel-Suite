//! OpenMouse-Bridge detection. Bridge is an optional, separately installed
//! service (its license is not stated yet, so it is not bundled). It listens on
//! loopback 127.0.0.1:17846. Only a reachability check for now; the request
//! protocol will be wired in once it is confirmed from Bridge's own docs.

use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

pub const BRIDGE_ADDR: &str = "127.0.0.1:17846";

#[tauri::command]
pub fn bridge_status() -> bool {
    let addr: SocketAddr = BRIDGE_ADDR.parse().unwrap();
    TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok()
}
