use std::fs;
use std::path::Path;
use std::process::{Command, Output};
#[cfg(windows)]
use std::time::{Duration, Instant};

use pretty_assertions::assert_eq;

fn write(path: &Path, data: impl AsRef<[u8]>) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, data).unwrap();
}

#[test]
fn installed_uninstall_keeps_only_requested_data_and_preserves_unrelated_files() {
    for (flags, expected) in [
        (&[][..], [false, false, false]),
        (&["--keep-config"][..], [true, false, false]),
        (&["--keep-history"][..], [false, true, false]),
        (&["--keep-runtimes"][..], [false, false, true]),
    ] {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("devo home");
        let install = root.path().join("shared bin");
        let exe = install.join(format!("devo{}", std::env::consts::EXE_SUFFIX));
        let cache = if flags.contains(&"--keep-runtimes") {
            home.join("cache/runtimes")
        } else {
            root.path().join("runtime cache")
        };
        let pack = cache.join("a".repeat(64));
        let damaged = cache.join(if cfg!(windows) {
            ".damaged-fixture"
        } else {
            ".damaged.fixture/previous"
        });
        let external = root.path().join("external executable");
        write(&home.join("config.toml"), "config");
        write(&home.join("sessions/fixture.jsonl"), "history");
        write(&home.join("outside.txt"), "unrelated");
        write(&pack.join(".complete"), "a".repeat(64));
        write(&damaged.join(".complete"), "a".repeat(64));
        write(&cache.join("unrelated.txt"), "cache neighbor");
        write(&external, "external");
        write(&install.join("runtime/manifest.json"), "{}");
        write(
            &install.join("runtime/node.external"),
            external.to_str().unwrap(),
        );
        write(&install.join("tui/src/index.js"), "");
        write(&install.join("another-tool"), "neighbor");
        fs::copy(env!("CARGO_BIN_EXE_devo"), &exe).unwrap();

        let run = |args: &[&str]| -> Output {
            Command::new(&exe)
                .arg("uninstall")
                .args(args)
                .env("DEVO_HOME", &home)
                .env("DEVO_RUNTIME_CACHE", &cache)
                .env("HOME", root.path())
                .env("USERPROFILE", root.path())
                .env_remove("ZDOTDIR")
                .env_remove("XDG_CONFIG_HOME")
                .current_dir(root.path())
                .output()
                .unwrap()
        };

        let declined = run(flags);
        assert!(!declined.status.success());
        assert!(String::from_utf8_lossy(&declined.stderr).contains("--yes"));
        assert!(exe.is_file());
        let output = run(&[&["--yes"], flags].concat());
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        #[cfg(windows)]
        {
            let deadline = Instant::now() + Duration::from_secs(10);
            while exe.exists() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        assert_eq!(
            [
                home.join("config.toml").exists(),
                home.join("sessions/fixture.jsonl").exists(),
                pack.exists(),
            ],
            expected
        );
        assert_eq!(damaged.exists(), expected[2]);
        assert_eq!(
            [
                exe.exists(),
                install.join("tui").exists(),
                install.join("runtime").exists(),
            ],
            [false, false, false]
        );
        assert_eq!(fs::read(&external).unwrap(), b"external");
        assert_eq!(fs::read(install.join("another-tool")).unwrap(), b"neighbor");
        assert_eq!(fs::read(home.join("outside.txt")).unwrap(), b"unrelated");
        assert_eq!(
            fs::read(cache.join("unrelated.txt")).unwrap(),
            b"cache neighbor"
        );
    }
}
