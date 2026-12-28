import hashlib
import io
import json
from pathlib import Path
import platform
import tarfile
from tempfile import TemporaryDirectory
import unittest
import zipfile

from scripts.runtime.offline_packages import read_package_manifest
from scripts.runtime.prepare_offline import _archive_bundle, prepare


class OfflineKitTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name) / "release mirror"
        self.version = "v0.2.26"
        self.assets = self.root / self.version
        self.assets.mkdir(parents=True)
        self.output = self.root / "transfer"

    def test_transfer_contains_only_matching_archive_checksum_and_installer(self):
        for target, installer in [
            ("x86_64-linux-musl", "install.sh"),
            ("aarch64-pc-windows-msvc", "install.ps1"),
        ]:
            with self.subTest(target=target):
                stem = f"devo-tui-{self.version}-{target}"
                script = b"echo offline"
                if installer.endswith(".ps1"):
                    archive = self.assets / f"{stem}.zip"
                    with zipfile.ZipFile(archive, "w") as bundle:
                        bundle.writestr(installer, script)
                        bundle.writestr("devo.exe", b"backend")
                else:
                    archive = self.assets / f"{stem}.tar.gz"
                    with tarfile.open(archive, "w:gz") as bundle:
                        member = tarfile.TarInfo(f"{stem}/{installer}")
                        member.size = len(script)
                        bundle.addfile(member, io.BytesIO(script))
                data = archive.read_bytes()
                checksum = f"{hashlib.sha256(data).hexdigest()}  {archive.name}\n".encode()
                (self.assets / "SHA256SUMS.txt").write_bytes(("0" * 64 + "  other-asset\n").encode() + checksum)
                output = self.output / target
                prepare(self.root.as_uri(), self.version, target, output)
                self.assertEqual(
                    {p.name: p.read_bytes() for p in output.iterdir()},
                    {archive.name: data, "SHA256SUMS.txt": checksum, installer: script},
                )
                with self.assertRaises(FileExistsError):
                    prepare(self.root.as_uri(), self.version, target, output)

    def test_rejects_unverified_bytes_before_reading_installer(self):
        target = "aarch64-apple-darwin"
        archive = self.assets / f"devo-tui-{self.version}-{target}.tar.gz"
        archive.write_bytes(b"broken archive")
        line = "0" * 64 + f"  {archive.name}\n"
        for checksums in ("", line, line * 2):
            with self.subTest(checksums=checksums):
                (self.assets / "SHA256SUMS.txt").write_text(checksums)
                with self.assertRaisesRegex(ValueError, "SHA-256"):
                    prepare(self.root.as_uri(), self.version, target, self.output)
                self.assertEqual(list(self.root.iterdir()), [self.assets])

    def test_missing_installer_leaves_no_partial_kit(self):
        target = "x86_64-pc-windows-msvc"
        archive = self.assets / f"devo-tui-{self.version}-{target}.zip"
        with zipfile.ZipFile(archive, "w") as bundle:
            bundle.writestr("devo.exe", b"backend")
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        (self.assets / "SHA256SUMS.txt").write_text(f"{digest}  {archive.name}\n")
        with self.assertRaisesRegex(ValueError, "install.ps1"):
            prepare(self.root.as_uri(), self.version, target, self.output)
        self.assertEqual(list(self.root.iterdir()), [self.assets])

    def test_package_only_kit_has_pinned_runtime_trees_and_matching_checksums(self):
        system = platform.system()
        arch = "aarch64" if platform.machine().lower() in ("arm64", "aarch64") else "x86_64"
        if system == "Windows":
            target, runtime_target, installer, extension = f"{arch}-pc-windows-msvc", f"{arch}-pc-windows-msvc", "install.ps1", ".zip"
        elif system == "Darwin":
            target, runtime_target, installer, extension = f"{arch}-apple-darwin", f"{arch}-apple-darwin", "install.sh", ".tar.gz"
        else:
            target, runtime_target, installer, extension = f"{arch}-linux-musl", f"{arch}-unknown-linux-musl", "install.sh", ".tar.gz"
        stem = f"devo-tui-{self.version}-{target}"
        root = self.root / stem
        root.mkdir()
        (root / installer).write_text("offline installer", encoding="utf-8")
        (root / ("devo.exe" if system == "Windows" else "devo")).write_bytes(b"backend")
        runtime = root / "runtime"
        runtime.mkdir()
        (runtime / "merge-packages.mjs").write_bytes((Path(__file__).parent / "merge-packages.mjs").read_bytes())
        (runtime / "node/lib/node_modules").mkdir(parents=True)
        (runtime / "python/bin").mkdir(parents=True)
        (runtime / "python-site/rlm").mkdir(parents=True)
        (runtime / "node/lib/node_modules/sample").mkdir()
        (runtime / "node/lib/node_modules/sample/package.json").write_text('{"name":"sample"}', encoding="utf-8")
        (runtime / "python-site/rlm/repl.py").write_text("# bundled", encoding="utf-8")
        (runtime / "manifest.json").write_text(json.dumps({"version": "0.2.26", "target": runtime_target, "node": "24.21.0", "python": "3.13.16"}), encoding="utf-8")
        archive = self.assets / f"{stem}{extension}"
        if extension == ".zip":
            with zipfile.ZipFile(archive, "w") as bundle:
                for item in root.rglob("*"):
                    bundle.write(item, Path(stem) / item.relative_to(root))
        else:
            with tarfile.open(archive, "w:gz") as bundle:
                bundle.add(root, arcname=stem)
        checksum = hashlib.sha256(archive.read_bytes()).hexdigest()
        (self.assets / "SHA256SUMS.txt").write_text(f"{checksum}  {archive.name}\n", encoding="utf-8")

        prepare(self.root.as_uri(), self.version, target, self.output, {"python": [], "node": []}, True)

        names = {path.name for path in self.output.iterdir()}
        self.assertEqual(names, {installer, "devo-packages-v1.txt", "packages.json", "merge-packages.mjs", "python-site" + extension, "node-global" + extension, "SHA256SUMS.txt"})
        self.assertEqual((self.output / installer).read_text(encoding="utf-8"), "offline installer")
        if extension == ".zip":
            with zipfile.ZipFile(self.output / "node-global.zip") as archive_file:
                self.assertIn("node-global/", archive_file.namelist())
        else:
            with tarfile.open(self.output / "node-global.tar.gz", "r:gz") as archive_file:
                self.assertIn("node-global", archive_file.getnames())
        checksums = (self.output / "SHA256SUMS.txt").read_text(encoding="utf-8").splitlines()
        for line in checksums:
            digest, name = line.split("  ", 1)
            self.assertEqual(hashlib.sha256((self.output / name).read_bytes()).hexdigest(), digest)

    def test_zip_release_rejects_path_traversal_before_extraction(self):
        archive = self.root / "unsafe.zip"
        with zipfile.ZipFile(archive, "w") as bundle:
            bundle.writestr("../../outside/install.ps1", "unsafe")
        with self.assertRaisesRegex(ValueError, "unsafe path"):
            _archive_bundle(archive, self.root, "release", True, "install.ps1")
        self.assertFalse((self.root.parent / "outside").exists())

    def test_package_manifest_requires_exact_pins_without_option_injection(self):
        manifest = self.root / "packages.json"
        manifest.write_text(json.dumps({"python": ["humanize==4.12.3"], "node": ["@scope/example@1.2.3"]}), encoding="utf-8")
        self.assertEqual(read_package_manifest(manifest), {"python": ["humanize==4.12.3"], "node": ["@scope/example@1.2.3"]})
        manifest.write_text(json.dumps({"python": ["--index-url==https://bad.example"], "node": []}), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "exact Python version"):
            read_package_manifest(manifest)
        manifest.write_text(json.dumps({"python": [], "node": ["is-number@7.0.x"]}), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "exact Node version"):
            read_package_manifest(manifest)
