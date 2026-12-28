import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { WINDOWS_SANDBOX_HELPERS } from "./backend";

const repo = resolve(import.meta.dir, "../..");

test.skipIf(process.platform !== "win32")("Windows installation repairs an incomplete tree and rolls back a locked sidecar", () => {
  const root = mkdtempSync(join(tmpdir(), "devo installer test "));
  try {
    const source = join(root, "source");
    const destination = join(root, "installed");
    const files = ["devo.exe", "rg.exe", ...WINDOWS_SANDBOX_HELPERS, "runtime/node/node.exe", "runtime/python/python.exe", "runtime/python-site/dill/__init__.py", "runtime/python-site/rlm/repl.py", "tui/src/index.js"];
    for (const file of files) {
      mkdirSync(dirname(join(source, file)), { recursive: true });
      writeFileSync(join(source, file), file === "runtime/merge-packages.mjs" ? readFileSync(join(repo, "scripts/runtime/merge-packages.mjs")) : "new");
    }
    writeFileSync(join(source, "runtime/manifest.json"), '{"schema":1}');
    mkdirSync(destination);
    writeFileSync(join(destination, "devo.exe"), "old backend only");
    const quote = (path: string) => `'${path.replace(/'/g, "''")}'`;
    const script = readFileSync(join(repo, "install.ps1"), "utf8").replace(/\nMain\s*$/, "\n") + String.raw`
      $ExternalRuntimes = @{}
      $AssumeYes = $true
      Install-DevoBundle -Source ${quote(source)} -InstallDir ${quote(destination)}
      $complete = Test-DevoBundle -Directory ${quote(destination)}
      function Get-InstalledDevoVersion { param([string]$DevoPath) return 'v0.2.0' }
      $digest = 'a' * 64
      $missingReceiptRepaired = -not (Test-DevoVersionInstalled -InstallDir ${quote(destination)} -ExpectedVersion 'v0.2.0' -ExpectedAppDigest $digest 6>$null)
      Set-Content -LiteralPath ${quote(join(destination, "runtime/app.sha256"))} -Value $digest
      $sameVersionSkipped = Test-DevoVersionInstalled -InstallDir ${quote(destination)} -ExpectedVersion 'v0.2.0' -ExpectedAppDigest $digest 6>$null
      $rebuiltVersionRepaired = -not (Test-DevoVersionInstalled -InstallDir ${quote(destination)} -ExpectedVersion 'v0.2.0' -ExpectedAppDigest ('b' * 64) 6>$null)
      Remove-Item -LiteralPath ${quote(join(destination, WINDOWS_SANDBOX_HELPERS[0]))}
      $missingHelperRejected = -not (Test-DevoBundle -Directory ${quote(destination)}) -and -not (Test-DevoVersionInstalled -InstallDir ${quote(destination)} -ExpectedVersion 'v0.2.0' -ExpectedAppDigest $digest 6>$null)
      Install-DevoBundle -Source ${quote(source)} -InstallDir ${quote(destination)}
      $helpersRepaired = (Test-DevoBundle -Directory ${quote(destination)}) -and (Get-Content -LiteralPath ${quote(join(destination, WINDOWS_SANDBOX_HELPERS[0]))} -Raw) -eq 'new'
      $assets = ${quote(join(root, "assets"))}
      New-Item -ItemType Directory -Path $assets | Out-Null
      $archive = Join-Path $assets "devo-tui-v0.2.0-$(Get-Target).zip"
      Compress-Archive -Path ${quote(join(source, "*"))} -DestinationPath $archive
      Set-Content -LiteralPath (Join-Path $assets 'SHA256SUMS.txt') -Value "$((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLower())  $([IO.Path]::GetFileName($archive))"
      Install-DevoOffline -AssetDir $assets -InstallDir ${quote(join(root, "offline installed"))} -TempRoot ${quote(join(root, "extracted"))} 6>$null
      $offlineComplete = Test-DevoBundle -Directory ${quote(join(root, "offline installed"))}
      $runtimeManifest = @{ schema = 1; version = '0.2.0'; target = (Get-Target) }
      Set-Content -LiteralPath ${quote(join(destination, "runtime/manifest.json"))} -Value ($runtimeManifest | ConvertTo-Json -Compress)
      $kit = ${quote(join(root, "package kit"))}
      $pythonTree = Join-Path $kit 'source/python-site'
      $nodeTree = Join-Path $kit 'source/node-global'
      New-Item -ItemType Directory -Force -Path (Join-Path $pythonTree 'rlm'), (Join-Path $pythonTree 'dill'), $nodeTree | Out-Null
      Set-Content -LiteralPath (Join-Path $pythonTree 'rlm/repl.py') -Value '# bundled'
      Set-Content -LiteralPath (Join-Path $pythonTree 'dill/__init__.py') -Value '# bundled'
      Set-Content -LiteralPath (Join-Path $pythonTree 'sitecustomize.py') -Value '# bundled'
      Compress-Archive -Path $pythonTree -DestinationPath (Join-Path $kit 'python-site.zip')
      $node = ${quote(join(destination, "runtime/node/node.exe"))}
      Copy-Item -LiteralPath (Get-Command node.exe).Source -Destination $node -Force
      Copy-Item -LiteralPath ${quote(join(repo, "scripts/runtime/merge-packages.mjs"))} -Destination $kit
      $nodeVersion = & $node -p "process.versions.node"
      $nodeAbi = & $node -p "process.versions.modules"
      $module = Join-Path $nodeTree 'node_modules/example'
      New-Item -ItemType Directory -Force -Path $module | Out-Null
      Set-Content -LiteralPath (Join-Path $module 'package.json') -Value '{"name":"example","version":"1.0.0"}'
      Compress-Archive -Path $nodeTree -DestinationPath (Join-Path $kit 'node-global.zip')
      Set-Content -LiteralPath (Join-Path $kit 'packages.json') -Value '{"schema":1,"python":[],"node":["example@1.0.0"],"presets":["sample"],"resolved":{"python":[],"node":["example@1.0.0"]}}'
      Set-Content -LiteralPath (Join-Path $kit 'devo-packages-v1.txt') -Value @('devo-packages-v1', 'version v0.2.0', "target $(Get-Target)", "node $nodeVersion", "node-abi $nodeAbi", 'python 3.13.16', 'node-packages 1', 'python-packages 0')
      $kitNames = @('devo-packages-v1.txt', 'packages.json', 'merge-packages.mjs', 'python-site.zip', 'node-global.zip')
      [IO.File]::WriteAllLines((Join-Path $kit 'SHA256SUMS.txt'), @($kitNames | ForEach-Object { "$(Get-Sha256Hex (Join-Path $kit $_))  $_" }), (New-Object Text.UTF8Encoding $false))
      Apply-OfflinePackages -PackageDir $kit -InstallDir ${quote(destination)} -TempRoot ${quote(join(root, "package temp"))}
      $packageKitApplied = (Test-Path -LiteralPath ${quote(join(destination, "runtime/python-site/rlm/repl.py"))}) -and (Test-Path -LiteralPath ${quote(join(destination, "runtime/node/node.exe"))})
      $installedPackages = Get-Content -LiteralPath ${quote(join(destination, "runtime/packages.json"))} -Raw | ConvertFrom-Json
      $packageKitApplied = $packageKitApplied -and ($installedPackages.presets[0] -eq 'sample') -and ($installedPackages.resolved.node[0] -eq 'example@1.0.0')
      $rejected = $false
      try { Install-DevoBundle -Source ${quote(root)} -InstallDir ${quote(destination)} } catch { $rejected = $true }
      Set-Content -LiteralPath ${quote(join(destination, "runtime/manifest.json"))} -Value 'old runtime'
      $lock = [IO.File]::Open(${quote(join(destination, "rg.exe"))}, 'Open', 'ReadWrite', 'None')
      $failed = $false
      try { Install-DevoBundle -Source ${quote(source)} -InstallDir ${quote(destination)} } catch { $failed = $true } finally { $lock.Dispose() }
      $restored = (Get-Content -LiteralPath ${quote(join(destination, "runtime/manifest.json"))} -Raw).Trim() -eq 'old runtime'
      $singleTrailingSlash = Normalize-PathEntry 'C:\Users\test\Programs\devo\'
      $doubleTrailingSlash = Normalize-PathEntry 'C:\Users\test\Programs\devo\\'
      $pathEntriesRecognizeBothForms = (Test-PathEntryPresent -PathValue 'C:\Users\test\Programs\devo\' -Entry 'C:\Users\test\Programs\devo') -and (Test-PathEntryPresent -PathValue 'C:\Users\test\Programs\devo\\' -Entry 'C:\Users\test\Programs\devo')
      function Get-InstallerAssetDir { return $assets }
      function Add-InstallDirToPath { throw 'PATH must not be modified' }
      $Offline = $true
      $env:DEVO_INSTALL_DIR = ${quote(join(root, "path opt out installed"))}
      $env:DEVO_NO_MODIFY_PATH = '1'
      Main 6>$null
      $pathOptOutInstalled = Test-DevoBundle -Directory $env:DEVO_INSTALL_DIR
      @{pathOptOutInstalled=$pathOptOutInstalled; complete=$complete; sameVersionSkipped=$sameVersionSkipped; missingReceiptRepaired=$missingReceiptRepaired; rebuiltVersionRepaired=$rebuiltVersionRepaired; helpersRepaired=$helpersRepaired; missingHelperRejected=$missingHelperRejected; offlineComplete=$offlineComplete; packageKitApplied=$packageKitApplied; rejected=$rejected; rolledBack=($failed -and $restored); singleTrailingSlash=$singleTrailingSlash; doubleTrailingSlash=$doubleTrailingSlash; pathEntriesRecognizeBothForms=$pathEntriesRecognizeBothForms} | ConvertTo-Json -Compress
    `;
    const path = join(root, "test.ps1");
    writeFileSync(path, script);
    const result = Bun.spawnSync([join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path], {
      stdout: "pipe", stderr: "pipe",
      env: { ...process.env, DEVO_NODE: undefined, DEVO_PYTHON: undefined, PSModulePath: join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/Modules") },
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    const outputLines = result.stdout.toString().trim().split(/\r?\n/);
    expect({ exit: result.exitCode, stderr: result.stderr.toString(), checks: JSON.parse(outputLines.at(-1)!) }).toEqual({ exit: 0, stderr: "", checks: { pathOptOutInstalled: true, complete: true, sameVersionSkipped: true, missingReceiptRepaired: true, rebuiltVersionRepaired: true, helpersRepaired: true, missingHelperRejected: true, offlineComplete: true, packageKitApplied: true, rejected: true, rolledBack: true, singleTrailingSlash: String.raw`C:\Users\test\Programs\devo`, doubleTrailingSlash: String.raw`C:\Users\test\Programs\devo`, pathEntriesRecognizeBothForms: true } });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test.skipIf(process.platform === "win32")("Unix offline installation copies private runtimes and repairs the same version", () => {
  const root = mkdtempSync(join(tmpdir(), "devo installer test "));
  try {
    const node = Bun.which("node");
    if (!node) return;
    const source = join(root, "source");
    const destination = join(root, "installed");
    const files = ["devo", "rg", "runtime/node/bin/node", "runtime/python/bin/python3", "runtime/python-site/dill/__init__.py", "runtime/python-site/rlm/repl.py", "runtime/manifest.json", "runtime/merge-packages.mjs", "tui/src/index.js"];
    for (const file of files) {
      mkdirSync(dirname(join(source, file)), { recursive: true });
      if (file === "runtime/node/bin/node") symlinkSync(node, join(source, file));
      else writeFileSync(join(source, file), file === "devo" ? "#!/bin/sh\necho devo 0.2.0\n" : file === "runtime/merge-packages.mjs" ? readFileSync(join(repo, "scripts/runtime/merge-packages.mjs")) : "new", { mode: 0o755 });
    }
    writeFileSync(join(source, "install.sh"), readFileSync(join(repo, "install.sh")));
    mkdirSync(destination);
    writeFileSync(join(destination, "devo"), "old backend only");
    const profile = join(root, ".zshrc");
    const githubPath = join(root, "github-path");
    writeFileSync(profile, "profile sentinel\n");
    writeFileSync(githubPath, "CI sentinel\n");
    const env = { ...process.env, DEVO_NODE: undefined, DEVO_PYTHON: undefined, HOME: root, ZDOTDIR: root, SHELL: "/bin/zsh", GITHUB_ACTIONS: "true", GITHUB_PATH: githubPath, DEVO_NO_MODIFY_PATH: "1" };
    const install = () => Bun.spawnSync(["sh", join(source, "install.sh"), "--offline", "--yes", "--install-dir", destination], { stdout: "pipe", stderr: "pipe", env });
    const result = install();
    expect({ exit: result.exitCode, stderr: result.stderr.toString(), complete: files.every((file) => existsSync(join(destination, file))) }).toEqual({ exit: 0, stderr: "", complete: true });
    expect([readFileSync(profile, "utf8"), readFileSync(githubPath, "utf8")]).toEqual(["profile sentinel\n", "CI sentinel\n"]);
    expect(existsSync(join(destination, ".devo-path"))).toBe(false);
    writeFileSync(join(source, "runtime/manifest.json"), '{"externalRuntimePaths":true}');
    for (const variable of ["DEVO_NODE", "DEVO_PYTHON"]) {
      const invalid = Bun.spawnSync(["sh", join(source, "install.sh"), "--offline", "--yes", "--install-dir", destination], { stdout: "pipe", stderr: "pipe", env: { ...env, [variable]: "/usr/bin/true" } });
      expect(invalid.exitCode).not.toBe(0);
      expect(invalid.stderr.toString()).toContain(variable);
      expect(readFileSync(join(destination, "runtime/manifest.json"), "utf8")).toBe("new");
    }
    const second = Bun.spawnSync(["sh", join(source, "install.sh"), "--offline", "--yes", "--no-modify-path", "--install-dir", destination], { stdout: "pipe", stderr: "pipe" });
    expect({ exit: second.exitCode, stderr: second.stderr.toString(), contents: readFileSync(join(destination, "tui/src/index.js"), "utf8") }).toEqual({ exit: 0, stderr: "", contents: "new" });
    const assets = join(root, "assets");
    mkdirSync(assets);
    writeFileSync(join(assets, "install.sh"), readFileSync(join(repo, "install.sh")));
    const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
    const platform = process.platform === "darwin" ? "apple-darwin" : "linux-musl";
    const archive = join(assets, `devo-tui-v0.2.0-${arch}-${platform}.tar.gz`);
    const packed = Bun.spawnSync(["tar", "-czf", archive, "-C", source, "."], { stdout: "pipe", stderr: "pipe" });
    expect({ exit: packed.exitCode, stderr: packed.stderr.toString() }).toEqual({ exit: 0, stderr: "" });
    const offlineDestination = join(root, "archive installed");
    const offline = Bun.spawnSync(["sh", join(assets, "install.sh"), "--offline", "--no-modify-path", "--install-dir", offlineDestination], { stdout: "pipe", stderr: "pipe" });
    expect({ exit: offline.exitCode, stderr: offline.stderr.toString(), complete: files.every((file) => existsSync(join(offlineDestination, file))) }).toEqual({ exit: 0, stderr: "", complete: true });
    if (process.platform === "linux") {
      renameSync(archive, archive.replace("-linux-musl", "-unknown-linux-musl"));
      const olderDestination = join(root, "older archive installed");
      const older = Bun.spawnSync(["sh", join(assets, "install.sh"), "--offline", "--no-modify-path", "--install-dir", olderDestination], { stdout: "pipe", stderr: "pipe" });
      expect({ exit: older.exitCode, stderr: older.stderr.toString(), complete: files.every(file => existsSync(join(olderDestination, file))) }).toEqual({ exit: 0, stderr: "", complete: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(process.platform === "win32")("offline package kit updates fixed agent runtime paths atomically", () => {
  const root = mkdtempSync(join(tmpdir(), "devo offline package test "));
  try {
    const target = `${process.arch === "arm64" ? "aarch64" : "x86_64"}${process.platform === "darwin" ? "-apple-darwin" : "-linux-musl"}`;
    const installDir = join(root, "installed");
    const kit = join(root, "package kit");
    const archiveRoot = join(root, "archive root");
    mkdirSync(join(installDir, "runtime/node/bin"), { recursive: true });
    mkdirSync(join(installDir, "runtime/python/bin"), { recursive: true });
    mkdirSync(join(installDir, "runtime/python-site"), { recursive: true });
    mkdirSync(join(installDir, "tui/src"), { recursive: true });
    writeFileSync(join(installDir, "devo"), "#!/bin/sh\necho devo 0.2.0\n", { mode: 0o755 });
    writeFileSync(join(installDir, "runtime/manifest.json"), JSON.stringify({ version: "0.2.0", target }, null, 2));
    const node = Bun.which("node");
    if (!node) return;
    const nodeVersion = Bun.spawnSync([node, "-p", "process.versions.node"], { stdout: "pipe" }).stdout.toString().trim();
    const nodeAbi = Bun.spawnSync([node, "-p", "process.versions.modules"], { stdout: "pipe" }).stdout.toString().trim();
    const fakeNode = join(installDir, "runtime/node/bin/node");
    symlinkSync(node, fakeNode);
    const fakePython = join(installDir, "runtime/python/bin/python3");
    writeFileSync(fakePython, "#!/bin/sh\necho 3.13\n", { mode: 0o755 });
    mkdirSync(join(installDir, "runtime/node/lib/node_modules/old-agent-package"), { recursive: true });
    mkdirSync(join(installDir, "runtime/node/lib/node_modules/old-agent-package/bin"), { recursive: true });
    mkdirSync(join(installDir, "runtime/python-site/old_agent_package"), { recursive: true });
    mkdirSync(join(installDir, "runtime/python-site/dill"), { recursive: true });
    mkdirSync(join(installDir, "runtime/node/lib/node_modules/agent-extra/bin"), { recursive: true });
    mkdirSync(join(installDir, "runtime/python-site/agent_extra-0.9.0.dist-info"), { recursive: true });
    mkdirSync(join(installDir, "runtime/python-site/agent_extra"), { recursive: true });
    writeFileSync(join(installDir, "runtime/node/lib/node_modules/old-agent-package/package.json"), JSON.stringify({ name: "old-agent-package", version: "1.0.0", bin: { "old-agent": "bin/cli.js" } }));
    writeFileSync(join(installDir, "runtime/node/lib/node_modules/old-agent-package/bin/cli.js"), "console.log('old-agent')\n");
    symlinkSync("../lib/node_modules/old-agent-package/bin/cli.js", join(installDir, "runtime/node/bin/old-agent"));
    writeFileSync(join(installDir, "runtime/node/lib/node_modules/agent-extra/package.json"), JSON.stringify({ name: "agent-extra", version: "0.9.0", bin: { "old-extra": "bin/cli.js" } }));
    writeFileSync(join(installDir, "runtime/node/lib/node_modules/agent-extra/bin/cli.js"), "#!/usr/bin/env node\n");
    symlinkSync("../lib/node_modules/agent-extra/bin/cli.js", join(installDir, "runtime/node/bin/old-extra"));
    writeFileSync(join(installDir, "runtime/python-site/old_agent_package/__init__.py"), "VALUE = 'old python package'\n");
    writeFileSync(join(installDir, "runtime/python-site/dill/__init__.py"), "VERSION = 'user dill'\n");
    writeFileSync(join(installDir, "runtime/python-site/agent_extra/__init__.py"), "VALUE = 'old package'\n");
    writeFileSync(join(installDir, "runtime/python-site/agent_extra/obsolete.py"), "OLD = True\n");
    writeFileSync(join(installDir, "runtime/python-site/agent_extra-0.9.0.dist-info/METADATA"), "Name: agent-extra\nVersion: 0.9.0\n");
    writeFileSync(join(installDir, "runtime/python-site/agent_extra-0.9.0.dist-info/RECORD"), "agent_extra/__init__.py,,\nagent_extra/obsolete.py,,\nagent_extra-0.9.0.dist-info/METADATA,,\nagent_extra-0.9.0.dist-info/RECORD,,\n");
    writeFileSync(join(installDir, "runtime/packages.json"), JSON.stringify({ schema: 1, python: ["old-agent-package==1.0.0", "dill==0.4.1"], node: ["old-agent-package@1.0.0"] }));
    writeFileSync(join(installDir, "runtime/packages-runtime.json"), JSON.stringify({ schema: 1, node: nodeVersion, nodeAbi, python: "3.13.15" }));

    mkdirSync(join(archiveRoot, "python-site/agent_extra"), { recursive: true });
    mkdirSync(join(archiveRoot, "python-site/agent_extra-1.0.0.dist-info"), { recursive: true });
    writeFileSync(join(archiveRoot, "python-site/agent_extra/__init__.py"), "VALUE = 'python package'\n");
    writeFileSync(join(archiveRoot, "python-site/agent_extra/new.py"), "NEW = True\n");
    writeFileSync(join(archiveRoot, "python-site/agent_extra-1.0.0.dist-info/METADATA"), "Name: agent-extra\nVersion: 1.0.0\n");
    writeFileSync(join(archiveRoot, "python-site/agent_extra-1.0.0.dist-info/RECORD"), "agent_extra/__init__.py,,\nagent_extra/new.py,,\nagent_extra-1.0.0.dist-info/METADATA,,\nagent_extra-1.0.0.dist-info/RECORD,,\n");
    mkdirSync(join(archiveRoot, "node-global/lib/node_modules/agent-extra"), { recursive: true });
    mkdirSync(join(archiveRoot, "node-global/bin"), { recursive: true });
    mkdirSync(join(archiveRoot, "node-global/lib/node_modules/agent-extra/bin"), { recursive: true });
    writeFileSync(join(archiveRoot, "node-global/lib/node_modules/agent-extra/package.json"), JSON.stringify({ name: "agent-extra", version: "1.0.0", bin: { "new-extra": "bin/cli.js" } }));
    writeFileSync(join(archiveRoot, "node-global/lib/node_modules/agent-extra/bin/cli.js"), "console.log('new-extra')\n");
    symlinkSync("../lib/node_modules/agent-extra/bin/cli.js", join(archiveRoot, "node-global/bin/new-extra"));
    mkdirSync(kit);
    for (const tree of ["python-site", "node-global"]) {
      const packed = Bun.spawnSync(["tar", "-czf", join(kit, `${tree}.tar.gz`), "-C", archiveRoot, tree], { stdout: "pipe", stderr: "pipe" });
      expect({ exit: packed.exitCode, stderr: packed.stderr.toString() }).toEqual({ exit: 0, stderr: "" });
    }
    writeFileSync(join(kit, "devo-packages-v1.txt"), ["devo-packages-v1", "version v0.2.0", `target ${target}`, `node ${nodeVersion}`, `node-abi ${nodeAbi}`, "python 3.13.16", "node-packages 1", "python-packages 1", ""].join("\n"));
    writeFileSync(join(kit, "packages.json"), JSON.stringify({ schema: 1, python: ["agent-extra==1.0.0"], node: ["agent-extra@1.0.0"] }));
    writeFileSync(join(kit, "merge-packages.mjs"), readFileSync(join(repo, "scripts/runtime/merge-packages.mjs")));
    const names = ["devo-packages-v1.txt", "packages.json", "merge-packages.mjs", "python-site.tar.gz", "node-global.tar.gz"];
    const writeKitSums = () => writeFileSync(join(kit, "SHA256SUMS.txt"), names.map(name => `${createHash("sha256").update(readFileSync(join(kit, name))).digest("hex")}  ${name}`).join("\n") + "\n");
    writeKitSums();
    const installScript = join(root, "install.sh");
    writeFileSync(installScript, readFileSync(join(repo, "install.sh")));
    const applyKit = () => Bun.spawnSync(["sh", installScript, "--offline-packages", kit, "--yes", "--install-dir", installDir], { stdout: "pipe", stderr: "pipe", env: { ...process.env, DEVO_NODE: undefined, DEVO_PYTHON: undefined, DEVO_NO_MODIFY_PATH: "1" } });
    const result = applyKit();
    const newBin = join(installDir, "runtime/node/bin/new-extra");
    const oldBin = join(installDir, "runtime/node/bin/old-agent");
    const newBinRun = Bun.spawnSync([fakeNode, newBin], { stdout: "pipe", stderr: "pipe" });
    const oldBinRun = Bun.spawnSync([fakeNode, oldBin], { stdout: "pipe", stderr: "pipe" });
    expect({ exit: result.exitCode, stderr: result.stderr.toString(), python: readFileSync(join(installDir, "runtime/python-site/agent_extra/__init__.py"), "utf8"), newPython: readFileSync(join(installDir, "runtime/python-site/agent_extra/new.py"), "utf8"), stalePython: existsSync(join(installDir, "runtime/python-site/agent_extra/obsolete.py")), distInfo: readdirSync(join(installDir, "runtime/python-site")).filter(name => name.startsWith("agent_extra-") && name.endsWith(".dist-info")), oldPython: readFileSync(join(installDir, "runtime/python-site/old_agent_package/__init__.py"), "utf8"), dill: readFileSync(join(installDir, "runtime/python-site/dill/__init__.py"), "utf8"), nodePackage: JSON.parse(readFileSync(join(installDir, "runtime/node/lib/node_modules/agent-extra/package.json"), "utf8")).version, staleNodeBin: existsSync(join(installDir, "runtime/node/bin/old-extra")), newNodeBin: readlinkSync(newBin), oldNodeBin: readlinkSync(oldBin), newBinOutput: newBinRun.stdout.toString().trim(), oldBinOutput: oldBinRun.stdout.toString().trim(), oldNodePackage: existsSync(join(installDir, "runtime/node/lib/node_modules/old-agent-package/package.json")), nodeBinary: existsSync(fakeNode), manifest: JSON.parse(readFileSync(join(installDir, "runtime/packages.json"), "utf8")) }).toEqual({ exit: 0, stderr: "", python: "VALUE = 'python package'\n", newPython: "NEW = True\n", stalePython: false, distInfo: ["agent_extra-1.0.0.dist-info"], oldPython: "VALUE = 'old python package'\n", dill: "VERSION = 'user dill'\n", nodePackage: "1.0.0", staleNodeBin: false, newNodeBin: "../lib/node_modules/agent-extra/bin/cli.js", oldNodeBin: "../lib/node_modules/old-agent-package/bin/cli.js", newBinOutput: "new-extra", oldBinOutput: "old-agent", oldNodePackage: true, nodeBinary: true, manifest: { schema: 1, python: ["old-agent-package==1.0.0", "dill==0.4.1", "agent-extra==1.0.0"], node: ["old-agent-package@1.0.0", "agent-extra@1.0.0"] } });
    const repeat = applyKit();
    expect({ exit: repeat.exitCode, newBinExists: existsSync(newBin), oldBinExists: existsSync(oldBin), newBinTargetExists: existsSync(join(installDir, "runtime/node/bin", readlinkSync(newBin))) }).toEqual({ exit: 0, newBinExists: true, oldBinExists: true, newBinTargetExists: true });
    const receiptPath = join(installDir, "runtime/packages-runtime.json");
    const receipt = readFileSync(receiptPath, "utf8");
    writeFileSync(receiptPath, JSON.stringify({ schema: 1, node: nodeVersion, nodeAbi: "115", python: "3.13.16" }));
    const incompatibleReceipt = applyKit();
    writeFileSync(receiptPath, receipt);
    expect({ rejected: incompatibleReceipt.exitCode !== 0, oldPackageStillPresent: existsSync(join(installDir, "runtime/node/lib/node_modules/old-agent-package/package.json")), currentAbi: JSON.parse(readFileSync(receiptPath, "utf8")).nodeAbi }).toEqual({ rejected: true, oldPackageStillPresent: true, currentAbi: nodeAbi });
    const validInfo = readFileSync(join(kit, "devo-packages-v1.txt"));
    writeFileSync(join(kit, "devo-packages-v1.txt"), validInfo.toString().replace("devo-packages-v1", "invalid-header"));
    writeKitSums();
    const invalidHeader = applyKit();
    writeFileSync(join(kit, "devo-packages-v1.txt"), validInfo);
    mkdirSync(join(root, "empty/python-site"), { recursive: true });
    const emptyArchive = Bun.spawnSync(["tar", "-czf", join(kit, "python-site.tar.gz"), "-C", join(root, "empty"), "python-site"], { stdout: "pipe", stderr: "pipe" });
    expect({ exit: emptyArchive.exitCode, stderr: emptyArchive.stderr.toString() }).toEqual({ exit: 0, stderr: "" });
    writeKitSums();
    const invalidTree = applyKit();
    expect({ headerRejected: invalidHeader.exitCode !== 0, treeRejected: invalidTree.exitCode !== 0, originalSitePreserved: readFileSync(join(installDir, "runtime/python-site/agent_extra/__init__.py"), "utf8"), oldPythonPreserved: readFileSync(join(installDir, "runtime/python-site/old_agent_package/__init__.py"), "utf8"), nodePackagePreserved: existsSync(join(installDir, "runtime/node/lib/node_modules/agent-extra/package.json")), oldNodePackagePreserved: existsSync(join(installDir, "runtime/node/lib/node_modules/old-agent-package/package.json")) }).toEqual({ headerRejected: true, treeRejected: true, originalSitePreserved: "VALUE = 'python package'\n", oldPythonPreserved: "VALUE = 'old python package'\n", nodePackagePreserved: true, oldNodePackagePreserved: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(process.platform === "win32")("custom Node with spaces and apostrophes keeps an agent command shim", () => {
  const node = Bun.which("node");
  if (!node || Bun.spawnSync([node, "-e", "const [major, minor] = process.versions.node.split('.').map(Number); if (!(major > 22 || major === 22 && minor >= 8) || process.arch !== process.argv[1]) process.exit(1)", process.arch]).exitCode !== 0) return;
  const root = mkdtempSync(join(tmpdir(), "devo custom node path "));
  try {
    const source = join(root, "source");
    const destination = join(root, "installed");
    const customDir = join(root, "devo's custom node");
    const customNode = join(customDir, "node executable");
    mkdirSync(customDir, { recursive: true });
    symlinkSync(node, customNode);
    for (const file of ["devo", "rg", "runtime/node/bin/node", "runtime/python/bin/python3", "runtime/python-site/dill/__init__.py", "runtime/python-site/rlm/repl.py", "runtime/manifest.json", "runtime/merge-packages.mjs", "tui/src/index.js"]) {
      mkdirSync(dirname(join(source, file)), { recursive: true });
      writeFileSync(join(source, file), file === "devo" ? "#!/bin/sh\necho devo 0.2.0\n" : file === "runtime/manifest.json" ? JSON.stringify({ externalRuntimePaths: true }) : file === "runtime/merge-packages.mjs" ? readFileSync(join(repo, "scripts/runtime/merge-packages.mjs")) : "new", { mode: 0o755 });
    }
    const result = Bun.spawnSync(["sh", join(repo, "install.sh"), "--binary", join(source, "devo"), "--yes", "--install-dir", destination], { stdout: "pipe", stderr: "pipe", env: { ...process.env, DEVO_NODE: customNode, DEVO_PYTHON: undefined, DEVO_NO_MODIFY_PATH: "1" } });
    const shim = join(destination, "runtime/node/bin/node");
    const nodeResult = Bun.spawnSync([shim, "--version"], { stdout: "pipe", stderr: "pipe" });
    expect({ exit: result.exitCode, stderr: result.stderr.toString(), shimExit: nodeResult.exitCode, nodeVersion: nodeResult.stdout.toString().trim(), expectedNodeVersion: Bun.spawnSync([node, "--version"], { stdout: "pipe" }).stdout.toString().trim() }).toEqual({ exit: 0, stderr: "", shimExit: 0, nodeVersion: Bun.spawnSync([node, "--version"], { stdout: "pipe" }).stdout.toString().trim(), expectedNodeVersion: Bun.spawnSync([node, "--version"], { stdout: "pipe" }).stdout.toString().trim() });
    const upgrade = Bun.spawnSync(["sh", join(repo, "install.sh"), "--binary", join(source, "devo"), "--yes", "--install-dir", destination], { stdout: "pipe", stderr: "pipe", env: { ...process.env, DEVO_NODE: undefined, DEVO_PYTHON: undefined, DEVO_NO_MODIFY_PATH: "1" } });
    const retainedNode = Bun.spawnSync([shim, "--version"], { stdout: "pipe", stderr: "pipe" });
    expect({ exit: upgrade.exitCode, stderr: upgrade.stderr.toString(), externalRuntime: realpathSync(readFileSync(join(destination, "runtime/node.external"), "utf8").trim()), retainedNode: retainedNode.stdout.toString().trim() }).toEqual({ exit: 0, stderr: "", externalRuntime: realpathSync(customNode), retainedNode: Bun.spawnSync([node, "--version"], { stdout: "pipe" }).stdout.toString().trim() });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("package updates remove a shared Python file after replacing every old owner", () => {
  const node = Bun.which("node");
  if (!node) return;
  const root = mkdtempSync(join(tmpdir(), "devo shared record package test "));
  try {
    const oldRuntime = join(root, "old/runtime");
    const newRuntime = join(root, "new/runtime");
    const incomingSite = join(root, "incoming/python-site");
    const incomingNode = join(root, "incoming/node-global");
    const packages = join(root, "incoming/packages.json");
    const shared = "shared_ns/value.py";
    const makeDistribution = (site: string, name: string, version: string, ownsShared: boolean) => {
      const module = name.replaceAll("-", "_");
      const distInfoName = `${module}-${version}.dist-info`;
      const moduleDir = join(site, module);
      const distInfo = join(site, distInfoName);
      mkdirSync(moduleDir, { recursive: true });
      mkdirSync(distInfo, { recursive: true });
      writeFileSync(join(moduleDir, "__init__.py"), `VERSION = '${version}'\n`);
      writeFileSync(join(distInfo, "METADATA"), `Name: ${name}\nVersion: ${version}\n`);
      const files = [`${module}/__init__.py`, `${distInfoName}/METADATA`, `${distInfoName}/RECORD`];
      if (ownsShared) files.push(shared);
      writeFileSync(join(distInfo, "RECORD"), files.map(file => `${file},,`).join("\n") + "\n");
    };
    mkdirSync(join(oldRuntime, "python-site/shared_ns"), { recursive: true });
    mkdirSync(join(oldRuntime, "node"), { recursive: true });
    mkdirSync(newRuntime, { recursive: true });
    mkdirSync(incomingSite, { recursive: true });
    mkdirSync(incomingNode, { recursive: true });
    makeDistribution(join(oldRuntime, "python-site"), "alpha", "1.0.0", true);
    makeDistribution(join(oldRuntime, "python-site"), "beta", "1.0.0", true);
    makeDistribution(incomingSite, "alpha", "2.0.0", false);
    makeDistribution(incomingSite, "beta", "2.0.0", false);
    writeFileSync(join(oldRuntime, "python-site", shared), "shared old bytes\n");
    writeFileSync(join(oldRuntime, "packages.json"), JSON.stringify({ schema: 1, python: ["alpha==1.0.0", "beta==1.0.0"], node: [] }));
    writeFileSync(join(oldRuntime, "packages-runtime.json"), JSON.stringify({ schema: 1, node: null, nodeAbi: null, python: "3.13.15" }));
    writeFileSync(packages, JSON.stringify({ schema: 1, python: ["alpha==2.0.0", "beta==2.0.0"], node: [] }));
    const result = Bun.spawnSync([node, join(repo, "scripts/runtime/merge-packages.mjs"), "package-kit", oldRuntime, newRuntime, incomingSite, incomingNode, packages, "24.0.0", "127", "3.13.16"], { stdout: "pipe", stderr: "pipe" });
    expect({ exit: result.exitCode, stderr: result.stderr.toString(), sharedFileRemains: existsSync(join(newRuntime, "python-site", shared)), alphaVersion: readFileSync(join(newRuntime, "python-site/alpha-2.0.0.dist-info/METADATA"), "utf8"), betaVersion: readFileSync(join(newRuntime, "python-site/beta-2.0.0.dist-info/METADATA"), "utf8") }).toEqual({ exit: 0, stderr: "", sharedFileRemains: false, alphaVersion: "Name: alpha\nVersion: 2.0.0\n", betaVersion: "Name: beta\nVersion: 2.0.0\n" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("offline runtime upgrade preserves old packages and installs incoming packages", () => {
  const node = Bun.which("node");
  if (!node) return;
  const root = mkdtempSync(join(tmpdir(), "devo package upgrade test "));
  try {
    const source = join(root, "bundle");
    const installed = join(root, "installed");
    const target = `${process.arch === "arm64" ? "aarch64" : "x86_64"}${process.platform === "darwin" ? "-apple-darwin" : "-unknown-linux-musl"}`;
    const nodeVersion = Bun.spawnSync([node, "-p", "process.versions.node"], { stdout: "pipe" }).stdout.toString().trim();
    const nodeAbi = Bun.spawnSync([node, "-p", "process.versions.modules"], { stdout: "pipe" }).stdout.toString().trim();
    for (const file of ["devo", "rg", "runtime/node/bin/node", "runtime/python/bin/python3", "runtime/python-site/dill/__init__.py", "runtime/python-site/rlm/repl.py", "runtime/manifest.json", "runtime/merge-packages.mjs", "runtime/packages.json", "runtime/packages-runtime.json", "runtime/node/lib/node_modules/new-agent-package/package.json", "runtime/node/lib/node_modules/old-agent-package/package.json", "runtime/node/lib/node_modules/old-agent-package/new.js", "runtime/python-site/new_agent_package/__init__.py", "runtime/python-site/old_agent_package/__init__.py", "runtime/python-site/old_agent_package/new.py", "runtime/python-site/old_agent_package-2.0.0.dist-info/METADATA", "runtime/python-site/old_agent_package-2.0.0.dist-info/RECORD", "tui/src/index.js"]) {
      mkdirSync(dirname(join(source, file)), { recursive: true });
      writeFileSync(join(source, file), file === "devo" ? "#!/bin/sh\necho devo 0.2.1\n" : file === "runtime/manifest.json" ? JSON.stringify({ version: "0.2.1", target }, null, 2) : file === "runtime/packages.json" ? JSON.stringify({ schema: 1, python: ["new-agent-package==1.0.0", "old-agent-package==2.0.0"], node: ["new-agent-package@1.0.0", "old-agent-package@2.0.0"] }) : file === "runtime/packages-runtime.json" ? JSON.stringify({ schema: 1, node: nodeVersion, nodeAbi, python: "3.13.16" }) : file === "runtime/python/bin/python3" ? "#!/bin/sh\necho 3.13\n" : file === "runtime/merge-packages.mjs" ? readFileSync(join(repo, "scripts/runtime/merge-packages.mjs")) : file === "runtime/node/lib/node_modules/new-agent-package/package.json" ? JSON.stringify({ name: "new-agent-package", version: "1.0.0" }) : file === "runtime/node/lib/node_modules/old-agent-package/package.json" ? JSON.stringify({ name: "old-agent-package", version: "2.0.0" }) : file === "runtime/node/lib/node_modules/old-agent-package/new.js" ? "NEW = true\n" : file === "runtime/python-site/new_agent_package/__init__.py" ? "VALUE = 'new package'\n" : file === "runtime/python-site/old_agent_package/__init__.py" ? "VALUE = 'upgraded old package'\n" : file === "runtime/python-site/old_agent_package/new.py" ? "NEW = true\n" : file === "runtime/python-site/old_agent_package-2.0.0.dist-info/METADATA" ? "Name: old-agent-package\nVersion: 2.0.0\n" : file === "runtime/python-site/old_agent_package-2.0.0.dist-info/RECORD" ? "old_agent_package/__init__.py,,\nold_agent_package/new.py,,\nold_agent_package-2.0.0.dist-info/METADATA,,\nold_agent_package-2.0.0.dist-info/RECORD,,\n" : "new", { mode: 0o755 });
    }
    mkdirSync(join(source, "runtime/python-site/shared_ns"), { recursive: true });
    writeFileSync(join(source, "runtime/python-site/shared_ns/value.py"), "NEW shared bytes\n");
    writeFileSync(join(source, "runtime/python-site/old_agent_package-2.0.0.dist-info/RECORD"), "old_agent_package/__init__.py,,\nold_agent_package/new.py,,\nold_agent_package-2.0.0.dist-info/METADATA,,\nold_agent_package-2.0.0.dist-info/RECORD,,\nshared_ns/value.py,,\n");
    rmSync(join(source, "runtime/node/bin/node"));
    // Homebrew Node may depend on libraries relative to its executable path.
    symlinkSync(node, join(source, "runtime/node/bin/node"));
    mkdirSync(join(installed, "runtime/node/lib/node_modules/old-agent-package"), { recursive: true });
    mkdirSync(join(installed, "runtime/python-site/old_agent_package"), { recursive: true });
    mkdirSync(join(installed, "runtime/python-site/old_agent_package-1.0.0.dist-info"), { recursive: true });
    mkdirSync(join(installed, "runtime/python/bin"), { recursive: true });
    writeFileSync(join(installed, "devo"), "old", { mode: 0o755 });
    writeFileSync(join(installed, "runtime/manifest.json"), JSON.stringify({ version: "0.2.0", target }, null, 2));
    writeFileSync(join(installed, "runtime/packages.json"), JSON.stringify({ schema: 1, python: ["old-agent-package==1.0.0"], node: ["old-agent-package@1.0.0"] }));
    writeFileSync(join(installed, "runtime/packages-runtime.json"), JSON.stringify({ schema: 1, node: nodeVersion, nodeAbi, python: "3.13.15" }));
    writeFileSync(join(installed, "runtime/node/lib/node_modules/old-agent-package/package.json"), JSON.stringify({ name: "old-agent-package", version: "1.0.0" }));
    writeFileSync(join(installed, "runtime/node/lib/node_modules/old-agent-package/obsolete.js"), "OLD = true\n");
    writeFileSync(join(installed, "runtime/python-site/old_agent_package/__init__.py"), "VALUE = 'old package'\n");
    writeFileSync(join(installed, "runtime/python-site/old_agent_package/obsolete.py"), "OLD = true\n");
    writeFileSync(join(installed, "runtime/python-site/old_agent_package-1.0.0.dist-info/METADATA"), "Name: old-agent-package\nVersion: 1.0.0\n");
    writeFileSync(join(installed, "runtime/python-site/old_agent_package-1.0.0.dist-info/RECORD"), "old_agent_package/__init__.py,,\nold_agent_package/obsolete.py,,\nold_agent_package-1.0.0.dist-info/METADATA,,\nold_agent_package-1.0.0.dist-info/RECORD,,\n");
    mkdirSync(join(installed, "runtime/python-site/retained_extra-1.0.0.dist-info"), { recursive: true });
    mkdirSync(join(installed, "runtime/python-site/retained_extra"), { recursive: true });
    mkdirSync(join(installed, "runtime/python-site/shared_ns"), { recursive: true });
    writeFileSync(join(installed, "runtime/python-site/retained_extra/__init__.py"), "VALUE = 'unlisted extra'\n");
    writeFileSync(join(installed, "runtime/python-site/retained_extra-1.0.0.dist-info/METADATA"), "Name: retained-extra\nVersion: 1.0.0\n");
    writeFileSync(join(installed, "runtime/python-site/retained_extra-1.0.0.dist-info/RECORD"), "retained_extra/__init__.py,,\nretained_extra-1.0.0.dist-info/METADATA,,\nretained_extra-1.0.0.dist-info/RECORD,,\nshared_ns/value.py,,\n");
    writeFileSync(join(installed, "runtime/python-site/shared_ns/value.py"), "OLD shared bytes\n");
    writeFileSync(join(installed, "runtime/python-site/old_agent_package/obsolete.py"), "OLD = true\n");
    writeFileSync(join(installed, "runtime/python-site/old_agent_package-1.0.0.dist-info/METADATA"), "Name: old-agent-package\nVersion: 1.0.0\n");
    writeFileSync(join(installed, "runtime/python-site/old_agent_package-1.0.0.dist-info/RECORD"), "old_agent_package/__init__.py,,\nold_agent_package/obsolete.py,,\nold_agent_package-1.0.0.dist-info/METADATA,,\nold_agent_package-1.0.0.dist-info/RECORD,,\n");
    const result = Bun.spawnSync(["sh", join(repo, "install.sh"), "--binary", join(source, "devo"), "--yes", "--install-dir", installed], { stdout: "pipe", stderr: "pipe", env: { ...process.env, DEVO_NODE: undefined, DEVO_PYTHON: undefined, DEVO_NO_MODIFY_PATH: "1" } });
    const packages = JSON.parse(readFileSync(join(installed, "runtime/packages.json"), "utf8"));
    expect({ exit: result.exitCode, stderr: result.stderr.toString(), nodePackages: readdirSync(join(installed, "runtime/node/lib/node_modules")).sort(), oldNodeVersion: JSON.parse(readFileSync(join(installed, "runtime/node/lib/node_modules/old-agent-package/package.json"), "utf8")).version, staleNode: existsSync(join(installed, "runtime/node/lib/node_modules/old-agent-package/obsolete.js")), pythonPackages: readdirSync(join(installed, "runtime/python-site")).filter(name => name.endsWith("_package")).sort(), oldPython: readFileSync(join(installed, "runtime/python-site/old_agent_package/__init__.py"), "utf8"), retainedPython: readFileSync(join(installed, "runtime/python-site/retained_extra/__init__.py"), "utf8"), sharedPython: readFileSync(join(installed, "runtime/python-site/shared_ns/value.py"), "utf8"), stalePython: existsSync(join(installed, "runtime/python-site/old_agent_package/obsolete.py")), oldDistInfo: readdirSync(join(installed, "runtime/python-site")).filter(name => name.startsWith("old_agent_package-") && name.endsWith(".dist-info")), packages }).toEqual({ exit: 0, stderr: "", nodePackages: ["new-agent-package", "old-agent-package"], oldNodeVersion: "2.0.0", staleNode: false, pythonPackages: ["new_agent_package", "old_agent_package"], oldPython: "VALUE = 'upgraded old package'\n", retainedPython: "VALUE = 'unlisted extra'\n", sharedPython: "NEW shared bytes\n", stalePython: false, oldDistInfo: ["old_agent_package-2.0.0.dist-info"], packages: { schema: 1, python: ["old-agent-package==2.0.0", "new-agent-package==1.0.0"], node: ["old-agent-package@2.0.0", "new-agent-package@1.0.0"] } });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
