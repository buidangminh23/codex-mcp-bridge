macro_rules! log {
    ($($arg:tt)*) => {{
        use std::io::Write;
        let _ = writeln!(std::io::stderr().lock(), $($arg)*);
    }};
}

mod catalog;
mod diagnostic;
mod engine;
mod process;
mod wire;

use anyhow::{bail, ensure, Context, Result};
use process::Launch;
use std::env;
use std::path::PathBuf;

fn start() -> Result<()> {
    let mut args = env::args_os().skip(1);
    let first = args.next().context("Expected the bridge supervisor script, worker and Node.js runtime")?;
    if first == "--version" || first == "-v" {
        println!("mcp-supervisor {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    let script = PathBuf::from(first);
    ensure!(
        script.is_absolute() && script.ends_with("src/mcp-supervisor.mjs"),
        "Expected the absolute bridge supervisor script"
    );
    let entry = args.next().and_then(|value| value.into_string().ok()).context("Missing or invalid worker")?;
    ensure!(
        matches!(
            entry.as_str(),
            "index.mjs"
                | "claude-bridge.mjs"
                | "native-relay-companion.mjs"
                | "antigravity-bridge.mjs"
                | "antigravity-outbound-bridge.mjs"
        ),
        "Unsupported bridge worker"
    );
    let node = PathBuf::from(args.next().context("Missing Node.js runtime")?);
    ensure!(node.is_absolute(), "Expected an absolute Node.js executable");
    let root = script.parent().and_then(|dir| dir.parent()).context("Missing package root")?.to_owned();
    let mut launch = Launch { node, script, root, entry, follow: false, early: true, pipe: None };
    let mut version = false;
    while let Some(flag) = args.next() {
        match flag.to_str() {
            Some("--root") => {
                launch.root = PathBuf::from(args.next().context("Missing root")?);
                ensure!(launch.root.is_absolute(), "Expected an absolute package root");
            }
            Some("--follow-install") => launch.follow = true,
            Some("--no-early-handshake") => launch.early = false,
            Some("--version" | "-v") => version = true,
            _ => bail!("Unsupported supervisor argument"),
        }
    }
    if version {
        launch.version()
    } else {
        engine::run(launch)
    }
}

fn main() {
    if let Err(error) = start() {
        log!("[bridge-supervisor] {error:#}");
        std::process::exit(1);
    }
}
