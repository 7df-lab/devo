import fs from "node:fs";
import path from "node:path";

const [mode, oldRuntime, newRuntime, incomingSite, incomingNode, incomingManifestPath, nodeVersion, nodeAbi, pythonVersion] = process.argv.slice(2);
if (!["package-kit", "full-upgrade"].includes(mode)) throw new Error(`Unsupported package merge mode: ${mode}`);

const readJson = (file, fallback) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : fallback;
const oldManifest = readJson(path.join(oldRuntime, "packages.json"), { schema: 1, python: [], node: [] });
const incomingManifest = mode === "package-kit"
  ? readJson(incomingManifestPath, { schema: 1, python: [], node: [] })
  : readJson(path.join(newRuntime, "packages.json"), { schema: 1, python: [], node: [] });
const oldReceipt = readJson(path.join(oldRuntime, "packages-runtime.json"), { schema: 1, node: null, nodeAbi: null, python: null });
const newReceipt = mode === "full-upgrade"
  ? readJson(path.join(newRuntime, "packages-runtime.json"), { schema: 1, node: null, nodeAbi: null, python: null })
  : { schema: 1, node: nodeVersion, nodeAbi, python: pythonVersion };

function packageKey(kind, specification) {
  if (kind === "node") return specification.slice(0, specification.lastIndexOf("@"));
  return specification.split("==")[0].split("[")[0].toLowerCase().replace(/[-_.]+/g, "-");
}

function mergePackages(kind) {
  const result = new Map();
  for (const specification of oldManifest[kind] ?? []) {
    const name = packageKey(kind, specification);
    const version = kind === "python" && newPython.get(name)?.version;
    result.set(name, version ? `${specification.split("==")[0]}==${version}` : specification);
  }
  for (const specification of incomingManifest[kind] ?? []) result.set(packageKey(kind, specification), specification);
  return [...result.values()];
}

function overlay(source, destination) {
  if (!fs.existsSync(source)) return;
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) {
      if (fs.existsSync(to) && !fs.statSync(to).isDirectory()) fs.rmSync(to, { recursive: true, force: true });
      overlay(from, to);
    } else {
      fs.rmSync(to, { recursive: true, force: true });
      fs.cpSync(from, to, { recursive: true, force: true, dereference: false, verbatimSymlinks: true });
    }
  }
}

function normalizeName(name) {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

function firstCsvField(line) {
  if (!line.startsWith("\"")) return line.split(",", 1)[0];
  let result = "";
  for (let index = 1; index < line.length; index += 1) {
    if (line[index] !== "\"") {
      result += line[index];
    } else if (line[index + 1] === "\"") {
      result += "\"";
      index += 1;
    } else {
      return result;
    }
  }
  return result;
}

function recordedFiles(site, distribution) {
  const record = path.join(distribution, "RECORD");
  if (!fs.existsSync(record)) return [];
  const files = [];
  for (const line of fs.readFileSync(record, "utf8").split(/\r?\n/)) {
    const relative = firstCsvField(line);
    if (!relative) continue;
    const file = path.resolve(site, relative);
    const inside = path.relative(site, file);
    if (inside !== ".." && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside)) files.push(file);
  }
  return files;
}

function pythonDistributions(site) {
  const result = new Map();
  if (!fs.existsSync(site)) return result;
  for (const entry of fs.readdirSync(site, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith(".dist-info")) continue;
    const directory = path.join(site, entry.name);
    const metadata = path.join(directory, "METADATA");
    const text = fs.existsSync(metadata) ? fs.readFileSync(metadata, "utf8") : "";
    const name = text.match(/^Name:\s*(.+)$/im)?.[1]?.trim();
    const version = text.match(/^Version:\s*(.+)$/im)?.[1]?.trim();
    if (name) result.set(normalizeName(name), { directory, version, files: recordedFiles(site, directory) });
  }
  return result;
}

function copyRecordedDistribution(sourceSite, destinationSite, distribution) {
  if (!distribution) return;
  for (const source of distribution.files) {
    if (!fs.existsSync(source)) continue;
    const relative = path.relative(sourceSite, source);
    const destination = path.join(destinationSite, relative);
    if (fs.existsSync(destination)) continue;
    if (fs.statSync(source).isDirectory()) {
      overlay(source, destination);
    } else {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.rmSync(destination, { recursive: true, force: true });
      fs.cpSync(source, destination, { recursive: true, force: true, dereference: false, verbatimSymlinks: true });
    }
  }
}

function ownedByAnother(name, relative, distributions) {
  for (const [owner, distribution, site] of distributions) {
    if (owner === name) continue;
    if (distribution.files.some(file => path.relative(site, file) === relative)) return true;
  }
  return false;
}

function moduleRoot(nodeRoot) {
  return path.join(nodeRoot, process.platform === "win32" ? "node_modules" : "lib/node_modules");
}

function moduleDirectories(root) {
  const result = [];
  if (!fs.existsSync(root)) return result;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(root, entry.name);
    if (entry.name.startsWith("@")) {
      for (const scoped of fs.readdirSync(directory, { withFileTypes: true })) {
        if (scoped.isDirectory()) result.push(path.join(directory, scoped.name));
      }
    } else {
      result.push(directory);
    }
  }
  return result;
}

function packageBinNames(directory) {
  const packageJson = path.join(directory, "package.json");
  if (!fs.existsSync(packageJson)) return [];
  const value = JSON.parse(fs.readFileSync(packageJson, "utf8"));
  if (typeof value.bin === "string") return [String(value.name ?? path.basename(directory)).split("/").at(-1)];
  return value.bin && typeof value.bin === "object" ? Object.keys(value.bin) : [];
}

function removeNodePackage(nodeRoot, name) {
  const root = moduleRoot(nodeRoot);
  const directory = path.join(root, ...name.split("/"));
  const oldBins = packageBinNames(directory);
  const otherBins = new Set();
  for (const other of moduleDirectories(root)) {
    if (path.resolve(other) === path.resolve(directory)) continue;
    for (const bin of packageBinNames(other)) otherBins.add(bin);
  }
  for (const bin of oldBins) {
    if (otherBins.has(bin) || bin.toLowerCase() === "node") continue;
    const wrapperRoot = process.platform === "win32" ? nodeRoot : path.join(nodeRoot, "bin");
    const extensions = process.platform === "win32" ? [".cmd", ".ps1"] : [""];
    for (const extension of extensions) {
      if (process.platform === "win32" && bin.toLowerCase() === "node" && extension === ".cmd") continue;
      fs.rmSync(path.join(wrapperRoot, `${bin}${extension}`), { recursive: true, force: true });
    }
  }
  fs.rmSync(directory, { recursive: true, force: true });
}

const oldPythonSite = path.join(oldRuntime, "python-site");
const newPythonSite = path.join(newRuntime, "python-site");
const oldNodeRoot = path.join(oldRuntime, "node");
const newNodeRoot = path.join(newRuntime, "node");
const oldPython = pythonDistributions(oldPythonSite);
const newPython = pythonDistributions(mode === "package-kit" ? incomingSite : newPythonSite);
const incomingPythonNames = new Set((incomingManifest.python ?? []).map(specification => packageKey("python", specification)));
const oldNodeNames = new Set((oldManifest.node ?? []).map(specification => packageKey("node", specification)));
const incomingNodeNames = new Set((incomingManifest.node ?? []).map(specification => packageKey("node", specification)));

if (mode === "package-kit") {
  overlay(oldPythonSite, newPythonSite);
  overlay(oldNodeRoot, newNodeRoot);
  for (const name of incomingNodeNames) removeNodePackage(newNodeRoot, name);
  const currentPython = pythonDistributions(newPythonSite);
  const ownership = [
    ...[...currentPython].filter(([name]) => !newPython.has(name)).map(([name, distribution]) => [name, distribution, newPythonSite]),
    ...[...newPython].map(([name, distribution]) => [name, distribution, incomingSite]),
  ];
  for (const [name, incoming] of newPython) {
    const previous = currentPython.get(name);
    const incomingFiles = new Set(incoming?.files.map(file => path.relative(incomingSite, file)) ?? []);
    for (const file of previous?.files ?? []) {
      const relative = path.relative(newPythonSite, file);
      if (!incomingFiles.has(relative) && !ownedByAnother(name, relative, ownership)) fs.rmSync(file, { recursive: true, force: true });
    }
    if (previous) fs.rmSync(previous.directory, { recursive: true, force: true });
  }
  overlay(incomingSite, newPythonSite);
  overlay(incomingNode, newNodeRoot);
} else {
  const ownership = [
    ...[...oldPython].filter(([name]) => !incomingPythonNames.has(name)).map(([name, distribution]) => [name, distribution, oldPythonSite]),
    ...[...newPython].map(([name, distribution]) => [name, distribution, newPythonSite]),
  ];
  for (const [name, previous] of oldPython) {
    if (incomingPythonNames.has(name)) {
      const incoming = newPython.get(name);
      const incomingFiles = new Set(incoming?.files.map(file => path.relative(newPythonSite, file)) ?? []);
      for (const file of previous?.files ?? []) {
        const relative = path.relative(oldPythonSite, file);
        if (!incomingFiles.has(relative) && !ownedByAnother(name, relative, ownership)) fs.rmSync(path.join(newPythonSite, relative), { recursive: true, force: true });
      }
    } else if (!newPython.has(name)) {
      // A preset can name a distribution also required by the new release.
      // Keep the release's copy even when the old manifest listed an explicit pin.
      copyRecordedDistribution(oldPythonSite, newPythonSite, previous);
    }
  }

  const oldModules = moduleRoot(oldNodeRoot);
  const newModules = moduleRoot(newNodeRoot);
  const incomingModules = new Set(moduleDirectories(newModules).map(directory => path.relative(newModules, directory).split(path.sep).join("/")));
  for (const directory of moduleDirectories(oldModules)) {
    const relative = path.relative(oldModules, directory);
    const name = relative.split(path.sep).join("/");
    if (incomingNodeNames.has(name)) continue;
    if (!oldNodeNames.has(name) && incomingModules.has(name)) continue;
    overlay(directory, path.join(newModules, relative));
    for (const bin of packageBinNames(directory)) {
      if ([...incomingModules].some(module => packageBinNames(path.join(newModules, module)).includes(bin))) continue;
      const oldWrapperRoot = process.platform === "win32" ? oldNodeRoot : path.join(oldNodeRoot, "bin");
      const newWrapperRoot = process.platform === "win32" ? newNodeRoot : path.join(newNodeRoot, "bin");
      for (const extension of process.platform === "win32" ? [".cmd", ".ps1"] : [""]) {
        const source = path.join(oldWrapperRoot, `${bin}${extension}`);
        if (fs.existsSync(source)) {
          const destination = path.join(newWrapperRoot, path.basename(source));
          fs.mkdirSync(newWrapperRoot, { recursive: true });
          fs.rmSync(destination, { recursive: true, force: true });
          fs.cpSync(source, destination, { recursive: true, force: true, dereference: false, verbatimSymlinks: true });
        }
      }
    }
  }
}

const retainedOldNodes = [...(oldManifest.node ?? [])].filter(specification => !incomingNodeNames.has(packageKey("node", specification)));
const nextNodeAbi = mode === "full-upgrade" ? newReceipt.nodeAbi : incomingNodeNames.size > 0 ? nodeAbi : null;
if (retainedOldNodes.length > 0 && oldReceipt.nodeAbi && nextNodeAbi && String(oldReceipt.nodeAbi) !== String(nextNodeAbi)) {
  throw new Error(`Cannot retain existing Node packages with ABI ${oldReceipt.nodeAbi} alongside packages for ABI ${nextNodeAbi}.`);
}

const python = mergePackages("python");
const node = mergePackages("node");
// Presets and resolved versions describe the incoming kit. Direct pins also include retained extras.
const mergedManifest = { ...incomingManifest, schema: 1, python, node };
fs.writeFileSync(path.join(newRuntime, "packages.json"), JSON.stringify(mergedManifest, null, 2) + "\n");
const receipt = {
  schema: 1,
  node: (incomingManifest.node ?? []).length > 0 ? newReceipt.node : oldManifest.node?.length > 0 ? oldReceipt.node : null,
  nodeAbi: (incomingManifest.node ?? []).length > 0 ? newReceipt.nodeAbi : oldManifest.node?.length > 0 ? oldReceipt.nodeAbi : null,
  python: (incomingManifest.python ?? []).length > 0 ? newReceipt.python : oldManifest.python?.length > 0 ? oldReceipt.python : null,
};
fs.writeFileSync(path.join(newRuntime, "packages-runtime.json"), JSON.stringify(receipt, null, 2) + "\n");
