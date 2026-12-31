//! Physical journal layouts shared by indexing, strict lookup and deletion.
//! Temporary agent workspaces may contain entire independent devo homes.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

use super::RolloutStore;

impl RolloutStore {
    pub(crate) fn rollout_paths(&self) -> Result<Vec<PathBuf>> {
        let mut files = Vec::new();
        for (name, layout) in [
            ("sessions", Layout::Sessions),
            ("session-artifacts", Layout::Artifacts),
        ] {
            let root = self.data_root.join(name);
            if root
                .try_exists()
                .with_context(|| format!("inspect {}", root.display()))?
            {
                collect(&root, layout, &mut files)?;
            }
        }
        files.sort();
        Ok(files)
    }
}

#[derive(Clone, Copy)]
enum Layout {
    Sessions,
    Artifacts,
    RootArtifacts,
    LegacyChild,
}

fn collect(dir: &Path, layout: Layout, files: &mut Vec<PathBuf>) -> Result<()> {
    for entry in std::fs::read_dir(dir).with_context(|| format!("read dir {}", dir.display()))? {
        let entry = entry.with_context(|| format!("read entry in {}", dir.display()))?;
        let path = entry.path();
        let kind = entry
            .file_type()
            .with_context(|| format!("read file type for {}", path.display()))?;
        if kind.is_dir() {
            // Current children share sessions/<root>.jsonl. Only old sub-*
            // chains contain independent journals, at any generation.
            match layout {
                Layout::Sessions => {}
                Layout::Artifacts => collect(&path, Layout::RootArtifacts, files)?,
                Layout::RootArtifacts | Layout::LegacyChild => {
                    if entry
                        .file_name()
                        .to_str()
                        .is_some_and(|name| name.starts_with("sub-"))
                    {
                        collect(&path, Layout::LegacyChild, files)?;
                    }
                }
            }
        } else if kind.is_file()
            && matches!(layout, Layout::Sessions | Layout::LegacyChild)
            && path.extension().is_some_and(|ext| ext == "jsonl")
        {
            files.push(path);
        }
    }
    Ok(())
}
