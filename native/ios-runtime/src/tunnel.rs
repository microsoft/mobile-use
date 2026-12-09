use std::sync::Arc;

use idevice::IdeviceService;
use idevice::provider::RsdProvider;
use idevice::services::core_device_proxy::CoreDeviceProxy;
use idevice::services::rsd::RsdHandshake;
use tokio::io::{AsyncReadExt, AsyncWriteExt, copy_bidirectional};
use tokio::net::TcpListener;

use crate::usbmux::make_provider;

pub async fn run_tunnel(udid: &str, host: &str, port: u16) -> Result<(), String> {
    let provider = make_provider(udid).await?;
    let proxy = CoreDeviceProxy::connect(&provider)
        .await
        .map_err(|e| format!("failed to connect CoreDeviceProxy: {e}"))?;
    let rsd_port = proxy.tunnel_info().server_rsd_port;
    let adapter = proxy
        .create_software_tunnel()
        .map_err(|e| format!("failed to create software tunnel: {e}"))?;
    let mut handle = adapter.to_async_handle();

    // Verify RSD handshake succeeds before advertising /tunnels readiness.
    {
        let rsd_stream = handle
            .connect_to_service_port(rsd_port)
            .await
            .map_err(|e| format!("failed to connect RSD port {rsd_port}: {e}"))?;
        let _handshake = RsdHandshake::new(rsd_stream)
            .await
            .map_err(|e| format!("RSD handshake failed: {e}"))?;
    }

    let info_listener = TcpListener::bind((host, port))
        .await
        .map_err(|e| format!("failed to bind tunnel info listener {host}:{port}: {e}"))?;
    let actual_port = info_listener
        .local_addr()
        .map_err(|e| format!("failed to read local_addr: {e}"))?
        .port();

    let tun_port = actual_port.checked_add(1).unwrap_or(actual_port);
    let data_listener = if tun_port != actual_port {
        Some(
            TcpListener::bind((host, tun_port))
                .await
                .map_err(|e| format!("failed to bind tunnel proxy {host}:{tun_port}: {e}"))?,
        )
    } else {
        None
    };

    let udid_owned = udid.to_string();
    let payload = Arc::new(
        serde_json::to_string(&serde_json::json!([{
            "udid": udid_owned,
            "rsdPort": rsd_port,
            "userspaceTunPort": tun_port,
        }]))
        .map_err(|e| format!("json error: {e}"))?,
    );

    let info_task = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = info_listener.accept().await else {
                break;
            };
            let body = Arc::clone(&payload);
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                let _ = socket.read(&mut buf).await;
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = socket.write_all(response.as_bytes()).await;
            });
        }
    });

    let data_task = data_listener.map(|listener| {
        let handle_clone = handle.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut client, _)) = listener.accept().await else {
                    break;
                };
                let mut h = handle_clone.clone();
                tokio::spawn(async move {
                    let mut port_buf = [0u8; 2];
                    if client.read_exact(&mut port_buf).await.is_err() {
                        return;
                    }
                    let target_port = u16::from_be_bytes(port_buf);
                    if let Ok(mut remote) = h.connect_to_service_port(target_port).await {
                        let _ = copy_bidirectional(&mut client, &mut remote).await;
                    }
                });
            }
        })
    });

    let _ = tokio::signal::ctrl_c().await;
    info_task.abort();
    if let Some(t) = data_task {
        t.abort();
    }
    Ok(())
}
