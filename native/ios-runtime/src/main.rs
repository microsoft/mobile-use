mod apps;
mod image;
mod tunnel;
mod usbmux;
mod wda;

use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use idevice::IdeviceService;
use idevice::services::lockdown::LockdownClient;

use crate::usbmux::make_provider;

#[derive(Parser)]
#[command(name = "mobile-use-ios-runtime")]
struct Cli {
    #[arg(long, global = true)]
    udid: Option<String>,
    #[arg(long = "tunnel-info-host", global = true, default_value = "127.0.0.1")]
    tunnel_info_host: String,
    #[arg(long = "tunnel-info-port", global = true, default_value_t = 0)]
    tunnel_info_port: u16,
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    Version,
    Info,
    Tunnel {
        #[command(subcommand)]
        action: TunnelAction,
    },
    Image {
        #[command(subcommand)]
        action: ImageAction,
    },
    Install {
        #[arg(long)]
        path: PathBuf,
    },
    Uninstall {
        bundle_id: String,
    },
    Apps {
        #[arg(long)]
        all: bool,
        #[arg(long)]
        list: bool,
    },
    Runwda {
        #[arg(long)]
        bundleid: String,
        #[arg(long)]
        testrunnerbundleid: Option<String>,
        #[arg(long)]
        xctestconfig: Option<String>,
    },
}

#[derive(Subcommand)]
enum TunnelAction {
    Start {
        #[arg(long)]
        userspace: bool,
        #[arg(long = "pair-record-path")]
        pair_record_path: Option<PathBuf>,
    },
}

#[derive(Subcommand)]
enum ImageAction {
    Auto {
        #[arg(long)]
        basedir: PathBuf,
    },
    List,
}

async fn run_info(udid: &str) -> Result<(), String> {
    let provider = make_provider(udid).await?;
    let mut lockdown = LockdownClient::connect(&provider)
        .await
        .map_err(|e| format!("failed to connect lockdown: {e}"))?;
    let unique_id = lockdown
        .get_value(Some("UniqueDeviceID"), None)
        .await
        .map_err(|e| format!("failed to read UniqueDeviceID: {e}"))?
        .as_string()
        .ok_or_else(|| "UniqueDeviceID is not a string".to_string())?
        .to_string();
    let product_version = lockdown
        .get_value(Some("ProductVersion"), None)
        .await
        .map_err(|e| format!("failed to read ProductVersion: {e}"))?
        .as_string()
        .ok_or_else(|| "ProductVersion is not a string".to_string())?
        .to_string();

    let out = serde_json::json!({
        "UniqueDeviceID": unique_id,
        "ProductVersion": product_version,
    });
    println!("{out}");
    Ok(())
}

fn require_udid(udid: Option<String>) -> Result<String, String> {
    udid.filter(|u| !u.trim().is_empty())
        .ok_or_else(|| "--udid is required".to_string())
}

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .init();

    let cli = Cli::parse();
    let result = match cli.command {
        Commands::Version => {
            println!("{{\"runtime\":\"mobile-use-ios-runtime\",\"version\":\"0.1.0\"}}");
            Ok(())
        }
        Commands::Info => match require_udid(cli.udid) {
            Ok(udid) => run_info(&udid).await,
            Err(e) => Err(e),
        },
        Commands::Tunnel {
            action: TunnelAction::Start { .. },
        } => match require_udid(cli.udid) {
            Ok(udid) => tunnel::run_tunnel(&udid, &cli.tunnel_info_host, cli.tunnel_info_port).await,
            Err(e) => Err(e),
        },
        Commands::Image { action } => match (require_udid(cli.udid), action) {
            (Ok(udid), ImageAction::Auto { basedir }) => image::run_image_auto(&udid, &basedir).await,
            (Ok(udid), ImageAction::List) => image::run_image_list(&udid).await,
            (Err(e), _) => Err(e),
        },
        Commands::Install { path } => match require_udid(cli.udid) {
            Ok(udid) => apps::run_install(&udid, &path).await,
            Err(e) => Err(e),
        },
        Commands::Uninstall { bundle_id } => match require_udid(cli.udid) {
            Ok(udid) => apps::run_uninstall(&udid, &bundle_id).await,
            Err(e) => Err(e),
        },
        Commands::Apps { .. } => match require_udid(cli.udid) {
            Ok(udid) => apps::run_apps_list(&udid).await,
            Err(e) => Err(e),
        },
        Commands::Runwda { bundleid, .. } => match require_udid(cli.udid) {
            Ok(udid) => wda::run_wda(&udid, &bundleid).await,
            Err(e) => Err(e),
        },
    };

    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("{err}");
            ExitCode::FAILURE
        }
    }
}
