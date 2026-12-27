//! Shared ownership rules for CLI-managed MCP servers and skills.

use anyhow::{Result, ensure};
use clap::Args;
use clap::ValueEnum;
use devo_core::AppConfigStore;
use devo_util_paths::{APP_CONFIG_DIR_NAME, find_devo_home};

#[derive(Debug, Args)]
pub(crate) struct ExtensionScopeArgs {
    /// Manage the extension in the current project's .devo directory.
    #[arg(long, global = true, conflicts_with = "global")]
    local: bool,
    /// Manage the extension in your Devo home directory (the default).
    #[arg(long, global = true, conflicts_with = "local")]
    global: bool,
}

impl ExtensionScopeArgs {
    pub(crate) fn resolve(&self) -> Result<ExtensionScope> {
        ensure!(
            !(self.local && self.global),
            "choose either --local or --global"
        );
        Ok(if self.local {
            ExtensionScope::Project
        } else {
            ExtensionScope::Global
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub(crate) enum ExtensionScope {
    /// The current user's Devo home.
    Global,
    /// The current directory's .devo folder.
    Project,
}

impl ExtensionScope {
    pub(crate) fn store(self) -> Result<AppConfigStore> {
        let home = find_devo_home()?;
        let store = match self {
            Self::Global => AppConfigStore::load(home, /*workspace_root*/ None)?,
            Self::Project => {
                let cwd = std::env::current_dir()?;
                let dir = cwd.join(APP_CONFIG_DIR_NAME);
                ensure!(
                    !dir.is_symlink() && dir != home,
                    "project must have its own .devo directory"
                );
                AppConfigStore::for_project_extensions(home, &cwd)?
            }
        };
        ensure!(
            !store.extension_config_file().is_symlink(),
            "refusing to edit a symlinked config.toml"
        );
        Ok(store)
    }
}
