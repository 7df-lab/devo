"""Download a complete terminal release and stage its matching offline installer."""

from __future__ import annotations

import argparse
import hashlib
import json
import ntpath
import os
from pathlib import Path
import posixpath
import re
import shutil
import subprocess
import tarfile
from tempfile import TemporaryDirectory
from urllib.request import urlopen
import zipfile

try:
    from .offline_packages import (
        file_sha256, install_package_manifest, python_key, read_package_manifest,
        target_host_matches, validate_packages, write_package_kit,
    )
except ImportError:
    from offline_packages import (
        file_sha256, install_package_manifest, python_key, read_package_manifest,
        target_host_matches, validate_packages, write_package_kit,
    )


RELEASES = "https://github.com/7df-lab/devo/releases/download"
TARGETS = [
    f"{arch}-{system}"
    for system in ("linux-musl", "apple-darwin", "pc-windows-msvc")
    for arch in ("x86_64", "aarch64")
]
HOST_TARGET = next((item for item in TARGETS if target_host_matches(item)), None)


def load_presets(path: Path, target: str | None = HOST_TARGET) -> dict:
    try:
        catalog = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise ValueError(f"Cannot read {path}: {error}. Place presets.json from the same release beside prepare_offline.py.") from error
    if not isinstance(catalog, dict) or type(catalog.get("schema_version")) is not int or catalog["schema_version"] != 1:
        raise ValueError(f"Expected schema_version 1 in {path}")
    presets = catalog.get("presets")
    if not isinstance(presets, dict) or not presets:
        raise ValueError(f"Expected a non-empty presets object in {path}")
    for name, entry in presets.items():
        if not name.strip() or name != name.strip() or "," in name or not isinstance(entry, dict):
            raise ValueError(f"Invalid preset {name!r} in {path}")
        if set(entry) - {"description", "includes", "python", "python_by_target", "node"}:
            raise ValueError(f"Unexpected field in preset {name!r} in {path}")
        if not isinstance(entry.get("description", ""), str):
            raise ValueError(f"Invalid description for preset {name!r}")
        includes = entry.get("includes", [])
        if not isinstance(includes, list) or any(not isinstance(item, str) or not item for item in includes):
            raise ValueError(f"Expected an array of included preset names in {name!r}")
        try:
            entry.update(validate_packages(entry))
            # Some releases bundle different versions of a required library by platform.
            variants = entry.get("python_by_target", {})
            if not isinstance(variants, dict) or variants.keys() - set(TARGETS):
                raise ValueError("Expected python_by_target to map supported targets to pins")
            defaults = {python_key(pin) for pin in entry["python"]}
            for platform, specs in variants.items():
                replacements = {}
                for pin in validate_packages({"python": specs})["python"]:
                    key = python_key(pin)
                    if key not in defaults or key in replacements:
                        raise ValueError(f"Expected a unique replacement for an existing Python pin on {platform}: {pin}")
                    replacements[key] = pin
                if platform == target:
                    entry["python"] = [replacements.get(python_key(pin), pin) for pin in entry["python"]]
        except ValueError as error:
            raise ValueError(f"Invalid preset {name!r}: {error}") from error
    # Validate the whole graph even when listing the catalog.
    list(expand_presets(presets, presets))
    return presets


def expand_presets(presets, names):
    visited = set()
    stack = []

    def visit(name):
        if name in visited:
            return
        if name in stack:
            raise ValueError(f"Circular preset reference: {' -> '.join(stack + [name])}")
        if name not in presets:
            source = f" included by {stack[-1]!r}" if stack else ""
            raise ValueError(f"Unknown preset {name!r}{source}. Use --list-presets to see available names.")
        stack.append(name)
        for child in presets[name].get("includes", []):
            yield from visit(child)
        stack.pop()
        visited.add(name)
        yield name

    for name in names:
        yield from visit(name)


def resolve_packages(presets, names, custom):
    expanded = list(expand_presets(presets, names))
    packages = {}
    overrides = []
    for kind, separator in (("python", "=="), ("node", "@")):
        selected = {}
        sources = {}
        entries = [(name, presets[name][kind]) for name in expanded]
        if custom is not None:
            entries.append(("--packages", custom[kind]))
        for source, specs in entries:
            for spec in specs:
                label, version = spec.rsplit(separator, 1)
                key = python_key(label) if kind == "python" else label.lower()
                if key in selected:
                    previous = selected[key]
                    old_label, old_version = previous.rsplit(separator, 1)
                    if old_version != version and (source != "--packages" or sources[key] == source):
                        raise ValueError(f"Conflicting {kind} versions: {previous} ({sources[key]}) and {spec} ({source})")
                    if kind == "python" and ("[" in label or "[" in old_label):
                        extras = set()
                        for item in (old_label, label):
                            if "[" in item:
                                extras.update(item.split("[")[1][:-1].split(","))
                        spec = f"{old_label.split('[')[0]}[{','.join(sorted(extras))}]=={version}"
                    elif old_version == version:
                        spec = previous
                    if old_version != version:
                        overrides.append(f"{previous} -> {spec}")
                selected[key] = spec
                sources[key] = source
        packages[kind] = list(selected.values())
    return packages, overrides


def show_plan(packages, names, overrides, packages_only, target=None):
    print("Presets:", ", ".join(names) or "none")
    print("Python:", ", ".join(packages["python"]) or "none")
    print("Node.js:", ", ".join(packages["node"]) or "none")
    for override in overrides:
        print(f"Override from --packages: {override}")
    python = {python_key(spec) for spec in packages["python"]}
    node = {spec.rsplit("@", 1)[0].lower() for spec in packages["node"]}
    if "playwright" in python | node:
        print("Warning: Supply matching Playwright browser binaries and Linux shared libraries separately.")
    if python & {"reportlab", "pdfplumber", "matplotlib", "plotly"}:
        print("Warning: Provide fonts for the languages used in PDFs and charts on the target.")
    if python & {"astropy", "skyfield", "sgp4"}:
        print("Warning: Stage ephemeris files, orbital elements and current Earth orientation/time data as needed.")
    if "astropy" in python and target == "aarch64-pc-windows-msvc":
        print("Warning: Windows ARM64 may need a local pyerfa build or a compatible wheel for Astropy.")
    if "gitpython" in python:
        print("Warning: GitPython requires a Git executable on the target.")
    if "ccsdspy" in python:
        print("Warning: ccsdspy is built from source during preparation. Allow access to build dependencies.")
    if "pyshark" in python:
        print("Warning: PyShark requires TShark on the target PATH to read captures. Supply it separately.")
    if "python-magic" in python:
        print("Warning: Supply libmagic for the target architecture and its magic database for python-magic.")
    if python & {"python-registry", "python-evtx"}:
        print("Warning: Allow pip to build source dependencies (hexdump for python-evtx, unicodecsv for python-registry).")
    pins = {spec.lower() for spec in packages["python"]}
    if target == "x86_64-apple-darwin" and "cbor2==6.3.0" in pins:
        print("Warning: Intel macOS needs a Rust build or a compatible CPython 3.13 wheel for cbor2==6.3.0.")
    if target == "aarch64-pc-windows-msvc" and "yara-python==4.5.4" in pins:
        print("Warning: Windows ARM64 needs a native build or a compatible CPython 3.13 wheel for yara-python==4.5.4.")
    if packages_only:
        print("Existing packages omitted from this update are preserved. Packages selected directly or as dependencies may update existing packages with the same names.")


def _safe_archive_path(name: str, link_name: str | None = None, hard_link: bool = False) -> bool:
    normalized = name.replace("\\", "/")
    drive, _ = ntpath.splitdrive(normalized)
    if drive or normalized.startswith("/") or "\x00" in normalized:
        return False
    if posixpath.normpath(normalized).startswith("../") or posixpath.normpath(normalized) == "..":
        return False
    if link_name is None:
        return True
    link = link_name.replace("\\", "/")
    drive, _ = ntpath.splitdrive(link)
    if drive or link.startswith("/") or "\x00" in link:
        return False
    resolved = posixpath.normpath(link if hard_link else posixpath.join(posixpath.dirname(normalized), link))
    return resolved != ".." and not resolved.startswith("../")


def _archive_bundle(archive: Path, destination: Path, stem: str, windows: bool, installer: str) -> Path:
    extracted = destination / "release"
    extracted.mkdir()
    if windows:
        with zipfile.ZipFile(archive) as bundle:
            if any(not _safe_archive_path(item.filename) for item in bundle.infolist()):
                raise ValueError("Release archive contains an unsafe path")
            bundle.extractall(extracted)
    else:
        with tarfile.open(archive, "r:gz") as bundle:
            for member in bundle.getmembers():
                link_name = member.linkname if member.issym() or member.islnk() else None
                if not _safe_archive_path(member.name, link_name, member.islnk()):
                    raise ValueError("Release archive contains an unsafe path")
            bundle.extractall(extracted)
    executable = "devo.exe" if windows else "devo"
    binaries = list(extracted.rglob(executable))
    if not binaries:
        raise ValueError(f"{executable} not found in the release archive")
    root = binaries[0].parent
    script = root / installer
    if not script.is_file():
        raise ValueError(f"Expected a regular {installer}")
    return root


def _write_release_archive(bundle: Path, destination: Path, name: str, windows: bool) -> None:
    if windows:
        with zipfile.ZipFile(destination, "w", compression=zipfile.ZIP_DEFLATED) as output:
            for item in sorted(bundle.rglob("*")):
                relative = Path(bundle.name) / item.relative_to(bundle)
                info = zipfile.ZipInfo(str(relative).replace("\\", "/"))
                info.external_attr = (item.stat().st_mode & 0xFFFF) << 16
                if item.is_dir():
                    output.writestr(info.filename.rstrip("/") + "/", b"")
                elif item.is_file():
                    output.writestr(info, item.read_bytes())
    else:
        with tarfile.open(destination, "w:gz") as output:
            output.add(bundle, arcname=bundle.name, recursive=True)


def prepare(
    base_url: str,
    version: str,
    target: str,
    output: Path,
    packages: dict[str, list[str]] | None = None,
    packages_only: bool = False,
    *,
    presets: list[str] | None = None,
    overrides: list[str] | None = None,
) -> None:
    if not re.fullmatch(r"v\d+\.\d+\.\d+(?:-[\w.-]+)?", version):
        raise ValueError("Expected a release tag in the form vMAJOR.MINOR.PATCH")
    if packages_only and packages is None:
        raise ValueError("--packages-only requires --packages or --preset")
    if output.exists():
        raise FileExistsError(f"Choose a new output directory: {output}")
    windows = target.endswith("-windows-msvc")
    print(f"devo {version} for {target}")
    show_plan(packages or {"python": [], "node": []}, presets or [], overrides or [], packages_only, target)
    if packages and any(packages.values()) and not target_host_matches(target):
        raise ValueError(f"Preparing packages for {target} requires a computer matching the target OS and CPU architecture")
    if packages:
        python = {python_key(spec) for spec in packages["python"]}
        if "pyshark" in python and not shutil.which("tshark"):
            print("Warning: TShark was not found on the preparation host PATH.")
        if "python-magic" in python:
            from ctypes.util import find_library
            names = ("magic", "libmagic", "libmagic-1", "magic1") if windows else ("magic",)
            mac_paths = ("/opt/homebrew/lib", "/usr/local/lib", "/opt/local/lib")
            if not any(map(find_library, names)) and not (
                target.endswith("-apple-darwin") and any((Path(folder) / "libmagic.dylib").is_file() for folder in mac_paths)
            ):
                print("Warning: Could not locate libmagic on the preparation host.")
    count = 0
    stem = f"devo-tui-{version}-{target}"
    name = stem + (".zip" if windows else ".tar.gz")
    installer_name = "install.ps1" if windows else "install.sh"
    url = f"{base_url.rstrip('/')}/{version}"
    print("Verifying release checksums...", flush=True)
    with urlopen(f"{url}/SHA256SUMS.txt", timeout=60) as response:
        checksums = response.read().decode("utf-8").splitlines()
    hashes = [line[:64] for line in checksums if line[64:] == f"  {name}"]
    if len(hashes) != 1 or not re.fullmatch("[0-9a-f]{64}", hashes[0]):
        raise ValueError(f"Missing or ambiguous SHA-256 for {name}")

    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as work:
        stage = Path(work)
        archive = stage / name
        digest = hashlib.sha256()
        print(f"Downloading {name}", flush=True)
        with urlopen(f"{url}/{name}", timeout=180) as response, archive.open("wb") as file:
            while chunk := response.read(1024 * 1024):
                digest.update(chunk)
                file.write(chunk)
        if digest.hexdigest() != hashes[0]:
            raise ValueError(f"SHA-256 mismatch for {name}")

        if packages is None:
            (stage / "SHA256SUMS.txt").write_bytes(f"{hashes[0]}  {name}\n".encode())
            if windows:
                with zipfile.ZipFile(archive) as bundle:
                    (stage / installer_name).write_bytes(bundle.read(installer_name))
            else:
                with tarfile.open(archive, "r:gz") as bundle:
                    member = bundle.getmember(f"{stem}/{installer_name}")
                    if not member.isfile():
                        raise ValueError(f"Expected a regular {installer_name}")
                    (stage / installer_name).write_bytes(bundle.extractfile(member).read())
        else:
            bundle_root = _archive_bundle(archive, stage, stem, windows, installer_name)
            resolved = install_package_manifest(bundle_root, packages, packages_only, presets=presets, expected_target=target)
            count = sum(map(len, resolved.values()))
            if packages_only:
                kit = stage / "package-kit"
                kit.mkdir()
                write_package_kit(bundle_root, kit, packages)
                shutil.copy2(bundle_root / installer_name, kit / installer_name)
                for item in list(stage.iterdir()):
                    if item != kit:
                        if item.is_dir():
                            shutil.rmtree(item)
                        else:
                            item.unlink()
                for item in kit.iterdir():
                    item.rename(stage / item.name)
                kit.rmdir()
            else:
                customized = stage / f"{name}.customized"
                _write_release_archive(bundle_root, customized, name, windows)
                customized.replace(archive)
                digest = file_sha256(archive)
                (stage / "SHA256SUMS.txt").write_text(f"{digest}  {name}\n", encoding="utf-8")
                shutil.copy2(bundle_root / installer_name, stage / installer_name)
                shutil.rmtree(stage / "release")

        stage.rename(output)
    size = sum(item.stat().st_size for item in output.iterdir() if item.is_file())
    print(f"Verified offline kit. Transfer the entire directory: {output}")
    print(f"Packaged dependencies: {count} (including transitive). Total size: {size:,} bytes")
    if windows:
        command = r".\install.ps1 -OfflinePackages $PWD.Path" if packages_only else r".\install.ps1 -Offline"
    else:
        command = "sh ./install.sh --offline-packages ." if packages_only else "sh ./install.sh --offline"
    print(f"On the target, run from the transferred directory: {command}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version", nargs="?", help="Release tag, including the leading v")
    parser.add_argument("target", nargs="?", choices=TARGETS)
    parser.add_argument("output", nargs="?", type=Path, help="New directory for the offline kit")
    inspect = parser.add_mutually_exclusive_group()
    inspect.add_argument("--list-presets", action="store_true", help="List local presets and descriptions offline")
    inspect.add_argument("--show-preset", metavar="NAME", help="Show direct pins for this host, including nested presets, offline")
    parser.add_argument("--preset", metavar="NAMES", action="append", default=[], help="Comma-separated presets, e.g. office,security (repeatable)")
    parser.add_argument("--packages", type=Path, help="Pinned Python/Node JSON manifest overriding preset versions")
    parser.add_argument("--packages-only", action="store_true", help="Prepare a package-only update including all desired extras")
    args = parser.parse_args()
    inspecting = args.list_presets or args.show_preset is not None
    if inspecting:
        if any((args.version, args.target, args.output, args.preset, args.packages, args.packages_only)):
            parser.error("Use --list-presets or --show-preset NAME on its own")
    elif not all((args.version, args.target, args.output)):
        parser.error("Preparation requires version, target and output")
    try:
        target = args.target or HOST_TARGET
        presets = load_presets(Path(__file__).resolve().with_name("presets.json"), target) if inspecting or args.preset else {}
        if args.list_presets:
            for name, entry in presets.items():
                print(f"{name:18} {entry.get('description', '')}")
            return
        names = list(dict.fromkeys(name.strip() for group in args.preset for name in group.split(",")))
        if args.show_preset is not None:
            names = [args.show_preset]
        custom = read_package_manifest(args.packages) if args.packages else None
        packages, overrides = resolve_packages(presets, names, custom)
        if inspecting:
            print(presets[args.show_preset].get("description", ""))
            if any(presets[name].get("python_by_target") for name in expand_presets(presets, names)):
                print("Target for platform-specific pins:", target or "catalog defaults")
            show_plan(packages, names, overrides, False, target)
            return
        prepare(os.getenv("DEVO_RELEASE_BASE_URL", RELEASES), args.version, args.target, args.output,
                packages if names or custom is not None else None, args.packages_only,
                presets=names, overrides=overrides)
    except (OSError, ValueError, KeyError, tarfile.TarError, zipfile.BadZipFile, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Unable to prepare offline installation: {error}\n")


if __name__ == "__main__":
    main()
