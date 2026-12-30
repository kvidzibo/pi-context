import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

const launcher = process.platform === "win32" ? "pi.cmd" : "pi";
const sdk = "@earendil-works/pi-coding-agent", tui = "@earendil-works/pi-tui";
const require = createRequire(import.meta.url);

async function write(path: string, text: string, mode?: number) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, { mode });
}

async function peers(root: string, source: string) {
  const modules = join(root, "node_modules");
  const agent = join(modules, sdk);
  for (const [name, dir, body] of [
    [sdk, agent, `export const sdk = ${JSON.stringify(source)}; export const agentDir = process.env.PI_CODING_AGENT_DIR;`],
    [tui, join(modules, tui), `export const tui = ${JSON.stringify(source)};`],
  ]) {
    await write(join(dir, "package.json"), JSON.stringify({ name, type: "module", exports: "./index.js" }));
    await write(join(dir, "index.js"), body);
  }
  await write(join(agent, "extensions", "index.js"), `export const builtInExtensions = ${JSON.stringify(source)};`);
  return agent;
}

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "context-managed-sdk-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cli = join(home, "cli"), cwd = join(home, "project"), agent = join(home, "isolated-agent");
  const bin = join(cli, "bin", "pi-context.js");
  await write(join(cli, "package.json"), '{"type":"module"}');
  await mkdir(dirname(bin));
  await mkdir(join(cli, "src"));
  await copyFile(new URL("../bin/pi-context.js", import.meta.url), bin);
  await copyFile(new URL("../src/help.ts", import.meta.url), join(cli, "src", "help.ts"));
  const probe = `import { sdk, agentDir } from ${JSON.stringify(sdk)}; import { tui } from ${JSON.stringify(tui)};`;
  await write(join(cli, "src", "cli.ts"), `${probe} export const launch = () => ({ sdk, tui, agentDir });`);
  await write(join(cli, "src", "export-cli.ts"), `${probe} export const exportContext = (_: string[], builtins: string) =>
    JSON.stringify({ sdk, tui, agentDir, builtins });`);
  await mkdir(join(cli, "node_modules"));
  await symlink(dirname(require.resolve("jiti/package.json")), join(cli, "node_modules", "jiti"), "junction");
  await mkdir(agent);
  await peers(cwd, "project");

  const run = (command: string, path: string, overrides: NodeJS.ProcessEnv = {}) => spawnSync(
    process.execPath, [bin, command], { cwd, encoding: "utf8", timeout: 15000,
      env: { HOME: home, PATH: path, PI_CODING_AGENT_DIR: agent, ...overrides } });
  const expectSource = (result: ReturnType<typeof run>, source: string, builtins = false) => {
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { sdk: source, tui: source, agentDir: agent,
      ...(builtins && { builtins: source }) });
  };
  const managed = async (name: string, version: string) => {
    const install = join(home, name, "install"), bin = join(home, name, "bin");
    await write(join(bin, launcher), "#!/bin/sh\nexit 99\n", 0o755);
    await write(join(install, "current-version"), version + "\n");
    await peers(join(install, "releases", version), name);
    return { install, bin };
  };
  return { home, cli, cwd, run, expectSource, managed };
}

test("launch and export use the active release behind a PATH symlink, not the agent directory or cwd", async t => {
  const { home, run, expectSource, managed } = await fixture(t);
  const active = await managed("managed", "1.5.0-beta.2+local");
  await peers(join(active.install, "releases", "9.0.0"), "inactive");
  const path = join(home, "path");
  await mkdir(path);
  await symlink(join("..", "managed", "bin", launcher), join(path, launcher), "file");
  expectSource(run("launch", path), "managed");
  expectSource(run("export", path), "managed", true);
});

test("explicit package and install roots take precedence over PATH", async t => {
  const { home, run, expectSource, managed } = await fixture(t);
  const fromPath = await managed("path-pi", "1.5.0");
  const explicit = await managed("override-pi", "1.6.0");
  const pkg = await peers(join(home, "explicit"), "package-override");
  expectSource(run("launch", fromPath.bin, { PI_MANAGED_INSTALL_ROOT: explicit.install }), "override-pi");
  expectSource(run("export", fromPath.bin, {
    PI_MANAGED_INSTALL_ROOT: explicit.install, PI_PACKAGE_DIR: pkg,
  }), "package-override", true);
});

test("unmanaged Pi preserves CLI-local fallback and never uses project peers", async t => {
  const { home, cli, cwd, run, expectSource, managed } = await fixture(t);
  const active = await managed("managed", "1.5.0");
  const unmanaged = join(home, "unmanaged", "bin");
  await write(join(unmanaged, launcher), "#!/bin/sh\nexit 99\n", 0o755);
  const path = [unmanaged, active.bin].join(delimiter);
  const missing = run("launch", path);
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /Cannot find.*pi-coding-agent/);
  await peers(cli, "cli-local");
  expectSource(run("launch", path), "cli-local");
  expectSource(run("launch", ""), "cli-local");
  await write(join(cwd, "bin", launcher), "#!/bin/sh\nexit 99\n", 0o755);
  await write(join(cwd, "install", "current-version"), "1.5.0\n");
  await peers(join(cwd, "install", "releases", "1.5.0"), "project-managed");
  expectSource(run("launch", "bin"), "cli-local");
});

test("a malformed or missing active managed release does not silently use local peers", async t => {
  const { cli, run, managed } = await fixture(t);
  const active = await managed("managed", "1.5.0");
  await peers(cli, "cli-local");
  for (const [version, message] of [["../1.5.0", /Invalid managed Pi version/],
    ["2.0.0", /Managed Pi SDK is missing/]] as const) {
    await write(join(active.install, "current-version"), version + "\n");
    const result = run("launch", active.bin);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
  }
});

test("CLI commands load only the peers the launcher resolves", async () => {
  const files = ["cli.ts", "export-cli.ts", "package-cli.ts", "status.ts"].map(name => new URL("../src/" + name, import.meta.url).href);
  for (const file of files) {
    const source = await readFile(new URL(file), "utf8");
    for (const [, name] of source.matchAll(/^(?:import|export) (?!type )[^;]*?from "([^"]+)";/gm)) {
      if (name.startsWith("@earendil-works/")) assert.ok([sdk, tui].includes(name), file + " imports " + name);
      const next = name.startsWith(".") && new URL(name, file).href;
      if (next && !files.includes(next)) files.push(next);
    }
  }
  assert.ok(files.length > 20);
});
