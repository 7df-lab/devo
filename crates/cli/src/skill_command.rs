//! Manage local skill packages using the same discovery and enablement rules as Devo.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail, ensure};
use clap::Subcommand;
use devo_skills::config_rules::SkillConfigRules;
use devo_skills::loader::{SkillRoot, load_skills_from_roots};
use devo_skills::{SkillName, SkillScope, canonicalize_for_identity};

use crate::extension_scope::ExtensionScope;

#[derive(Debug, Subcommand)]
pub(crate) enum SkillCommand {
    /// Copy a local skill folder (or the folder containing SKILL.md) and its resources.
    Add { source: PathBuf },
    /// List installed skills and their enablement in this scope.
    List,
    /// Delete an installed skill directory and its resources.
    Remove { name: String },
    /// Enable an installed skill.
    Enable { name: String },
    /// Disable an installed skill.
    Disable { name: String },
}

pub(crate) fn run_skill(scope: ExtensionScope, command: &SkillCommand) -> Result<()> {
    let mut store = scope.store()?;
    let config = &store.effective_config().skills;
    let base = store
        .extension_config_file()
        .parent()
        .context("missing configuration directory")?;
    let (kind, roots) = match scope {
        ExtensionScope::Global => (SkillScope::User, &config.user_roots),
        ExtensionScope::Project => (SkillScope::Repo, &config.workspace_roots),
    };
    let dir = base.join("skills");
    ensure!(
        !dir.is_symlink(),
        "refusing to manage a symlinked skills directory"
    );
    let root = SkillRoot {
        path: dir.clone(),
        scope: kind,
        plugin_id: None,
    };
    let rules = SkillConfigRules::from_entries(
        config
            .config
            .iter()
            .map(|entry| (entry.path.clone(), entry.name.clone(), entry.enabled)),
    );
    let installed = load_skills_from_roots([root], &rules);
    for error in &installed.errors {
        eprintln!("{}: {}", error.path.display(), error.message);
    }
    if let SkillCommand::Add { source } = command {
        ensure!(
            roots.iter().any(|path| base.join(path) == dir),
            "{} is not in the configured skill roots",
            dir.display()
        );
        let source =
            if source.is_file() && source.file_name().is_some_and(|name| name == "SKILL.md") {
                ensure!(!source.is_symlink(), "SKILL.md must be a regular file");
                source
                    .parent()
                    .filter(|p| !p.as_os_str().is_empty())
                    .unwrap_or(Path::new("."))
            } else {
                source.as_path()
            };
        ensure!(
            !source.is_symlink() && source.is_dir() && source.join("SKILL.md").is_file(),
            "expected a local directory with SKILL.md"
        );
        let source = source.canonicalize()?;
        fs::create_dir_all(&dir)?;
        ensure!(
            !dir.canonicalize()?.starts_with(&source),
            "cannot install a skill inside its source"
        );
        let package = load_skills_from_roots(
            [SkillRoot {
                path: source.clone(),
                scope: kind,
                plugin_id: None,
            }],
            &SkillConfigRules::default(),
        );
        if let Some(error) = package.errors.first() {
            bail!("{}: {}", error.path.display(), error.message);
        }
        let [skill] = package.skills.as_slice() else {
            bail!("expected exactly one skill in {}", source.display());
        };
        ensure!(
            skill.path_to_skills_md == canonicalize_for_identity(&source.join("SKILL.md")),
            "expected a top-level SKILL.md"
        );
        // Plain SKILL.md files derive their display name from the directory.
        // Validate the path component without changing its case.
        SkillName::new(&skill.name).map_err(anyhow::Error::msg)?;
        let destination = dir.join(&skill.name);
        ensure!(
            !installed.skills.iter().any(|s| s.name == skill.name)
                && !destination.try_exists()?
                && !destination.is_symlink(),
            "skill already exists in {}",
            dir.display()
        );
        // Stage outside discovery (hidden directory), then publish the complete package.
        let staging = tempfile::Builder::new()
            .prefix(".install-")
            .tempdir_in(&dir)?;
        copy_resources(&source, staging.path())?;
        fs::rename(staging.path(), &destination)?;
        println!("Added skill {} to {}", skill.name, destination.display());
        return Ok(());
    }

    let name = match command {
        SkillCommand::List => {
            if installed.skills.is_empty() {
                println!("No skills installed in {}.", dir.display());
            }
            for (skill, enabled) in installed.skills_with_enabled() {
                let state = if enabled { "yes" } else { "no" };
                println!(
                    "{}\tenabled={state}\tpath={}",
                    skill.name,
                    skill.path_to_skills_md.display()
                );
            }
            return Ok(());
        }
        SkillCommand::Enable { name }
        | SkillCommand::Disable { name }
        | SkillCommand::Remove { name } => name,
        SkillCommand::Add { .. } => unreachable!(),
    };
    let mut matches = installed.skills.iter().filter(|s| s.name == *name);
    let skill = matches
        .next()
        .with_context(|| format!("skill `{name}` not found in {}", dir.display()))?;
    ensure!(
        matches.next().is_none(),
        "ambiguous skill name `{name}` in {}",
        dir.display()
    );
    let file = &skill.path_to_skills_md;
    let rule_path = match store.workspace_root() {
        Some(workspace) => file
            .strip_prefix(canonicalize_for_identity(workspace))?
            .to_path_buf(),
        None => file.clone(),
    };
    if matches!(command, SkillCommand::Remove { .. }) {
        SkillName::new(name).map_err(anyhow::Error::msg)?;
        let package = dir.join(name);
        ensure!(
            !package.is_symlink()
                && !package.join("SKILL.md").is_symlink()
                && file == &canonicalize_for_identity(&package.join("SKILL.md"))
                && !installed.skills.iter().any(|other| other != skill
                    && other
                        .path_to_skills_md
                        .starts_with(canonicalize_for_identity(&package))),
            "refusing to remove a shared or nonstandard skill directory"
        );
        store.clear_skill_override(&rule_path)?;
        fs::remove_dir_all(&package)?;
        println!("Removed skill {name} from {}", package.display());
    } else {
        let enabled = matches!(command, SkillCommand::Enable { .. });
        store.set_skill_enabled(rule_path, enabled)?;
        let action = if enabled { "Enabled" } else { "Disabled" };
        println!("{action} skill {name} at {}", file.display());
    }
    Ok(())
}

fn copy_resources(source: &Path, destination: &Path) -> Result<()> {
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let path = entry.path();
        let target = destination.join(entry.file_name());
        if kind.is_dir() {
            if entry.file_name() == ".git" {
                continue;
            }
            fs::create_dir(&target)?;
            copy_resources(&path, &target)?;
        } else if kind.is_file() {
            fs::copy(&path, &target)?;
        } else {
            bail!("unsupported link or special file: {}", path.display());
        }
    }
    Ok(())
}
