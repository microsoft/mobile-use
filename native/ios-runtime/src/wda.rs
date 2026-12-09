use std::sync::Arc;

use idevice::services::dvt::xctest::listener::XCUITestListener;
use idevice::services::dvt::xctest::{TestConfig, XCUITestService};
use idevice::services::installation_proxy::InstallationProxyClient;
use idevice::{IdeviceError, IdeviceService};

use crate::usbmux::make_provider;

struct StderrListener;

impl XCUITestListener for StderrListener {
    async fn test_case_did_fail(
        &mut self,
        test_class: &str,
        method: &str,
        message: &str,
        file: &str,
        line: u64,
    ) -> Result<(), IdeviceError> {
        eprintln!("XCTest failed: {test_class}.{method} ({file}:{line}): {message}");
        Ok(())
    }

    async fn log_message(&mut self, message: &str) -> Result<(), IdeviceError> {
        eprintln!("{message}");
        Ok(())
    }

    async fn log_debug_message(&mut self, message: &str) -> Result<(), IdeviceError> {
        eprintln!("{message}");
        Ok(())
    }

    async fn did_fail_to_bootstrap(&mut self, description: &str) -> Result<(), IdeviceError> {
        eprintln!("XCTest bootstrap failed: {description}");
        Err(IdeviceError::UnexpectedResponse(format!(
            "test runner failed to bootstrap: {description}"
        )))
    }

    async fn initialization_for_ui_testing_did_fail(
        &mut self,
        description: &str,
    ) -> Result<(), IdeviceError> {
        eprintln!("XCTest UI init failed: {description}");
        Ok(())
    }
}

pub async fn run_wda(udid: &str, bundle_id: &str) -> Result<(), String> {
    let provider = make_provider(udid).await?;
    let mut install_proxy = InstallationProxyClient::connect(&provider)
        .await
        .map_err(|e| format!("failed to connect installation_proxy: {e}"))?;

    let cfg = TestConfig::from_installation_proxy(&mut install_proxy, bundle_id, None)
        .await
        .map_err(|e| format!("did not find test app '{bundle_id}': {e}"))?;
    drop(install_proxy);

    let service = XCUITestService::new(Arc::new(provider));
    let mut listener = StderrListener;
    service
        .run(cfg, &mut listener, None)
        .await
        .map_err(|e| format!("runwda failed: {e}"))
}
