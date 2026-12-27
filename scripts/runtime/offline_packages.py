"""Prepare target-specific package trees for offline devo installation kits."""

from __future__ import annotations

import hashlib
from importlib.metadata import distributions
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import sysconfig
import tarfile
import zipfile


def read_package_manifest(path: Path) -> dict[str, list[str]]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError("Package manifest must be a JSON object")
    if set(value) - {"schema", "python", "node", "presets", "resolved"}:
        raise ValueError("Package manifest contains unknown fields")
    if value.get("schema", 1) != 1:
        raise ValueError("Unsupported package manifest schema")
    return validate_packages(value)


def python_key(spec: str) -> str:
    return re.sub(r"[-_.]+", "-", spec.split("==")[0].split("[")[0].lower())


def validate_packages(value: dict) -> dict[str, list[str]]:
    result: dict[str, list[str]] = {}
    for kind in ("python", "node"):
        packages = value.get(kind, [])
        if not isinstance(packages, list) or any(not isinstance(item, str) or not item.strip() for item in packages):
            raise ValueError(f"Package manifest field {kind!r} must be an array of package specifications")
        result[kind] = [item.strip() for item in packages]
    # Keep offline inspection stdlib-only. pip checks the final PEP 440 pins.
    python_spec = re.compile(
        r"[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?:\[[a-z0-9_.-]+(?:,[a-z0-9_.-]+)*\])?"
        r"==v?(?:[0-9]+!)?[0-9]+(?:\.[0-9]+)*"
        r"(?:[.-]?(?:alpha|a|beta|b|preview|pre|c|rc)[.-]?[0-9]*)?"
        r"(?:-[0-9]+|[.-]?(?:post|rev|r)[.-]?[0-9]*)?(?:[.-]?dev[.-]?[0-9]*)?"
        r"(?:\+[a-z0-9]+(?:[.-][a-z0-9]+)*)?", re.IGNORECASE | re.ASCII,
    )
    for package in result["python"]:
        if not python_spec.fullmatch(package) or "x" in package.split("==")[1].lower():
            raise ValueError(f"Use a package name pinned to an exact Python version, such as humanize==4.12.3: {package}")
    node_spec = re.compile(r"^(?:@[A-Za-z0-9._~-]+/)?[A-Za-z0-9._~-]+@(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$")
    for package in result["node"]:
        if package.startswith("-") or not node_spec.fullmatch(package):
            raise ValueError(f"Use a package name pinned to an exact Node version, such as is-number@7.0.0: {package}")
    return result


def target_host_matches(target: str) -> bool:
    expected_os = "win32" if "windows-msvc" in target else "darwin" if "apple-darwin" in target else "linux"
    expected_arch = "arm64" if target.startswith("aarch64-") else "x64"
    return (sys.platform, _architecture(platform.machine())) == (expected_os, expected_arch)


def _architecture(machine: str) -> str:
    name = machine.lower()
    return {"arm64": "arm64", "aarch64": "arm64", "x86_64": "x64", "amd64": "x64"}.get(name, name)


def _node_versions(modules: Path):
    # Only walk actual module roots. Source trees also contain unrelated package.json files.
    for manifest in [*modules.glob("*/package.json"), *modules.glob("@*/*/package.json")]:
        if manifest.parent.name.startswith(".") or manifest.parent.is_symlink():
            continue
        package = json.loads(manifest.read_text(encoding="utf-8"))
        yield f"{package['name']}@{package['version']}"
        yield from _node_versions(manifest.parent / "node_modules")


def install_package_manifest(
    bundle: Path, packages: dict[str, list[str]], packages_only: bool = False,
    *, presets: list[str] | None = None, expected_target: str | None = None,
) -> dict[str, list[str]]:
    bundle = bundle.resolve()
    manifest_path = bundle / "runtime/manifest.json"
    runtime = json.loads(manifest_path.read_text(encoding="utf-8"))
    target = runtime["target"]
    if expected_target and target.replace("-unknown-linux-", "-linux-") != expected_target:
        raise ValueError(f"Release runtime target {target} does not match requested target {expected_target}")
    if any(packages.values()) and not target_host_matches(target):
        raise ValueError(f"Preparing packages for {target} requires a computer matching the target OS and CPU architecture")

    resolved = {"python": [], "node": []}
    environment = os.environ.copy()
    environment.pop("NODE_OPTIONS", None)
    environment.pop("NODE_PATH", None)
    environment.pop("PYTHONPATH", None)
    environment.pop("PYTHONHOME", None)
    python = Path(os.environ.get("DEVO_PYTHON") or bundle / ("runtime/python/python.exe" if os.name == "nt" else "runtime/python/bin/python3"))
    node = Path(os.environ.get("DEVO_NODE") or bundle / ("runtime/node/node.exe" if os.name == "nt" else "runtime/node/bin/node"))
    package_staging = bundle / "runtime/package-staging"
    site = package_staging / "python-site"
    prefix = package_staging / "node"
    site.mkdir(parents=True)
    prefix.mkdir(parents=True)
    base_site = bundle / "runtime/python-site"
    required = {python_key(d.metadata["Name"]): d.version for d in distributions(path=[str(base_site)])}
    for spec in packages["python"]:
        name = python_key(spec)
        if name in required and spec.split("==")[1] != required[name]:
            raise ValueError(f"{spec} conflicts with devo's required {name}=={required[name]}. Use the matching pin.")

    arch = _architecture(target.split("-")[0])
    python_version = runtime["python"]
    if packages["python"]:
        probe = subprocess.run(
            [str(python), "-I", "-S", "-B", "-c",
             "import json, platform, sys, sysconfig; "
             "print(json.dumps([platform.python_version(), platform.machine(), sys.implementation.name, "
             "sysconfig.get_config_var('Py_GIL_DISABLED')]))"],
            check=True, capture_output=True, text=True, env=environment,
        )
        python_version, machine, implementation, free_threaded = json.loads(probe.stdout)
        if (not python_version.startswith("3.13.") or implementation != "cpython"
                or free_threaded or _architecture(machine) != arch):
            raise ValueError(
                f"DEVO_PYTHON requires standard CPython 3.13 for {arch}. "
                f"Selected runtime: {implementation} {python_version} {machine}, free-threaded={bool(free_threaded)}."
            )

    node_runtime = {"version": runtime["node"], "abi": "none"}
    if packages["node"]:
        node_probe = subprocess.run(
            [str(node), "-p", "JSON.stringify({version: process.versions.node, abi: process.versions.modules, arch: process.arch})"],
            check=True,
            capture_output=True,
            text=True,
            env=environment,
        ).stdout
        node_runtime = json.loads(node_probe)
        node_version = node_runtime["version"]
        if (tuple(map(int, node_version.split(".")[:2])) < (22, 8)
                or node_runtime["arch"] != arch or not str(node_runtime["abi"]).isdigit()):
            raise ValueError(
                f"DEVO_NODE requires Node.js 22.8 or newer for {arch} with a module ABI. "
                f"Selected runtime: {node_version} {node_runtime['arch']} (ABI {node_runtime['abi']})."
            )
    node_version = node_runtime["version"]

    if packages["python"]:
        probe = subprocess.run([str(python), "-m", "pip", "--version"], env=environment, capture_output=True)
        interpreter = str(python)
        if probe.returncode != 0:
            if sys.version_info[:2] != (3, 13) or sys.implementation.name != "cpython" or sysconfig.get_config_var("Py_GIL_DISABLED"):
                raise ValueError("The selected Python has no pip; package preparation requires a Python 3.13 installation with pip")
            interpreter = sys.executable
        constraints = package_staging / "devo-constraints.txt"
        constraints.write_text("".join(f"{key}=={version}\n" for key, version in sorted(required.items())), encoding="utf-8")
        try:
            subprocess.run(
                [interpreter, "-m", "pip", "install", "--disable-pip-version-check", "--no-compile",
                 "--constraint", str(constraints), "--target", str(site), *packages["python"]],
                check=True, env=environment,
            )
        except subprocess.CalledProcessError as error:
            raise ValueError(
                f"pip failed for CPython {python_version} on {target}. Check the errors above for unavailable "
                "wheels, missing build tools or conflicts with devo's required versions. Adjust --packages or presets."
            ) from error
        installed = {}
        for dist in distributions(path=[str(site)]):
            name = dist.metadata["Name"]
            key = python_key(name)
            installed[name] = dist.version
            if key in required:
                if dist.version != required[key]:
                    raise ValueError(f"{name}=={dist.version} conflicts with devo's required {key}=={required[key]}")
                continue
            # Different distributions can expose the same import (for example, jwt and PyJWT).
            for file in dist.files or ():
                if not file.is_absolute() and ".." not in file.parts and (base_site / file).is_file():
                    raise ValueError(f"{name} would overwrite devo's bundled Python file {file}. Remove the conflicting package.")
        resolved["python"] = sorted(f"{name}=={version}" for name, version in installed.items())
        missing = {python_key(pin) for pin in packages["python"]} - {python_key(name) for name in installed}
        if missing:
            raise ValueError(f"pip did not install requested packages: {', '.join(sorted(missing))}")
        if any((site / name).exists() for name in ("rlm", "rlm.py", "sitecustomize.py")):
            raise ValueError("Python packages cannot replace devo's rlm or sitecustomize modules")

    if packages["node"]:
        npm_cli = bundle / "runtime/npm/bin/npm-cli.js"
        if not npm_cli.is_file():
            raise ValueError("This release does not include the npm tooling required for Node packages")
        config = bundle / "runtime/devo-npmrc"
        cache = bundle / "runtime/devo-npm-cache"
        config.write_text("", encoding="utf-8")
        environment["npm_config_userconfig"] = str(config)
        environment["npm_config_cache"] = str(cache)
        environment["PATH"] = str(node.parent) + os.pathsep + environment.get("PATH", "")
        try:
            subprocess.run(
                [str(node), str(npm_cli), "install", "--global", "--prefix", str(prefix),
                 "--no-audit", "--no-fund", "--save-exact", "--engine-strict", *packages["node"]],
                check=True, env=environment,
            )
        except subprocess.CalledProcessError as error:
            raise ValueError(
                f"npm failed for Node.js {node_version} (ABI {node_runtime['abi']}) on {target}. "
                "Check the errors above for platform, engine or dependency conflicts and adjust --packages or presets."
            ) from error
        config.unlink(missing_ok=True)
        shutil.rmtree(cache, ignore_errors=True)
        modules = prefix / ("node_modules" if os.name == "nt" else "lib/node_modules")
        resolved["node"] = sorted(set(_node_versions(modules)))
        for spec in packages["node"]:
            name, version = spec.rsplit("@", 1)
            manifest = modules / name / "package.json"
            if not manifest.is_file() or json.loads(manifest.read_text(encoding="utf-8"))["version"] != version:
                raise ValueError(f"npm did not install {spec} for {target}")
        if any((prefix / name).is_symlink() or (prefix / name).exists() for name in ("bin/node", "node.exe", "node.cmd")):
            raise ValueError("Node packages cannot replace devo's Node.js executable")

    if not packages_only:
        # Merge only after both resolvers succeed. pip --upgrade in the app site would replace whole directories.
        shutil.copytree(site, base_site, dirs_exist_ok=True, symlinks=True)
        shutil.copytree(prefix, bundle / "runtime/node", dirs_exist_ok=True, symlinks=True)
        shutil.rmtree(package_staging)
    metadata = {"schema": 1, **packages, "presets": presets or [], "resolved": resolved}
    (bundle / "runtime/packages.json").write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
    package_runtime = {
        "schema": 1,
        "node": node_version if packages["node"] else None,
        "nodeAbi": node_runtime["abi"] if packages["node"] else None,
        "python": python_version if packages["python"] else None,
    }
    (bundle / "runtime/packages-runtime.json").write_text(json.dumps(package_runtime, indent=2) + "\n", encoding="utf-8")
    return resolved


def _node_global_tree(bundle: Path, destination: Path, windows: bool, prefix: Path | None = None) -> None:
    prefix = prefix or bundle / "runtime/node"
    destination.mkdir(parents=True)
    if windows:
        modules = prefix / "node_modules"
        if modules.is_dir():
            shutil.copytree(modules, destination / "node_modules", symlinks=True)
        for item in prefix.iterdir():
            if item.is_file() and item.suffix.lower() in (".cmd", ".ps1") and item.name.lower() != "node.cmd":
                shutil.copy2(item, destination / item.name)
    else:
        modules = prefix / "lib/node_modules"
        if modules.is_dir():
            shutil.copytree(modules, destination / "lib/node_modules", symlinks=True)
        bins = prefix / "bin"
        if bins.is_dir():
            target_bins = destination / "bin"
            target_bins.mkdir()
            for item in bins.iterdir():
                if item.name != "node":
                    shutil.copy2(item, target_bins / item.name, follow_symlinks=False)


def _archive_tree(source: Path, archive: Path, windows: bool, root_name: str) -> None:
    if windows:
        with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as output:
            output.writestr(root_name.rstrip("/") + "/", b"")
            for item in sorted(source.rglob("*")):
                relative = Path(root_name) / item.relative_to(source)
                info = zipfile.ZipInfo(str(relative).replace("\\", "/"))
                info.external_attr = (item.stat().st_mode & 0xFFFF) << 16
                if item.is_dir():
                    output.writestr(info.filename.rstrip("/") + "/", b"")
                elif item.is_file():
                    output.writestr(info, item.read_bytes())
    else:
        with tarfile.open(archive, "w:gz") as output:
            output.add(source, arcname=root_name, recursive=True)


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def write_package_kit(bundle: Path, output: Path, packages: dict[str, list[str]]) -> None:
    manifest = json.loads((bundle / "runtime/manifest.json").read_text(encoding="utf-8"))
    package_runtime = json.loads((bundle / "runtime/packages-runtime.json").read_text(encoding="utf-8"))
    windows = manifest["target"].endswith("-windows-msvc")
    extension = ".zip" if windows else ".tar.gz"
    site_archive = output / f"python-site{extension}"
    node_archive = output / f"node-global{extension}"
    package_staging = bundle / "runtime/package-staging"
    python_site = package_staging / "python-site" if package_staging.is_dir() else bundle / "runtime/python-site"
    node_prefix = package_staging / "node" if package_staging.is_dir() else bundle / "runtime/node"
    _archive_tree(python_site, site_archive, windows, "python-site")
    node_tree = output / "node-global"
    _node_global_tree(bundle, node_tree, windows, node_prefix)
    _archive_tree(node_tree, node_archive, windows, "node-global")
    shutil.rmtree(node_tree)

    info = output / "devo-packages-v1.txt"
    info.write_text(
        "\n".join(
            [
                "devo-packages-v1",
                f"version v{str(manifest['version']).removeprefix('v')}",
                f"target {manifest['target']}",
                f"node {package_runtime['node'] or manifest['node']}",
                f"node-abi {package_runtime['nodeAbi'] or 'none'}",
                f"python {package_runtime['python'] or manifest['python']}",
                f"node-packages {int(bool(packages['node']))}",
                f"python-packages {int(bool(packages['python']))}",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    shutil.copy2(bundle / "runtime/packages.json", output / "packages.json")
    merge_script = output / "merge-packages.mjs"
    shutil.copy2(bundle / "runtime/merge-packages.mjs", merge_script)
    checksums = [f"{file_sha256(path)}  {path.name}" for path in (info, site_archive, node_archive, output / "packages.json", merge_script)]
    (output / "SHA256SUMS.txt").write_text("\n".join(checksums) + "\n", encoding="utf-8")
