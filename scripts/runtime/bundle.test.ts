import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import { bundleRuntime } from "./bundle";
import { WINDOWS_SANDBOX_HELPERS } from "./backend";
import { smokeBundle } from "./smoke";

test("bundled skills have one authored source and no python-site copies", () => {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const retiredTrees = ["crates/core/rlm_skills", "crates/skills/src/assets/samples", "crates/server/skills"];
  expect(retiredTrees.filter(path => existsSync(join(repo, path)))).toEqual([]);
  expect(existsSync(join(repo, "crates/skills/assets/bundled/goal/src/goal/__init__.py"))).toBe(true);

  const build = readFileSync(join(repo, "crates/skills/build.rs"), "utf8");
  expect(build).toContain('join("assets/bundled")');
  expect(build).not.toContain('join("samples")');
  const bundle = readFileSync(join(repo, "scripts/runtime/bundle.ts"), "utf8");
  for (const path of [...retiredTrees, "crates/skills/assets/bundled"]) {
    expect(bundle).not.toContain(path);
  }
  expect(bundle).toContain('join(repo, "crates/kernel/rlm-runtime/src/rlm")');
});

test("Windows bundles reject either missing sandbox helper before downloads", async () => {
  const root = mkdtempSync(join(tmpdir(), "devo helper bundle QA "));
  try {
    const output = join(root, "bundle");
    writeFileSync(join(root, "devo.exe"), "backend");
    writeFileSync(join(root, "devo-web-mcp.exe"), "MCP companion");
    writeFileSync(join(root, "rg.exe"), "ripgrep");
    for (const helper of WINDOWS_SANDBOX_HELPERS) {
      await expect(bundleRuntime("x86_64-pc-windows-msvc", output, join(root, "rg.exe"), root))
        .rejects.toThrow(`Missing release binary ${join(root, helper)}`);
      expect(existsSync(output)).toBe(false);
      writeFileSync(join(root, helper), helper);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Windows bundle smoke checks require helpers even for cross-target builds", () => {
  const root = mkdtempSync(join(tmpdir(), "devo helper smoke QA "));
  try {
    mkdirSync(join(root, "runtime"));
    writeFileSync(join(root, "runtime/manifest.json"), JSON.stringify({ target: "aarch64-pc-windows-msvc" }));
    for (const helper of WINDOWS_SANDBOX_HELPERS) {
      expect(() => smokeBundle(root)).toThrow(`Incomplete Windows sandbox: ${helper}`);
      writeFileSync(join(root, helper), helper);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("agent Node resolves global CommonJS and ESM packages from its private prefix", () => {
  const node = Bun.which("node");
  if (!node) return;
  const supported = Bun.spawnSync([node, "-p", "Number(process.versions.node.split('.')[0]) >= 22" ]).exitCode === 0;
  if (!supported) return;
  const root = mkdtempSync(join(tmpdir(), "devo node global packages "));
  try {
    const modules = join(root, "runtime/node/lib/node_modules");
    const cjs = join(modules, "devo-cjs-probe");
    const esm = join(modules, "devo-esm-probe");
    mkdirSync(cjs, { recursive: true });
    mkdirSync(esm, { recursive: true });
    writeFileSync(join(cjs, "package.json"), JSON.stringify({ name: "devo-cjs-probe", main: "index.cjs" }));
    writeFileSync(join(cjs, "index.cjs"), "module.exports = 'cjs-ok';\n");
    writeFileSync(join(esm, "package.json"), JSON.stringify({ name: "devo-esm-probe", type: "module", exports: "./index.mjs" }));
    writeFileSync(join(esm, "index.mjs"), "export default 'esm-ok';\n");
    const bootstrap = join(root, "runtime/node-global-bootstrap.mjs");
    writeFileSync(bootstrap, readFileSync(join(import.meta.dir, "node-global-bootstrap.mjs")));
    writeFileSync(join(root, "runtime/node-global-loader.mjs"), readFileSync(join(import.meta.dir, "node-global-loader.mjs")));
    const script = "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); const esm = await import('devo-esm-probe'); if (require('devo-cjs-probe') !== 'cjs-ok' || esm.default !== 'esm-ok') process.exit(1);";
    const result = Bun.spawnSync([node, "--input-type=module", "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        DEVO_NODE_MODULES: modules,
        NODE_PATH: modules,
        NODE_OPTIONS: `--import=${pathToFileURL(bootstrap).href}`,
      },
    });
    expect({ exit: result.exitCode, stderr: result.stderr.toString() }).toEqual({ exit: 0, stderr: "" });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30_000);
