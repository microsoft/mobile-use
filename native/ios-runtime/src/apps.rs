use std::path::Path;

use idevice::IdeviceService;
use idevice::services::installation_proxy::InstallationProxyClient;
use serde::Serialize;

use crate::usbmux::make_provider;

#[derive(Serialize)]
struct AppEntry {
    #[serde(rename = "CFBundleIdentifier")]
    cf_bundle_identifier: String,
}

pub async fn run_apps_list(udid: &str) -> Result<(), String> {
    let provider = make_provider(udid).await?;
    let mut client = InstallationProxyClient::connect(&provider)
        .await
        .map_err(|e| format!("failed to connect installation_proxy: {e}"))?;
    let apps = client
        .get_apps(Some("Any"), None)
        .await
        .map_err(|e| format!("failed to list apps: {e}"))?;

    let mut entries: Vec<AppEntry> = apps
        .into_keys()
        .map(|id| AppEntry {
            cf_bundle_identifier: id,
        })
        .collect();
    entries.sort_by(|a, b| a.cf_bundle_identifier.cmp(&b.cf_bundle_identifier));

    let json = serde_json::to_string(&entries)
        .map_err(|e| format!("failed to serialize app list: {e}"))?;
    println!("{json}");
    Ok(())
}

pub async fn run_install(udid: &str, ipa_path: &Path) -> Result<(), String> {
    let provider = make_provider(udid).await?;
    idevice::utils::installation::install_package(&provider, ipa_path, None)
        .await
        .map_err(|e| format!("install failed: {e}"))
}

pub async fn run_uninstall(udid: &str, bundle_id: &str) -> Result<(), String> {
    let provider = make_provider(udid).await?;
    let mut client = InstallationProxyClient::connect(&provider)
        .await
        .map_err(|e| format!("failed to connect installation_proxy: {e}"))?;
    client
        .uninstall(bundle_id, None)
        .await
        .map_err(|e| format!("uninstall failed: {e}"))
}
