//! Remove the application and user files owned by a CLI installation.

use std::env;
use std::fs::{self, File};
use std::io::{self, IsTerminal as _, Write as _};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use clap::Args;
use devo_util_paths::find_devo_home;
use devo_util_paths::runtime::RuntimeBundle;
use fs2::FileExt;

mod platform;

#[derive(Args, Debug)]
pub(crate) struct UninstallOptions {
    /// Keep user configuration, credentials, and customizations.
    #[arg(long)]
    keep_config: bool,
    /// Keep saved sessions, exports, and their database.
    #[arg(long)]
    keep_history: bool,
    /// Keep downloaded Node.js and Python packs in the shared cache.
    #[arg(long)]
    keep_runtimes: bool,
    /// Confirm removal without prompting.
    #[arg(long, short)]
    yes: bool,
}

const CONFIG: &[&str] = &[
    ".credentials.json",
    ".env",
    "auth.json",
    "config.toml",
    "custom-providers.json",
    "profiles",
    "settings.json",
    "mcp.json",
    "providers.json",
    "models.json",
    "keybindings.json",
    "sandbox.toml",
    "rules",
    "workspace-trust",
    "skills",
    "extensions",
    "prompts",
    "themes",
    "schedules.json",
    "cron-jobs.json",
];

const HISTORY: &[&str] = &[
    "sessions",
    "session-artifacts",
    "goal-records",
    "exports",
    "worktrees",
    "devo.db",
    "devo.db-shm",
    "devo.db-wal",
    "devo.db-journal",
    "schedule-outbox.json",
    "history.jsonl",
];

const STATE: &[&str] = &[
    "cache",
    "catalog.json",
    "logs",
    "devo-debug.log",
    "traces",
    "kernel-site",
    "update-check.json",
    "web-probe-cache.json",
    "server.lock.json",
    "daemon-update-restart.json",
    "daemon-update-restarts",
    ".sandbox",
    ".sandbox-bin",
    ".sandbox-secrets",
    "cap_sid",
];

pub(crate) fn run_uninstall(options: &UninstallOptions) -> Result<()> {
    let exe = env::current_exe().context("locate the running Devo executable")?;
    let parent = exe
        .parent()
        .context("locate the Devo installation directory")?;
    let bundle = RuntimeBundle::from_executable(&exe);
    if exe.file_name() != Some(format!("devo{}", env::consts::EXE_SUFFIX).as_ref())
        || (bundle.is_none() && !parent.join(".devo-development").is_file())
    {
        bail!("Run uninstall from the Devo CLI installation you want to remove.");
    }
    let root = bundle.as_ref().map_or(parent, |bundle| &bundle.root);
    let home = match find_devo_home() {
        Ok(home) => home,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            // An explicitly configured home may already have been removed.
            env::var_os("DEVO_HOME")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .ok_or(error)?
        }
        Err(error) => return Err(error.into()),
    };
    if home.is_dir() {
        let canonical = home.canonicalize()?;
        let user_home = platform::user_home();
        if canonical.parent().is_none()
            || user_home
                .and_then(|path| path.canonicalize().ok())
                .is_some_and(|path| path.starts_with(&canonical))
        {
            bail!(
                "DEVO_HOME must name a dedicated Devo directory (found {}).",
                home.display()
            );
        }
    }
    let mut protected = Vec::new();
    let mut caches = platform::runtime_cache().into_iter().collect::<Vec<_>>();
    for kind in ["python", "node"] {
        if let Some(path) = read_reference(&root.join(format!("runtime/{kind}.external"))) {
            if let Ok(target) = path.canonicalize() {
                protected.push(target);
            }
            protected.push(path);
        } else if let Some(path) = read_reference(&root.join(format!("runtime/{kind}.path")))
            && path.ends_with(Path::new("runtime").join(kind))
            && let Some(entry) = path.ancestors().nth(2)
            && is_pack(entry)
            && let Some(cache) = entry.parent()
        {
            caches.push(cache.to_path_buf());
        }
    }
    caches.sort_unstable();
    caches.dedup();

    let home = home.canonicalize().unwrap_or(home);
    let app = [root.join("tui"), root.join("runtime")];
    if options.keep_runtimes {
        protected.extend(caches.iter().filter_map(|cache| cache.canonicalize().ok()));
    }
    if options.keep_config || options.keep_history {
        protected.push(home.clone());
    }
    if bundle.is_some() && app.iter().any(|path| contains_protected(path, &protected)) {
        bail!(
            "A runtime or user directory to preserve is inside the Devo bundle. Move it out of the bundle before uninstalling."
        );
    }

    if !options.yes {
        if !io::stdin().is_terminal() {
            bail!("Uninstall needs confirmation. Pass --yes to proceed.");
        }
        eprintln!("Remove the Devo application at {}.", root.display());
        if !options.keep_config || !options.keep_history {
            let mut removing = Vec::new();
            if !options.keep_config {
                removing.push("configuration and credentials");
            }
            if !options.keep_history {
                removing.push("session history");
            }
            eprintln!("Remove {} from {}.", removing.join(" and "), home.display());
        }
        if !options.keep_runtimes {
            for cache in &caches {
                eprintln!("Remove cached Devo runtimes in {}.", cache.display());
            }
        }
        eprint!("Continue? [y/N] ");
        io::stderr().flush()?;
        let mut answer = String::new();
        io::stdin().read_line(&mut answer)?;
        if !matches!(answer.trim().to_ascii_lowercase().as_str(), "y" | "yes") {
            println!("Uninstall canceled.");
            return Ok(());
        }
    }

    let lock = home.join("server.lock");
    let server_guard = match File::options().read(true).write(true).open(&lock) {
        Ok(file) => {
            file.try_lock_exclusive().context(
                "Close running Devo sessions and stop any Devo daemon before uninstalling.",
            )?;
            Some(file)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error).with_context(|| format!("open {}", lock.display())),
    };
    platform::remove_path_entries(parent)?;
    if root != parent {
        platform::remove_path_entries(root)?;
    }
    if !options.keep_runtimes {
        for cache in &caches {
            remove_cached_packs(cache, &protected)?;
        }
    }

    let mut retained = protected.clone();
    // A custom runtime cache can live inside Devo home and have unrelated entries.
    retained.extend(caches.iter().filter_map(|cache| cache.canonicalize().ok()));
    retained.push(exe.canonicalize()?);
    for name in STATE
        .iter()
        .copied()
        .chain(
            (!options.keep_config)
                .then_some(CONFIG)
                .into_iter()
                .flatten()
                .copied(),
        )
        .chain(
            (!options.keep_history)
                .then_some(HISTORY)
                .into_iter()
                .flatten()
                .copied(),
        )
    {
        remove_unprotected(&home.join(name), &retained)?;
    }
    // tmp can also be used for user files in an explicitly configured home.
    let tmp = home.join("tmp");
    if tmp
        .symlink_metadata()
        .is_ok_and(|metadata| metadata.is_dir())
    {
        remove_unprotected(&tmp.join("arg0"), &retained)?;
        let _ = fs::remove_dir(tmp);
    }
    drop(server_guard);
    remove_unprotected(&lock, &retained)?;

    for directory in std::iter::once(parent).chain((root != parent).then_some(root)) {
        for name in ["rg", "devo-web-mcp"] {
            remove_unprotected(
                &directory.join(format!("{name}{}", env::consts::EXE_SUFFIX)),
                &protected,
            )?;
        }
        #[cfg(windows)]
        for name in ["devo-windows-sandbox-setup.exe", "devo-command-runner.exe"] {
            remove_unprotected(&directory.join(name), &protected)?;
        }
        remove_owned(&directory.join(".devo-development"))?;
    }
    if bundle.is_some() {
        // Keep the manifest until other application files have been removed,
        // so a failure can be retried from this executable.
        for path in &app {
            remove_owned(path)?;
        }
    }
    platform::remove_executable(&exe, &[parent, root, &home])
}

fn read_reference(path: &Path) -> Option<PathBuf> {
    let value = fs::read_to_string(path).ok()?;
    let target = PathBuf::from(value.trim_end_matches(['\r', '\n']));
    target.is_absolute().then_some(target)
}

fn is_pack(path: &Path) -> bool {
    pack_digest(path)
        .is_some_and(|digest| path.file_name().is_some_and(|name| name == digest.as_str()))
}

fn pack_digest(path: &Path) -> Option<String> {
    if !path
        .symlink_metadata()
        .is_ok_and(|metadata| metadata.is_dir())
    {
        return None;
    }
    let value = fs::read_to_string(path.join(".complete")).ok()?;
    let digest = value.trim();
    (digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| digest.to_owned())
}

fn remove_cached_packs(cache: &Path, protected: &[PathBuf]) -> Result<()> {
    let entries = match fs::read_dir(cache) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error).with_context(|| format!("read {}", cache.display())),
    };
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        if contains_protected(&path, protected) {
            continue;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if is_pack(&path) {
            platform::remove_pack(&path, &entry.file_name())?;
        } else if (name.starts_with(".damaged-") && pack_digest(&path).is_some())
            || (name.starts_with(".damaged.")
                && entry.file_type()?.is_dir()
                && pack_digest(&path.join("previous")).is_some())
        {
            remove_owned(&path)?;
        }
    }
    let _ = fs::remove_dir(cache);
    Ok(())
}

fn contains_protected(path: &Path, protected: &[PathBuf]) -> bool {
    let canonical = path.canonicalize().ok();
    protected.iter().any(|target| {
        target.starts_with(path)
            || canonical
                .as_ref()
                .is_some_and(|path| target.starts_with(path))
    })
}

fn remove_unprotected(path: &Path, protected: &[PathBuf]) -> Result<()> {
    if !contains_protected(path, protected) {
        remove_owned(path)?;
    }
    Ok(())
}

fn remove_owned(path: &Path) -> Result<()> {
    let result = match path.symlink_metadata() {
        Ok(metadata) if metadata.is_dir() => fs::remove_dir_all(path),
        #[cfg(windows)]
        Ok(metadata)
            if std::os::windows::fs::FileTypeExt::is_symlink_dir(&metadata.file_type()) =>
        {
            fs::remove_dir(path)
        }
        Ok(_) => fs::remove_file(path),
        Err(error) => Err(error),
    };
    match result {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result.with_context(|| format!("remove {}", path.display())),
    }
}
