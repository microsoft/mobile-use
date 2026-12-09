use std::net::SocketAddr;
use std::str::FromStr;

use idevice::provider::UsbmuxdProvider;
use idevice::usbmuxd::{Connection, UsbmuxdAddr, UsbmuxdConnection};

pub fn resolve_usbmux_addr() -> Result<UsbmuxdAddr, String> {
    match std::env::var("USBMUXD_SOCKET_ADDRESS") {
        Ok(raw) if !raw.trim().is_empty() => {
            let trimmed = raw.trim();
            if let Some(rest) = trimmed.strip_prefix("tcp://") {
                let addr = SocketAddr::from_str(rest)
                    .map_err(|e| format!("invalid USBMUXD_SOCKET_ADDRESS '{raw}': {e}"))?;
                return Ok(UsbmuxdAddr::TcpSocket(addr));
            }
            #[cfg(unix)]
            if let Some(rest) = trimmed.strip_prefix("unix://") {
                return Ok(UsbmuxdAddr::UnixSocket(rest.to_string()));
            }
            #[cfg(unix)]
            if !trimmed.contains(':') {
                return Ok(UsbmuxdAddr::UnixSocket(trimmed.to_string()));
            }
            let addr = SocketAddr::from_str(trimmed)
                .map_err(|e| format!("invalid USBMUXD_SOCKET_ADDRESS '{raw}': {e}"))?;
            Ok(UsbmuxdAddr::TcpSocket(addr))
        }
        _ => Ok(UsbmuxdAddr::default()),
    }
}

pub async fn make_provider(udid: &str) -> Result<UsbmuxdProvider, String> {
    let addr = resolve_usbmux_addr()?;
    let mut conn = UsbmuxdConnection::new(
        addr.to_socket()
            .await
            .map_err(|e| format!("failed to connect to usbmuxd: {e}"))?,
        1,
    );
    let devices = conn
        .get_devices()
        .await
        .map_err(|e| format!("failed to list usbmuxd devices: {e}"))?;

    let device = devices
        .into_iter()
        .find(|d| d.udid == udid && d.connection_type == Connection::Usb)
        .ok_or_else(|| format!("USB device '{udid}' not found in usbmuxd"))?;

    Ok(UsbmuxdProvider {
        addr,
        tag: 1,
        udid: device.udid,
        device_id: device.device_id,
        label: "mobile-use-ios-runtime".to_string(),
    })
}
