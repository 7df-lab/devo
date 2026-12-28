"""Exercise the three standalone release assets without using any public registry."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
import zipfile

from scripts.runtime.offline_packages import _node_versions, python_key, read_package_manifest, target_host_matches
from scripts.runtime.prepare_offline import TARGETS, load_presets, resolve_packages


SCRIPTS = Path(__file__).resolve().parent
CATALOG = SCRIPTS / "presets.json"


class PresetTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.tools = self.root / "release tools"
        self.tools.mkdir()
        for file in ("prepare_offline.py", "release_packs.py", "offline_packages.py", "presets.json"):
            shutil.copy2(SCRIPTS / file, self.tools)
        self.catalog = self.tools / "presets.json"
        self.custom = self.root / "custom.json"
        self.output = self.root / "transfer"
        self.target = next(target for target in TARGETS if target_host_matches(target))
        self.args = ["v0.2.26", self.target, str(self.output)]

    def cli(self, *args, success=True, env=None):
        # The helper must work without the checkout, from an arbitrary cwd.
        result = subprocess.run(
            [sys.executable, "-B", "-I", "-c", """
import runpy, sys
from pathlib import Path
def audit(event, args):
    if event in ('socket.connect', 'socket.getaddrinfo'):
        raise RuntimeError('Network access during local preparation')
sys.addaudithook(audit)
sys.path.insert(0, str(Path(sys.argv[1]).parent))
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name='__main__')
""", str(self.tools / "prepare_offline.py"), *args],
            cwd=self.root, capture_output=True, text=True,
            env={**os.environ, "DEVO_RELEASE_BASE_URL": self.root.as_uri(), **(env or {})},
        )
        if success:
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            return result.stdout
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertNotIn("Traceback", result.stderr)
        self.assertFalse(self.output.exists())
        return result.stdout + result.stderr

    def test_inspection_uses_script_directory_and_no_positionals(self):
        presets = load_presets(CATALOG)
        listing = self.cli("--list-presets")
        self.assertEqual(set(presets["all"]["includes"]), set(presets) - {"all"})
        self.assertEqual({line.split(maxsplit=1)[0] for line in listing.splitlines()}, set(presets))
        for entry in presets.values():
            self.assertIn(entry["description"], listing)
        details = self.cli("--show-preset", "engineering")
        for child in ("communication", "space", "telemetry", "simulation"):
            for pin in presets[child]["python"]:
                self.assertEqual(details.count(pin), 1)
        self.assertIn("ephemeris", details)
        self.assertFalse(self.output.exists())

    def test_all_and_multiple_presets_preserve_two_ecosystems(self):
        presets = load_presets(CATALOG)
        packages, overrides = resolve_packages(presets, ["all", "office"], None)
        self.assertEqual(overrides, [])
        for kind in ("python", "node"):
            expected = {pin for entry in presets.values() for pin in entry[kind]}
            self.assertEqual(sorted(packages[kind]), sorted(expected))
        self.assertIn("playwright==", self.cli("--show-preset", "browser"))
        self.assertIn("playwright@", self.cli("--show-preset", "node-browser"))

    def test_security_pins_and_warnings_for_each_target(self):
        names = """python-nmap scapy pwntools impacket pypykatz dpkt pyshark netaddr bitstring construct
            pefile pyelftools python-magic filetype
            python-evtx python-registry olefile cryptography pynacl pyopenssl asn1crypto cbor2 msgpack
            protobuf yara-python pysigma stix2 taxii2-client pandas regex python-dateutil psutil
            pyyaml tomlkit jsonschema matplotlib networkx plotly python-docx openpyxl jinja2""".split()
        for target in TARGETS:
            with self.subTest(target=target):
                catalog = load_presets(CATALOG, target)
                packages, overrides = resolve_packages(catalog, ["security"], None)
                direct = packages["python"]
                self.assertCountEqual(map(python_key, direct), names)
                self.assertEqual((packages["node"], overrides), ([], []))
                if target.endswith("-apple-darwin"):
                    pair = ["cryptography==48.0.1", "pyOpenSSL==26.2.0"]
                elif target == "aarch64-pc-windows-msvc":
                    pair = ["cryptography==46.0.3", "pyOpenSSL==26.2.0"]
                else:
                    pair = ["cryptography==50.0.2", "pyOpenSSL==26.5.1"]
                self.assertEqual([p for p in direct if python_key(p) in {"cryptography", "pyopenssl"}], pair)
        self.assertIn(self.target, self.cli("--show-preset", "security"))

    def test_security_deduplicates_shared_pins_before_custom_override(self):
        custom = {"python": ["python_dateutil==2.9.0.post0"], "node": ["is-number@7.0.0"]}
        catalog = load_presets(CATALOG, self.target)
        packages, overrides = resolve_packages(
            catalog,
            ["security", "development", "office", "data-analysis", "telemetry", "security"],
            custom,
        )
        direct = ", ".join(packages["python"])
        for pin in ("pandas==", "bitstring==", "psutil==", "openpyxl==", "matplotlib==", "python_dateutil=="):
            self.assertEqual(direct.count(pin), 1)
        self.assertEqual(overrides, ["python-dateutil==4.0.0 -> python_dateutil==2.9.0.post0"])
        self.assertEqual(packages["node"], ["is-number@7.0.0"])

    def test_nested_composition_normalizes_names_and_combines_extras(self):
        self.catalog.write_text(json.dumps({"schema_version": 1, "presets": {
            "base": {"python": ["Demo_lib[socks]==1"], "node": ["@scope/pkg@1.0.0"]},
            "other": {"includes": ["base"], "python": ["demo.lib[test]==1"]},
            "top": {"includes": ["other", "base"]},
        }}))
        custom = {"python": ["demo-lib==2"], "node": ["@scope/pkg@2.0.0"]}
        self.assertEqual(resolve_packages(load_presets(self.catalog), ["top"], custom), (
            {"python": ["Demo_lib[socks,test]==2"], "node": ["@scope/pkg@2.0.0"]},
            ["Demo_lib[socks,test]==1 -> Demo_lib[socks,test]==2", "@scope/pkg@1.0.0 -> @scope/pkg@2.0.0"],
        ))

    def test_conflicting_builtin_versions_fail_even_with_custom_override(self):
        for key, pins in [("python", ["Foo_bar==1", "foo.bar==2"]), ("node", ["@a/b@1.0.0", "@a/b@2.0.0"])]:
            with self.subTest(kind=key):
                self.catalog.write_text(json.dumps({"schema_version": 1, "presets": {
                    "first": {key: pins[:1]}, "second": {key: pins[1:]},
                }}))
                self.custom.write_text(json.dumps({key: pins[:1]}))
                message = self.cli(*self.args, "--preset", "first,second", "--packages", str(self.custom), success=False)
                for text in ("Conflicting", "first", "second", *pins):
                    self.assertIn(text, message)

    def test_invalid_graph_schema_and_pins(self):
        for entries, expected in [
            ({"one": {"includes": ["two"]}, "two": {"includes": ["one"]}}, "one -> two -> one"),
            ({"one": {"includes": ["missing"]}}, "Unknown preset 'missing'"),
            ({"one": {"includes": "two"}}, "array"),
            ({"one": {"python": ["pkg==latest"]}}, "exact Python"),
            ({"one": {"python_by_target": {"bad": []}}}, "supported targets"),
            ({"one": {"python_by_target": {TARGETS[0]: ["pkg"]}}}, "exact Python"),
            ({"one": {"python_by_target": {TARGETS[0]: ["pkg==1"]}}}, "unique replacement"),
            ({"one": {"node": ["pkg@^1.0.0"]}}, "exact Node"),
            ({"one": {"pyhton": []}}, "Unexpected field"),
        ]:
            with self.subTest(entries=entries):
                self.catalog.write_text(json.dumps({"schema_version": 1, "presets": entries}))
                self.assertIn(expected, self.cli("--list-presets", success=False))
        self.catalog.write_text('{"schema_version": 2, "presets": {}}')
        self.assertIn("schema_version", self.cli("--list-presets", success=False))
        self.catalog.write_text("{")
        self.assertIn("presets.json", self.cli("--list-presets", success=False))

    def test_unknown_selection_and_missing_catalog_leave_custom_workflows_intact(self):
        self.assertIn("--list-presets", self.cli("--show-preset", "offcie", success=False))
        self.assertIn("Unknown preset", self.cli(*self.args, "--preset", "office,", success=False))
        self.catalog.unlink()
        self.assertIn("presets.json", self.cli("--list-presets", success=False))
        self.assertIn("presets.json", self.cli(*self.args, "--preset", "excel", success=False))
        self.custom.write_text('{"schema":1,"python":["humanize==4.12.3"]}')
        self.assertIn("unrecognized arguments: --dry-run", self.cli("--list-presets", "--dry-run", success=False))
        self.assertIn("--packages or --preset", self.cli(*self.args, "--packages-only", success=False))

    def test_cross_target_preview_but_no_cross_install(self):
        target = next(target for target in TARGETS if not target_host_matches(target))
        args = ["v0.2.26", target, str(self.output), "--preset", "word"]
        self.assertIn("CPU architecture", self.cli(*args, success=False))

    def release(self):
        version = self.args[0]
        stem = f"devo-tui-{version}-{self.target}"
        windows = os.name == "nt"
        source = self.root / stem
        runtime = source / "runtime"
        app = runtime / "python-site/app_lib-1.dist-info"
        app.mkdir(parents=True)
        (runtime / "python-site/app_module.py").write_text("value = 1")
        (app / "METADATA").write_text("Name: app-lib\nVersion: 1\n")
        (source / ("install.ps1" if windows else "install.sh")).write_text("installer")
        (source / ("devo.exe" if windows else "devo")).write_text("backend")
        shutil.copy2(SCRIPTS / "merge-packages.mjs", runtime)
        (runtime / "manifest.json").write_text(json.dumps({
            "version": version[1:], "target": self.target, "python": "3.13.16", "node": "24.21.0",
        }))
        assets = self.root / version
        assets.mkdir()
        archive = Path(shutil.make_archive(str(assets / stem), "zip" if windows else "gztar", self.root, stem))
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        (assets / "SHA256SUMS.txt").write_text(f"{digest}  {archive.name}\n")
        self.catalog.write_text(json.dumps({"schema_version": 1, "presets": {"sample": {"python": ["demo==1"]}}}))

    def test_direct_application_conflict_fails_before_installation(self):
        self.release()
        self.custom.write_text('{"python":["App.Lib==2"]}')
        message = self.cli(*self.args, "--preset", "sample", "--packages", str(self.custom), success=False)
        self.assertIn("required app-lib==1", message)

    @unittest.skipUnless(sys.version_info[:2] == (3, 13) and importlib.util.find_spec("pip"),
                         "local wheel installation needs CPython 3.13 with pip")
    def test_security_offline_package_kit(self):
        self.release()
        shutil.copy2(CATALOG, self.catalog)
        pins = load_presets(CATALOG, self.target)["security"]["python"]
        # Minimal local wheels exercise pip and the archive without downloading native libraries.
        for pin in pins:
            name, version = pin.split("==")
            module = python_key(name).replace("-", "_")
            stem = f"{module}-{version}"
            with zipfile.ZipFile(self.root / f"{stem}-py3-none-any.whl", "w") as wheel:
                dist = f"{stem}.dist-info"
                wheel.writestr(f"{module}.py", f"version = '{version}'")
                wheel.writestr(f"{dist}/METADATA", f"Metadata-Version: 2.1\nName: {name}\nVersion: {version}\n")
                wheel.writestr(f"{dist}/WHEEL", "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n")
                wheel.writestr(f"{dist}/RECORD", "".join(f"{file},,\n" for file in wheel.namelist()))
        env = {"PIP_NO_INDEX": "1", "PIP_FIND_LINKS": self.root.as_uri(), "DEVO_PYTHON": sys.executable}
        self.cli(*self.args, "--preset", "security", "--packages-only", env=env)
        self.assertEqual(json.loads((self.output / "packages.json").read_text()), {
            "schema": 1, "presets": ["security"], "python": pins, "node": [],
            "resolved": {"python": sorted(pins), "node": []},
        })
        for line in (self.output / "SHA256SUMS.txt").read_text().splitlines():
            digest, name = line.split("  ")
            self.assertEqual(hashlib.sha256((self.output / name).read_bytes()).hexdigest(), digest)
        shutil.unpack_archive(next(self.output.glob("python-site.*")), self.output)
        self.assertEqual({p.stem for p in (self.output / "python-site").glob("*.py")},
                         {python_key(pin).replace("-", "_") for pin in pins})

    @unittest.skipUnless(sys.version_info[:2] == (3, 13) and importlib.util.find_spec("pip"),
                         "local wheel installation needs CPython 3.13 with pip")
    def test_real_pip_with_local_wheels_and_conflicting_transitive_dependency(self):
        self.release()
        for module, requirement in [("demo", "Requires-Dist: helper==1\n"), ("helper", "")]:
            with zipfile.ZipFile(self.root / f"{module}-1-py3-none-any.whl", "w") as wheel:
                dist = f"{module}-1.dist-info"
                wheel.writestr(f"{module}.py", "import helper\nvalue = helper.value" if requirement else "value = 42")
                wheel.writestr(f"{dist}/METADATA", f"Metadata-Version: 2.1\nName: {module}\nVersion: 1\n{requirement}")
                wheel.writestr(f"{dist}/WHEEL", "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n")
                wheel.writestr(f"{dist}/RECORD", "".join(f"{file},,\n" for file in wheel.namelist()))
        env = {"PIP_NO_INDEX": "1", "PIP_FIND_LINKS": self.root.as_uri(), "DEVO_PYTHON": sys.executable}
        self.cli(*self.args, "--preset", "sample", "--packages-only", env=env)
        manifest = self.output / "packages.json"
        self.assertEqual(json.loads(manifest.read_text()), {
            "schema": 1, "presets": ["sample"], "python": ["demo==1"], "node": [],
            "resolved": {"python": ["demo==1", "helper==1"], "node": []},
        })
        self.assertEqual(read_package_manifest(manifest), {"python": ["demo==1"], "node": []})
        shutil.unpack_archive(next(self.output.glob("python-site.*")), self.output)
        subprocess.run([sys.executable, "-S", "-c", "import demo; assert demo.value == 42"],
                       check=True, cwd=self.output / "python-site")
        self.output = self.root / "conflict"
        with zipfile.ZipFile(self.root / "demo-2-py3-none-any.whl", "w") as wheel:
            wheel.writestr("demo-2.dist-info/METADATA", "Metadata-Version: 2.1\nName: demo\nVersion: 2\nRequires-Dist: app-lib==2\n")
            wheel.writestr("demo-2.dist-info/WHEEL", "Wheel-Version: 1.0\nTag: py3-none-any\n")
        self.custom.write_text('{"python":["demo==2"]}')
        message = self.cli(*self.args[:2], str(self.output), "--packages", str(self.custom), env=env, success=False)
        self.assertIn("app-lib==2", message)
        self.assertIn("conflicts", message)
        with zipfile.ZipFile(self.root / "other-1-py3-none-any.whl", "w") as wheel:
            wheel.writestr("other-1.dist-info/METADATA", "Metadata-Version: 2.1\nName: other\nVersion: 1\n")
            wheel.writestr("other-1.dist-info/WHEEL", "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n")
            wheel.writestr("app_module.py", "value = 2")
            wheel.writestr("other-1.dist-info/RECORD", "app_module.py,,\n")
        self.custom.write_text('{"python":["other==1"]}')
        message = self.cli(*self.args[:2], str(self.output), "--packages", str(self.custom), env=env, success=False)
        self.assertIn("would overwrite devo's bundled Python file app_module.py", message)

    @unittest.skipUnless(shutil.which("node"), "installed package merging requires Node.js")
    def test_upgrade_keeps_newer_release_distribution_over_old_preset_pin(self):
        old, new = self.root / "old", self.root / "new"
        for runtime, version in ((old, "6.2.1"), (new, "6.3.0")):
            site = runtime / "python-site"
            dist = site / f"lxml-{version}.dist-info"
            dist.mkdir(parents=True)
            (site / "lxml.py").write_text(f"version = '{version}'")
            (dist / "METADATA").write_text(f"Name: lxml\nVersion: {version}\n")
            (dist / "RECORD").write_text(f"lxml.py,,\n{dist.name}/METADATA,,\n{dist.name}/RECORD,,\n")
        (old / "packages.json").write_text('{"schema":1,"presets":["browser"],"python":["lxml==6.2.1"],"node":[]}')
        subprocess.run(["node", SCRIPTS / "merge-packages.mjs", "full-upgrade", old, new], check=True)
        self.assertEqual((new / "python-site/lxml.py").read_text(), "version = '6.3.0'")
        self.assertEqual([item.name for item in (new / "python-site").glob("*.dist-info")], ["lxml-6.3.0.dist-info"])
        self.assertEqual(read_package_manifest(new / "packages.json"), {"python": ["lxml==6.3.0"], "node": []})

    def test_node_metadata_preserves_distinct_nested_versions_and_ignores_fixtures(self):
        modules = self.root / "node_modules"
        for module, name, version in [
            ("@team/cli", "@team/cli", "1.0.0"),
            ("@team/cli/node_modules/helper", "helper", "2.0.0"),
            ("tool", "tool", "1.0.0"),
            ("tool/node_modules/helper", "helper", "3.0.0"),
            ("tool/tests/sample", "fixture", "4.0.0"),
        ]:
            directory = modules / module
            directory.mkdir(parents=True)
            (directory / "package.json").write_text(json.dumps({"name": name, "version": version}))
        self.assertEqual(sorted(_node_versions(modules)), ["@team/cli@1.0.0", "helper@2.0.0", "helper@3.0.0", "tool@1.0.0"])
