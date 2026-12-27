//! Platform-specific self-upgrade launcher.
//!
//! On Unix, `devo upgrade` runs a short shell script in the current process
//! tree: it downloads `install.sh` into a temporary directory and executes it,
//! then reports the installer's exit status back to the caller. Unix systems can
//! generally replace an executable file while the old process is still running,
//! so no detached helper is needed.
//!
//! On Windows, the running `devo.exe` file is locked by the current process, so
//! it cannot be replaced in-place. The Windows path starts a detached PowerShell
//! process, passes it the current process id, and returns immediately. The
//! PowerShell script waits for this `devo.exe` process to exit, then downloads
//! and runs `install.ps1`, which can safely copy the new binary over the old one
//! after the lock has been released.

use std::env;
use std::io::{IsTerminal, Write};
use std::process::Command;

use anyhow::Context;
use anyhow::Result;
use anyhow::bail;
use devo_util_paths::runtime::RuntimeBundle;

#[cfg(unix)]
const INSTALL_SH_URL: &str = "https://raw.githubusercontent.com/7df-lab/devo/main/install.sh";
#[cfg(windows)]
const INSTALL_PS1_URL: &str = "https://raw.githubusercontent.com/7df-lab/devo/main/install.ps1";

pub fn run_upgrade() -> Result<()> {
    confirm_upgrade_target()?;
    run_platform_upgrade()
}

fn confirm_upgrade_target() -> Result<()> {
    let Some(bundle) = RuntimeBundle::current() else {
        return Ok(());
    };
    println!("Target installation: {}", bundle.root.display());
    println!("Node runtime: {}", bundle.node.display());
    println!("Node packages: {}", bundle.node_global_modules.display());
    println!("Python runtime: {}", bundle.python.display());
    println!("Python packages: {}", bundle.python_site.display());
    if !std::io::stdin().is_terminal() {
        bail!(
            "Cannot confirm this upgrade without a terminal. Run the installer with --yes after reviewing the target."
        );
    }
    print!("Upgrade this installation? [y/N] ");
    std::io::stdout()
        .flush()
        .context("flush upgrade confirmation prompt")?;
    let mut answer = String::new();
    std::io::stdin()
        .read_line(&mut answer)
        .context("read upgrade confirmation")?;
    if !matches!(answer.trim(), "y" | "Y" | "yes" | "YES") {
        bail!("Upgrade cancelled; the installation was not changed.");
    }
    Ok(())
}

fn configure_installer(command: &mut Command) {
    if let Some(bundle) = RuntimeBundle::current() {
        // Self-upgrade always replaces the bundle that launched this command.
        // Do not let an inherited install-dir override redirect the confirmed
        // operation to a second installation.
        command
            .env("DEVO_INSTALL_DIR", &bundle.root)
            .env("DEVO_INSTALL_ASSUME_YES", "1");
        if env::var_os("DEVO_NO_MODIFY_PATH").is_none() {
            command.env("DEVO_NO_MODIFY_PATH", "1");
        }
        for (kind, variable, executable) in [
            ("node", "DEVO_NODE", bundle.node),
            ("python", "DEVO_PYTHON", bundle.python),
        ] {
            if bundle
                .root
                .join(format!("runtime/{kind}.external"))
                .is_file()
            {
                command.env(variable, executable);
            } else {
                command.env_remove(variable);
            }
        }
    } else {
        // Source builds do not have a bundle root to confirm. Let the installer
        // handle its own existing-install prompt instead of bypassing it.
        command.env_remove("DEVO_INSTALL_ASSUME_YES");
    }
}

#[cfg(unix)]
fn run_platform_upgrade() -> Result<()> {
    println!("Downloading install.sh from {INSTALL_SH_URL} ...");

    let mut installer = Command::new("sh");
    configure_installer(&mut installer);
    let status = installer
        .arg("-c")
        .arg(unix_upgrade_script())
        .status()
        .context("run install.sh for devo upgrade")?;

    if !status.success() {
        bail!("devo upgrade failed with status {status}");
    }

    Ok(())
}

#[cfg(unix)]
fn unix_upgrade_script() -> String {
    format!(
        r#"set -eu
command -v curl >/dev/null 2>&1 || {{
    printf '%s\n' "Error: 'curl' is required but not installed." >&2
    exit 1
}}
tmp_dir="$(mktemp -d "${{TMPDIR:-/tmp}}/devo-upgrade.XXXXXX")"
trap 'rm -rf "$tmp_dir"' EXIT INT TERM
curl -fsSL '{INSTALL_SH_URL}' -o "$tmp_dir/install.sh"
sh "$tmp_dir/install.sh"
"#
    )
}

#[cfg(windows)]
fn run_platform_upgrade() -> Result<()> {
    use std::process::Stdio;

    let parent_pid = std::process::id();
    println!("Downloading install.ps1 from {INSTALL_PS1_URL} ...");
    let mut installer = Command::new("powershell.exe");
    configure_installer(&mut installer);
    installer
        .args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            &windows_upgrade_script(parent_pid),
        ])
        .stdin(Stdio::null())
        .spawn()
        .context("start install.ps1 for devo upgrade")?;

    println!("Started devo upgrade with install.ps1.");
    println!("The installer will continue after this devo.exe process exits.");
    Ok(())
}

#[cfg(windows)]
fn windows_upgrade_script(parent_pid: u32) -> String {
    format!(
        r#"$ErrorActionPreference = 'Stop'
$parent = Get-Process -Id {parent_pid} -ErrorAction SilentlyContinue
if ($parent) {{
    Wait-Process -Id {parent_pid}
}}
$script = Invoke-WebRequest -UseBasicParsing -Uri '{INSTALL_PS1_URL}'
Invoke-Expression $script.Content
"#
    )
}
