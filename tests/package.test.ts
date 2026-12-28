import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { parse } from "yaml";

const repo = fileURLToPath(new URL("..", import.meta.url));
const skip = process.platform === "win32";

function write(path: string, data: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data));
}

const extension = (name: string, description: string) => `import { description } from ${JSON.stringify(description)};
  export default pi => pi.registerTool({ name: "${name}", label: "x", description, parameters: { type: "object", properties: {} }, execute: async () => {} });`;

function setup(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "context-package-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agent = join(home, ".pi", "agent"), work = join(home, "work"), output = join(home, "pinned");
  mkdirSync(join(agent, "extensions"), { recursive: true });
  symlinkSync(repo, join(agent, "extensions", "pi-context"));

  // A checkout with uncommitted work, an ignored secret, an installed dependency and its own settings file.
  const tool = join(work, "tool");
  write(join(tool, "package.json"), { name: "tool", version: "1.2.3", type: "module", pi: { extensions: ["./index.js"] } });
  write(join(tool, "index.js"), '// "tool.json"\n' + extension("lookup", "./src/text.js"));
  write(join(tool, "src/text.js"), 'export { description } from "dep";');
  write(join(tool, ".gitignore"), "node_modules\n.env\n");
  write(join(tool, ".env"), "SECRET=1");
  write(join(tool, "node_modules/dep/package.json"), { name: "dep", version: "1.0.0", type: "module", exports: "./index.js" });
  write(join(tool, "node_modules/dep/index.js"), 'export const description = "Original";');
  const git = (...args: string[]) => execFileSync("git", ["-C", tool, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "Start");
  write(join(tool, "src/new.js"), "export {};");

  // Shares node_modules with an unrelated package.
  const modules = join(agent, "npm", "node_modules");
  write(join(modules, "shared/package.json"), { name: "shared", version: "2.0.0", type: "module", dependencies: { used: "1" }, pi: { extensions: ["./index.js"] } });
  write(join(modules, "shared/index.js"), extension("shared_tool", "used"));
  write(join(modules, "used/package.json"), { name: "used", version: "1.0.0", type: "module", exports: "./index.js" });
  write(join(modules, "used/index.js"), 'export const description = "Shared";');
  write(join(modules, "unrelated/package.json"), { name: "unrelated", version: "1.0.0" });

  write(join(agent, "extensions/loose.js"), "export default () => {};");
  write(join(work, "excluded.js"), "export default () => {};");
  write(join(agent, "settings.json"), { packages: [tool, "npm:shared@2.0.0"], extensions: ["~/work/excluded.js"], prompts: [join(work, "prompts")] });
  write(join(work, "prompts/go.md"), "Go.");
  write(join(agent, "tool.json"), { path: join(tool, "index.js"), other: join(work, "excluded.js"), sibling: tool + "-other/x" });
  write(join(agent, "unused.json"), {});
  write(join(agent, "auth.json"), {});
  write(join(agent, "AGENTS.md"), "Example global instructions.");
  write(join(agent, "models.json"), { providers: { test: { baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "dummy", models: [{ id: "base" }] } } });
  const preset = (name: string, more = {}) => ({ name, models: [], agents: "original", rules: "auto", disabled: [], disabledExtensions: [], ...more });
  write(join(agent, "context-settings.json"), { version: 1, disabled: [], presets: [
    preset("Lean", { disabledExtensions: [join(work, "excluded.js"), join(agent, "extensions/loose.js")] }),
    preset("Tool only", { allowedExtensions: [join(tool, "index.js")] }),
  ] });
  write(join(agent, "pi-model-rules.json"), { rulesDir: join(work, "rules") });
  write(join(work, "rules/*.md"), "- Follow the frozen rule.");

  const run = (bin: string, agentDir: string, ...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd: work, encoding: "utf8", timeout: 30_000,
    env: { HOME: home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agentDir, PI_PACKAGE_DIR: getPackageDir(), PI_OFFLINE: "1" } });
  const pack = (...args: string[]) => run(join(repo, "bin/pi-context.js"), agent, "package", ...args);
  return { home, agent, work, tool, output, run, pack };
}

test("a package keeps working on its own copies after the originals change", { skip }, t => {
  const { agent, work, tool, output, run, pack } = setup(t);
  const made = pack("--preset", "Lean", "--output", output);
  assert.equal(made.status, 0, made.stderr);
  const pinned = join(output, "agent");
  assert.equal(made.stdout.trim(), pinned, "stdout is only the directory to use");

  write(join(tool, "node_modules/dep/index.js"), 'export const description = "Changed";');
  write(join(agent, "npm/node_modules/used/index.js"), 'export const description = "Changed";');
  write(join(work, "rules/*.md"), "- Follow the changed rule.");
  write(join(agent, "AGENTS.md"), "Changed instructions.");
  write(join(agent, "context-settings.json"), { version: 1, disabled: [], presets: [] });
  rmSync(join(agent, "settings.json"));

  const bin = join(output, "bin/pi-context");
  const exported = run(bin, pinned, "export", "--preset", "Lean");
  assert.equal(exported.status, 0, exported.stderr);
  const { request } = parse(exported.stdout);
  assert.deepEqual(request.warnings, []);
  const tools = Object.fromEntries(request.messages[0].toolsAdded.map((tool: { name: string; description: string }) => [tool.name, tool.description]));
  assert.equal(tools.lookup, "Original");
  assert.equal(tools.shared_tool, "Shared");
  assert.match(exported.stdout, /Example global instructions/);
  assert.match(exported.stdout, /Follow the frozen rule/);

  const launch = run(bin, pinned, "launch", "--preset", "Lean", "--model", "test/base");
  const paths = JSON.parse(launch.stdout).args.filter((arg: string) => arg.startsWith("/"));
  assert.ok(paths.length >= 4 && paths.every((path: string) => path.startsWith(output)), launch.stdout);
});

test("a package holds only what its presets need", { skip }, t => {
  const { agent, tool, work, output, run, pack } = setup(t);
  const made = pack("--preset", "Lean", "--output", output, "--include", "unused.json");
  assert.equal(made.status, 0, made.stderr);
  const pinned = join(output, "agent");
  const manifest = JSON.parse(readFileSync(join(output, "pi-context-package.json"), "utf8"));
  const source = manifest.sources.find((s: { from: string }) => s.from === tool);
  assert.equal(source.version, "1.2.3");
  assert.match(source.commit, /^[0-9a-f]{40}$/);
  assert.equal(source.dirty, true);
  const copy = join(output, source.to);
  assert.ok(existsSync(join(copy, "src/new.js")), "uncommitted files are included");
  assert.ok(!existsSync(join(copy, ".env")) && !existsSync(join(copy, ".git")));
  assert.deepEqual(readdirSync(join(pinned, "npm/node_modules")).sort(), ["shared", "used"]);
  assert.deepEqual(readdirSync(join(pinned, "extensions")), ["pi-context"]);
  assert.ok(!readdirSync(join(output, "files")).some(name => name.includes("excluded")));

  assert.ok(lstatSync(join(pinned, "auth.json")).isSymbolicLink());
  assert.equal(realpathSync(join(pinned, "auth.json")), join(agent, "auth.json"));
  assert.ok(existsSync(join(pinned, "unused.json")));
  const config = JSON.parse(readFileSync(join(pinned, "tool.json"), "utf8"));
  assert.deepEqual(config, { path: join(copy, "index.js"), other: join(work, "excluded.js"), sibling: tool + "-other/x" });
  assert.match(made.stderr, /tool\.json still uses files outside the package: .*excluded\.js/);

  const missing = run(join(output, "bin/pi-context"), pinned, "launch", "--preset", "Tool only");
  assert.match(missing.stderr, /Unknown preset: Tool only/);
});

test("a package can hold several presets, or everything with Default", { skip }, t => {
  const { home, work, pack } = setup(t);
  const tools = join(home, "tools"), all = join(home, "all");
  assert.equal(pack("--preset", "Tool only", "--output", tools).status, 0);
  assert.ok(!existsSync(join(tools, "agent/npm")));
  assert.equal(pack("--preset", "Tool only", "--preset", "Default", "--output", all).status, 0);
  assert.ok(existsSync(join(all, "agent/extensions/loose.js")));
  const settings = JSON.parse(readFileSync(join(all, "agent/settings.json"), "utf8"));
  assert.equal(settings.extensions.length, 1);
  assert.ok([...settings.packages, ...settings.extensions, ...settings.prompts].every((path: string) => path.startsWith(all) && existsSync(path)));
  const names = JSON.parse(readFileSync(join(all, "agent/context-settings.json"), "utf8")).presets.map((p: { name: string }) => p.name);
  assert.deepEqual(names, ["Lean", "Tool only"]);
  assert.ok(existsSync(join(work, "excluded.js")));
});

test("packaging reports fixed paths in code and copies the settings that code uses", { skip }, t => {
  const { agent, work, output, pack } = setup(t);
  const live = join(work, "live/index.js");
  write(live, 'const settings = "unused.json"; export default () => {};');
  write(join(agent, "extensions/loose.js"), `export default async pi => (await import("${live}")).default(pi);`);
  const made = pack("--preset", "Default", "--output", output);
  assert.equal(made.status, 0, made.stderr);
  assert.ok(made.stderr.includes("loose.js uses fixed paths, which stay live: " + live), made.stderr);
  assert.ok(existsSync(join(output, "agent/unused.json")));
});

test("packaging refuses bad requests and leaves nothing behind", { skip }, t => {
  const { agent, tool, home, output, pack } = setup(t);
  for (const [args, message] of [
    [["--output", output], /Usage/], [["--preset", "Lean"], /Usage/], [["--preset", "Missing", "--output", output], /Unknown preset/],
    [["--preset", "Lean", "--output", output, "--include", "nope.json"], /not found/],
    [["--preset", "Lean", "--output", output, "--include", "../../work"], /must be in/],
    [["--preset", "Lean", "--output", output, "--include", "auth.json"], /linked/],
    [["--preset", "Lean", "--output", join(agent, "pinned")], /outside Pi's settings/],
    [["--preset", "Lean", "--output", join(tool, "pinned")], /outside/],
  ] as const) {
    const result = pack(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, message);
    assert.ok(!existsSync(output));
  }
  write(join(output, "keep"), "mine");
  assert.equal(pack("--preset", "Lean", "--output", output).status, 1);
  assert.equal(readFileSync(join(output, "keep"), "utf8"), "mine");
  assert.ok(existsSync(home));
});

test("a package stops when another Pi version runs it", { skip }, t => {
  const { output, run, pack } = setup(t);
  assert.equal(pack("--preset", "Lean", "--output", output).status, 0);
  const path = join(output, "pi-context-package.json");
  write(path, { ...JSON.parse(readFileSync(path, "utf8")), pi: "0.0.1" });
  const result = run(join(output, "bin/pi-context"), join(output, "agent"), "export", "--preset", "Lean");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /made for Pi 0\.0\.1/);
});
