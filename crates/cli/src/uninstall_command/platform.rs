use super::{Context, Path, PathBuf, Result, env, fs, remove_owned};
use std::ffi::OsStr;

pub(super) fn user_home() -> Option<PathBuf> {
    let variable = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    env::var_os(variable)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

pub(super) fn runtime_cache() -> Option<PathBuf> {
    if let Some(cache) = env::var_os("DEVO_RUNTIME_CACHE").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(cache));
    }
    if cfg!(windows) {
        env::var_os("LOCALAPPDATA").map(|base| PathBuf::from(base).join("devo/runtimes"))
    } else {
        env::var_os("XDG_CACHE_HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| user_home().map(|home| home.join(".cache")))
            .map(|base| base.join("devo/runtimes"))
    }
}

#[cfg(unix)]
pub(super) fn remove_path_entries(directory: &Path) -> Result<()> {
    use std::io::ErrorKind;

    let receipt = directory.join(".devo-path");
    let mut profiles = Vec::new();
    match fs::read_to_string(&receipt) {
        Ok(value) => {
            for &[profile, export] in value.lines().collect::<Vec<_>>().as_chunks::<2>().0 {
                profiles.push((PathBuf::from(profile), export.to_owned()));
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error).with_context(|| format!("read {}", receipt.display())),
    }
    // Older installers marked their edits in the profile itself.
    if let Some(home) = user_home() {
        let zsh = env::var_os("ZDOTDIR")
            .filter(|value| !value.is_empty())
            .map_or_else(|| home.clone(), PathBuf::from);
        let xdg = env::var_os("XDG_CONFIG_HOME")
            .filter(|value| !value.is_empty())
            .map_or_else(|| home.join(".config"), PathBuf::from);
        let export = format!("export PATH=\"{}:$PATH\"", directory.display());
        for profile in [
            home.join(".zshrc"),
            home.join(".zshenv"),
            home.join(".bashrc"),
            home.join(".bash_profile"),
            home.join(".profile"),
            zsh.join(".zshrc"),
            zsh.join(".zshenv"),
            xdg.join("zsh/.zshrc"),
            xdg.join("zsh/.zshenv"),
            xdg.join("bash/.bashrc"),
            xdg.join("bash/.bash_profile"),
        ] {
            profiles.push((profile, export.clone()));
        }
        profiles.push((
            home.join(".config/fish/config.fish"),
            format!("fish_add_path {}", directory.display()),
        ));
    }
    for (profile, export) in profiles {
        let original = match fs::read(&profile) {
            Ok(original) => original,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error).with_context(|| format!("read {}", profile.display())),
        };
        let mut lines = original.split_inclusive(|byte| *byte == b'\n').peekable();
        let mut kept: Vec<&[u8]> = Vec::new();
        while let Some(line) = lines.next() {
            if trim_newline(line) == b"# added by devo installer"
                && lines
                    .peek()
                    .is_some_and(|line| trim_newline(line) == export.as_bytes())
            {
                lines.next();
                if kept
                    .last()
                    .is_some_and(|line| trim_newline(line).is_empty())
                {
                    kept.pop();
                }
            } else {
                kept.push(line);
            }
        }
        let updated = kept.concat();
        if updated != original {
            fs::write(&profile, updated)
                .with_context(|| format!("update {}", profile.display()))?;
        }
    }
    remove_owned(&receipt)
}

#[cfg(unix)]
fn trim_newline(mut line: &[u8]) -> &[u8] {
    if let Some(prefix) = line.strip_suffix(b"\n") {
        line = prefix;
    }
    line.strip_suffix(b"\r").unwrap_or(line)
}

pub(super) fn remove_pack(path: &Path, digest: &OsStr) -> Result<()> {
    let mut lock_name = digest.to_os_string();
    lock_name.push(".lock");
    let lock_path = path.with_file_name(lock_name);
    let mut options = FileOptions::new();
    options.write(true);
    #[cfg(unix)]
    options.create_new(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt as _;
        // Match the installer's exclusive open, removing the lock on close.
        options.create(true).share_mode(0).custom_flags(0x04000000);
    }
    let lock = options.open(&lock_path).with_context(|| {
        format!(
            "lock {} for removal. Finish any running installer and retry",
            path.display()
        )
    })?;
    let removed = remove_owned(path);
    drop(lock);
    #[cfg(unix)]
    remove_owned(&lock_path)?;
    removed
}

use std::fs::OpenOptions as FileOptions;

#[cfg(unix)]
pub(super) fn remove_executable(exe: &Path, directories: &[&Path]) -> Result<()> {
    remove_owned(exe)?;
    for path in directories {
        let _ = fs::remove_dir(path);
    }
    println!("Devo uninstalled. Open a new terminal to refresh PATH.");
    Ok(())
}

#[cfg(windows)]
fn powershell() -> std::process::Command {
    use std::os::windows::process::CommandExt as _;
    let root = env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    let mut command = std::process::Command::new(
        PathBuf::from(root).join("System32/WindowsPowerShell/v1.0/powershell.exe"),
    );
    command
        .args(["-NoProfile", "-NonInteractive", "-Command"])
        .creation_flags(0x08000000);
    command
}

#[cfg(windows)]
pub(super) fn remove_path_entries(directory: &Path) -> Result<()> {
    let receipt = directory.join(".devo-path");
    let entry = match fs::read_to_string(&receipt) {
        Ok(entry) => entry,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error).with_context(|| format!("read {}", receipt.display())),
    };
    let status = powershell()
        .arg(r#"
$ErrorActionPreference = 'Stop'
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
if ($null -eq $key) { exit 0 }
try {
    $path = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ($null -eq $path) { exit 0 }
    $entry = $env:DEVO_UNINSTALL_PATH_ENTRY
    $parts = $path.Split(';')
    for ($i = 0; $i -lt $parts.Length; $i++) {
        if ($parts[$i] -ieq $entry) {
            $kept = @(for ($j = 0; $j -lt $parts.Length; $j++) { if ($j -ne $i) { $parts[$j] } })
            $key.SetValue('Path', ($kept -join ';'), $key.GetValueKind('Path'))
            break
        }
    }
} finally { $key.Dispose() }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class UninstallEnvironment {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr SendMessageTimeout(
        IntPtr window, uint message, UIntPtr wParam, string lParam,
        uint flags, uint timeout, out UIntPtr result);
}
'@
$result = [UIntPtr]::Zero
[void][UninstallEnvironment]::SendMessageTimeout(
    [IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)
"#)
        .env("DEVO_UNINSTALL_PATH_ENTRY", entry)
        .status()
        .context("remove the installer entry from the Windows user PATH")?;
    anyhow::ensure!(
        status.success(),
        "Updating the Windows user PATH failed ({status})."
    );
    remove_owned(&receipt)
}

#[cfg(windows)]
pub(super) fn remove_executable(exe: &Path, directories: &[&Path]) -> Result<()> {
    // Windows locks an executable until its process exits. Pass paths through
    // the child environment so PowerShell never interprets them as code.
    let mut command = powershell();
    command
        .env("DEVO_UNINSTALL_EXE", exe)
        .env("DEVO_UNINSTALL_PID", std::process::id().to_string())
        .arg(
            r#"
$ErrorActionPreference = 'Stop'
$parent = Get-Process -Id ([int]$env:DEVO_UNINSTALL_PID) -ErrorAction SilentlyContinue
if ($parent) { Wait-Process -InputObject $parent }
for ($i = 0; ; $i++) {
    try {
        Remove-Item -LiteralPath $env:DEVO_UNINSTALL_EXE -Force
        break
    } catch {
        if ($i -eq 25) { throw }
        Start-Sleep -Milliseconds 200
    }
}
foreach ($key in @('DEVO_UNINSTALL_DIR_0', 'DEVO_UNINSTALL_DIR_1', 'DEVO_UNINSTALL_DIR_2')) {
    $path = [Environment]::GetEnvironmentVariable($key)
    try { [IO.Directory]::Delete($path, $false) } catch [IO.IOException] {}
}
Write-Host 'Devo uninstalled. Open a new terminal to refresh PATH.'
"#,
        );
    for (index, path) in directories.iter().enumerate() {
        command.env(format!("DEVO_UNINSTALL_DIR_{index}"), path);
    }
    command
        .spawn()
        .context("schedule removal of the running Devo executable")?;
    println!("Devo will remove its executable after this process exits.");
    Ok(())
}
