"""Download and assemble versioned devo release packs."""

from __future__ import annotations

import hashlib
import ntpath
import os
from pathlib import Path
import posixpath
import re
import shutil
import tarfile
from tempfile import TemporaryDirectory
from urllib.request import urlopen
import zipfile

try:
    from .offline_packages import file_sha256
except ImportError:
    from offline_packages import file_sha256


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


def _extract_archive(archive: Path, destination: Path, windows: bool) -> None:
    destination.mkdir(parents=True)
    if windows:
        with zipfile.ZipFile(archive) as bundle:
            if any(not _safe_archive_path(item.filename) for item in bundle.infolist()):
                raise ValueError("Release archive contains an unsafe path")
            bundle.extractall(destination)
        return
    with tarfile.open(archive, "r:gz") as bundle:
        for member in bundle.getmembers():
            link_name = member.linkname if member.issym() or member.islnk() else None
            if not _safe_archive_path(member.name, link_name, member.islnk()):
                raise ValueError("Release archive contains an unsafe path")
        bundle.extractall(destination)


def _release_checksums(lines: list[str]) -> dict[str, str]:
    checksums = {}
    for line in lines:
        if not line:
            continue
        match = re.fullmatch(r"([a-fA-F0-9]{64})  ([^\\/\s]+)", line)
        if not match or match[2] in checksums:
            raise ValueError("Invalid or duplicate release SHA-256 entry")
        checksums[match[2]] = match[1].lower()
    return checksums


def _download_asset(base_url: str, name: str, destination: Path, expected_digest: str) -> None:
    digest = hashlib.sha256()
    try:
        with urlopen(f"{base_url.rstrip('/')}/{name}", timeout=180) as response, destination.open("wb") as file:
            while chunk := response.read(1024 * 1024):
                digest.update(chunk)
                file.write(chunk)
    except Exception:
        destination.unlink(missing_ok=True)
        raise
    if digest.hexdigest() != expected_digest:
        destination.unlink(missing_ok=True)
        raise ValueError(f"SHA-256 mismatch for {name}")


def _runtime_binary(kind: str, windows: bool) -> Path:
    if windows:
        return Path("runtime", kind, f"{kind}.exe")
    return Path("runtime", kind, "bin", "node" if kind == "node" else "python3")


def _cached_runtime(cache: Path, kind: str, digest: str, windows: bool) -> Path | None:
    entry = cache / digest
    binary = entry / _runtime_binary(kind, windows)
    try:
        if (entry / ".complete").read_text(encoding="utf-8").strip() != digest:
            return None
        expected = (entry / ".binary.sha256").read_text(encoding="utf-8").strip()
        if not binary.is_file() or file_sha256(binary) != expected.lower():
            return None
    except OSError:
        return None
    return entry / "runtime" / kind


def _default_runtime_cache() -> Path:
    configured = os.environ.get("DEVO_RUNTIME_CACHE")
    if configured:
        return Path(configured)
    if os.name == "nt":
        root = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData/Local")
    else:
        root = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
    return root / "devo" / "runtimes"


def _cached_runtime_archive(cache: Path, base_url: str, kind: str, asset: str, digest: str) -> Path:
    archive_cache = cache / ".prepare-packs"
    archive_cache.mkdir(parents=True, exist_ok=True)
    suffix = ".zip" if asset.endswith(".zip") else ".tar.gz"
    archive = archive_cache / f"{kind}-{digest}{suffix}"
    if archive.is_file() and file_sha256(archive) == digest:
        return archive
    archive.unlink(missing_ok=True)
    with TemporaryDirectory(dir=archive_cache) as work:
        staged = Path(work) / Path(asset).name
        _download_asset(base_url, asset, staged, digest)
        staged.replace(archive)
    return archive


def _stage_runtime_pack(
    bundle_root: Path,
    cache: Path,
    runtime_base_url: str,
    checksums: dict[str, str],
    kind: str,
    digest: str,
    asset: str,
    windows: bool,
) -> None:
    destination = bundle_root / "runtime" / kind
    cached = _cached_runtime(cache, kind, digest, windows)
    if cached:
        print(f"Using cached {kind} runtime.", flush=True)
        shutil.copytree(cached, destination, symlinks=True)
        return
    if checksums.get(asset) != digest:
        raise ValueError(f"Missing or mismatched release SHA-256 for {asset}")
    archive = _cached_runtime_archive(cache, runtime_base_url, kind, asset, digest)
    with TemporaryDirectory() as work:
        extracted = Path(work)
        _extract_archive(archive, extracted, windows)
        source = extracted / "runtime" / kind
        binary = source / _runtime_binary(kind, windows).relative_to(Path("runtime", kind))
        if not binary.is_file():
            raise ValueError(f"Incomplete {kind} runtime pack")
        shutil.copytree(source, destination, symlinks=True)


def _archive_bundle(
    archive: Path,
    destination: Path,
    stem: str,
    windows: bool,
    installer: str,
    *,
    extract_name: str = "release",
) -> Path:
    extracted = destination / extract_name
    _extract_archive(archive, extracted, windows)
    executable = "devo.exe" if windows else "devo"
    binaries = list(extracted.rglob(executable))
    if not binaries:
        raise ValueError(f"{executable} not found in the release archive")
    root = binaries[0].parent
    script = root / installer
    if not script.is_file():
        raise ValueError(f"Expected a regular {installer}")
    return root


def _copy_installer(archive: Path, destination: Path, stem: str, windows: bool, installer: str) -> None:
    if windows:
        with zipfile.ZipFile(archive) as bundle:
            destination.write_bytes(bundle.read(installer))
        return
    with tarfile.open(archive, "r:gz") as bundle:
        member = bundle.getmember(f"{stem}/{installer}")
        if not member.isfile():
            raise ValueError(f"Expected a regular {installer}")
        content = bundle.extractfile(member)
        if content is None:
            raise ValueError(f"Expected a regular {installer}")
        destination.write_bytes(content.read())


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


def _split_release_bundle(
    base_url: str,
    version: str,
    target: str,
    checksums: dict[str, str],
    stage: Path,
    runtime_cache: Path,
    windows: bool,
    installer_name: str,
) -> Path | None:
    index_name = f"devo-tui-{version}-{target}.install.txt"
    index_digest = checksums.get(index_name)
    if index_digest is None:
        return None
    with urlopen(f"{base_url.rstrip('/')}/{index_name}", timeout=60) as response:
        index_data = response.read()
    if hashlib.sha256(index_data).hexdigest() != index_digest:
        raise ValueError(f"SHA-256 mismatch for {index_name}")
    lines = index_data.decode("utf-8").splitlines()
    if len(lines) != 4 or lines[0] != "devo-install-v1":
        raise ValueError("Invalid runtime installation index")
    extension = ".zip" if windows else ".tar.gz"
    packs = {}
    for line, kind in zip(lines[1:], ("app", "node", "python")):
        parts = line.split(" ")
        if len(parts) != 3 or parts[0] != kind or not re.fullmatch(r"[a-f0-9]{64}", parts[1]):
            raise ValueError(f"Invalid {kind} runtime index entry")
        if not re.fullmatch(r"[A-Za-z0-9_.-]+", parts[2]) or not parts[2].endswith(extension):
            raise ValueError(f"Invalid {kind} runtime asset name")
        expected = f"devo-tui-app-{version}-{target}{extension}" if kind == "app" else f"devo-runtime-{kind}-{target}-{parts[1]}{extension}"
        if parts[2] != expected or checksums.get(parts[2]) != parts[1]:
            raise ValueError(f"Missing or mismatched release SHA-256 for {parts[2]}")
        packs[kind] = (parts[1], parts[2])

    app_digest, app_asset = packs["app"]
    app_archive = stage / app_asset
    print(f"Downloading {app_asset}", flush=True)
    _download_asset(base_url, app_asset, app_archive, app_digest)
    stem = f"devo-tui-{version}-{target}"
    bundle_root = _archive_bundle(app_archive, stage, stem, windows, installer_name, extract_name=stem)
    app_archive.unlink()
    cache = runtime_cache.expanduser()
    cache.mkdir(parents=True, exist_ok=True)
    runtime_base_url = os.environ.get("DEVO_RUNTIME_BASE_URL", base_url).rstrip("/")
    for kind in ("node", "python"):
        digest, asset = packs[kind]
        _stage_runtime_pack(bundle_root, cache, runtime_base_url, checksums, kind, digest, asset, windows)
    return bundle_root
