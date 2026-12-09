use std::path::Path;

use idevice::provider::{IdeviceProvider, RsdProvider};
use idevice::services::core_device_proxy::CoreDeviceProxy;
use idevice::services::lockdown::LockdownClient;
use idevice::services::mobile_image_mounter::ImageMounter;
use idevice::services::rsd::RsdHandshake;
use idevice::{IdeviceService, RsdService};

use crate::usbmux::make_provider;

const DDI_BASE_URL: &str =
    "https://raw.githubusercontent.com/doronz88/DeveloperDiskImage/main/PersonalizedImages/Xcode_iOS_DDI_Personalized";

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn extract_signatures(devices: &[plist::Value]) -> Vec<String> {
    devices
        .iter()
        .filter_map(|entry| entry.as_dictionary())
        .filter_map(|dict| dict.get("ImageSignature"))
        .filter_map(|val| val.as_data())
        .filter(|bytes| !bytes.is_empty())
        .map(hex_encode)
        .collect()
}

pub async fn run_image_list(udid: &str) -> Result<(), String> {
    let provider = make_provider(udid).await?;
    let mut mounter = ImageMounter::connect(&provider)
        .await
        .map_err(|e| format!("failed to connect mobile_image_mounter: {e}"))?;
    let devices = mounter
        .copy_devices()
        .await
        .map_err(|e| format!("copy_devices failed: {e}"))?;

    // Per mobile_image_mounter protocol note, query lockdown after mounter.
    if let Ok(mut lockdown) = LockdownClient::connect(&provider).await {
        let _ = lockdown.get_value(Some("ProductVersion"), None).await;
    }

    for sig in extract_signatures(&devices) {
        let line = serde_json::json!({
            "level": "INFO",
            "msg": "image signature",
            "signature": sig,
        });
        eprintln!("{line}");
    }
    Ok(())
}

async fn ensure_ddi_file(basedir: &Path, filename: &str) -> Result<Vec<u8>, String> {
    let local_path = basedir.join(filename);
    if let Ok(bytes) = tokio::fs::read(&local_path).await {
        if !bytes.is_empty() {
            return Ok(bytes);
        }
    }
    tokio::fs::create_dir_all(basedir)
        .await
        .map_err(|e| format!("failed to create devimages dir: {e}"))?;
    let url = format!("{DDI_BASE_URL}/{filename}");
    let resp = idevice::http::get(&url)
        .await
        .map_err(|e| format!("failed to download {url}: {e}"))?;
    if !(200..300).contains(&resp.status) || resp.body.is_empty() {
        return Err(format!("failed to download {url}: HTTP {}", resp.status));
    }
    let bytes = resp.body;
    tokio::fs::write(&local_path, &bytes)
        .await
        .map_err(|e| format!("failed to cache {filename}: {e}"))?;
    Ok(bytes)
}

pub async fn run_image_auto(udid: &str, basedir: &Path) -> Result<(), String> {
    let provider = make_provider(udid).await?;

    // Fast path: already mounted.
    if let Ok(mut mounter) = ImageMounter::connect(&provider).await {
        if let Ok(devices) = mounter.copy_devices().await {
            if !extract_signatures(&devices).is_empty() {
                if let Ok(mut lockdown) = LockdownClient::connect(&provider).await {
                    let _ = lockdown.get_value(Some("ProductVersion"), None).await;
                }
                return Ok(());
            }
        }
    }

    let mut lockdown = LockdownClient::connect(&provider)
        .await
        .map_err(|e| format!("failed to connect lockdown: {e}"))?;
    let pairing_file = provider
        .get_pairing_file()
        .await
        .map_err(|e| format!("failed to read pairing file: {e}"))?;
    lockdown
        .start_session(&pairing_file)
        .await
        .map_err(|e| format!("failed to start lockdown session: {e}"))?;
    let ecid = lockdown
        .get_value(Some("UniqueChipID"), None)
        .await
        .map_err(|e| format!("failed to read UniqueChipID: {e}"))?
        .as_unsigned_integer()
        .ok_or_else(|| "UniqueChipID is not an integer".to_string())?;
    drop(lockdown);

    let image = ensure_ddi_file(basedir, "Image.dmg").await?;
    let trust_cache = ensure_ddi_file(basedir, "Image.dmg.trustcache").await?;
    let build_manifest = ensure_ddi_file(basedir, "BuildManifest.plist").await?;

    let proxy = CoreDeviceProxy::connect(&provider)
        .await
        .map_err(|e| format!("failed to connect CoreDeviceProxy: {e}"))?;
    let rsd_port = proxy.tunnel_info().server_rsd_port;
    let adapter = proxy
        .create_software_tunnel()
        .map_err(|e| format!("failed to create software tunnel: {e}"))?;
    let mut handle = adapter.to_async_handle();
    let rsd_stream = handle
        .connect_to_service_port(rsd_port)
        .await
        .map_err(|e| format!("failed to connect RSD port {rsd_port}: {e}"))?;
    let mut handshake = RsdHandshake::new(rsd_stream)
        .await
        .map_err(|e| format!("RSD handshake failed: {e}"))?;
    let mut mounter = ImageMounter::connect_rsd(&mut handle, &mut handshake)
        .await
        .map_err(|e| format!("failed to connect ImageMounter over RSD: {e}"))?;

    mounter
        .mount_personalized_rsd(
            &mut handle,
            &mut handshake,
            image,
            trust_cache,
            &build_manifest,
            None,
            ecid,
        )
        .await
        .map_err(|e| format!("mount_personalized_rsd failed: {e}"))?;

    Ok(())
}
