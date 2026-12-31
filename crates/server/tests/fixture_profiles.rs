//! Exercise fixture discovery once. Each stdio suite imports the shared
//! helpers as a module, which would also repeat any tests defined there.

#[path = "support/cargo_test_binary.rs"]
mod cargo_test_binary;

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use cargo_test_binary::TestProfile;
use pretty_assertions::assert_eq;
use tempfile::TempDir;

#[test]
fn binaries_and_builds_use_the_test_profile_and_target() -> Result<()> {
    let root = TempDir::new()?;
    let target_directory = root.path().join("custom-output");
    for (output, cargo_name) in [
        ("debug", "dev"),
        ("dev-fast", "dev-fast"),
        ("release", "release"),
    ] {
        for target in [None, Some("x86_64-pc-windows-msvc")] {
            let directory = target
                .map_or_else(
                    || target_directory.clone(),
                    |name| target_directory.join(name),
                )
                .join(output);
            for executable in [
                directory.join("deps").join("contract-test"),
                directory
                    .join("build")
                    .join("devo-server")
                    .join("abc123")
                    .join("out")
                    .join("contract-test"),
            ] {
                let profile = TestProfile::from_executable(&executable, &target_directory)?;
                assert_eq!(
                    profile,
                    TestProfile {
                        directory: directory.clone(),
                        cargo_name: cargo_name.to_owned(),
                        target_directory: target_directory.clone(),
                        target: target.map(OsString::from),
                    }
                );
                assert_eq!(
                    profile.binary_path("devo"),
                    directory.join(format!("devo{}", std::env::consts::EXE_SUFFIX))
                );
                let command = profile.build_command("devo-cli", "devo");
                let mut expected = [
                    "build",
                    "--quiet",
                    "--locked",
                    "--profile",
                    cargo_name,
                    "--target-dir",
                ]
                .map(OsString::from)
                .to_vec();
                expected.push(target_directory.as_os_str().to_owned());
                expected.extend(["-p", "devo-cli", "--bin", "devo"].map(OsString::from));
                if let Some(target) = target {
                    expected.extend(["--target", target].map(OsString::from));
                }
                assert_eq!(
                    command
                        .as_std()
                        .get_args()
                        .map(std::ffi::OsStr::to_owned)
                        .collect::<Vec<_>>(),
                    expected
                );
            }
        }
    }
    Ok(())
}

#[test]
fn unexpected_test_executable_layout_is_rejected() {
    let root = PathBuf::from("target");
    for path in [
        PathBuf::from_iter(["other", "test"]),
        PathBuf::from_iter(["debug", "out", "test"]),
        PathBuf::from_iter(["debug", "build", "package", "out", "test"]),
        PathBuf::from_iter(["debug", "not-build", "package", "hash", "out", "test"]),
        PathBuf::from_iter(["a", "b", "debug", "build", "package", "hash", "out", "test"]),
        PathBuf::from_iter(["a", "b", "debug", "deps", "test"]),
    ] {
        assert!(
            TestProfile::from_executable(&root.join(&path), &root).is_err(),
            "unexpected layout accepted: {}",
            path.display()
        );
    }
}

#[test]
fn stdio_fixture_binaries_share_the_test_output_directory() -> Result<()> {
    let executable = std::fs::canonicalize(std::env::current_exe()?)?;
    let target_directory = std::fs::canonicalize(
        Path::new(env!("CARGO_TARGET_TMPDIR"))
            .parent()
            .context("Cargo target directory")?,
    )?;
    let mcp = cargo_test_binary::current_binary_path("test_stdio_server")?;
    let devo = cargo_test_binary::current_binary_path("devo")?;
    let directory = mcp.parent().context("fixture output directory")?;
    assert_eq!(devo.parent(), Some(directory));
    // Check the real invocation without assuming Cargo creates a deps
    // directory. The stdio suites execute the actual built fixtures.
    let relative = directory.strip_prefix(&target_directory)?;
    assert!(matches!(relative.components().count(), 1 | 2));
    assert!(executable.starts_with(directory));
    assert_eq!(
        [mcp.file_name(), devo.file_name()],
        [
            Some(std::ffi::OsStr::new(&format!(
                "test_stdio_server{}",
                std::env::consts::EXE_SUFFIX
            ))),
            Some(std::ffi::OsStr::new(&format!(
                "devo{}",
                std::env::consts::EXE_SUFFIX
            ))),
        ],
    );
    Ok(())
}
