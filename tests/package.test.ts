import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { after, describe, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { parse } from "yaml";

const skip = process.platform === "win32";
// Each package copies the whole installed Pi Context, so install one without this checkout's large development dependencies.
const checkout = fileURLToPath(new URL("..", import.meta.url));
const temp = realpathSync(mkdtempSync(join(tmpdir(), "context-package-repo-")));
after(() => rmSync(temp, { recursive: true, force: true }));
const repo = join(temp, "pi-context");
const { files, dependencies } = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"));
for (const name of ["package.json", ...files, ...Object.keys(dependencies).map(name => join("node_modules", name))]) {
  cpSync(join(checkout, name), join(repo, name), { recursive: true });
}
writeFileSync(join(repo, ".gitignore"), "node_modules\n");
if (!skip) commit(repo);

function commit(dir: string) {
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args]);
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "Start");
}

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
  write(join(tool, "index.js"), '// "tool.json"\n/*\nimport "./secrets.json";\n*/\n' + extension("lookup", "./src/text.js"));
  write(join(tool, "src/text.js"), 'export { description } from "dep";');
  write(join(tool, ".gitignore"), "node_modules\n.env\nsecrets.json\n");
  write(join(tool, ".env"), "SECRET=1");
  write(join(tool, "secrets.json"), {});
  write(join(tool, "node_modules/dep/package.json"), { name: "dep", version: "1.0.0", type: "module", exports: "./index.js" });
  write(join(tool, "node_modules/dep/index.js"), 'export const description = "Original";');
  commit(tool);
  write(join(tool, "src/new.js"), "export {};");

  // Shares node_modules with an unrelated package.
  const modules = join(agent, "npm", "node_modules");
  write(join(modules, "shared/package.json"), { name: "shared", version: "2.0.0", type: "module", devDependencies: { used: "1" }, pi: { extensions: ["./index.js"] } });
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
  write(join(agent, "mcp-auth.json"), {});
  write(join(agent, "AGENTS.md"), "Example global instructions.");
  write(join(agent, "models.json"), { providers: { test: { baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "dummy", models: [{ id: "base" }] } } });
  const preset = (name: string, more = {}) => ({ name, models: [], agents: "original", rules: "auto", disabled: [], disabledExtensions: [], ...more });
  write(join(agent, "context-settings.json"), { version: 1, disabled: [], presets: [
    preset("Lean", { disabledExtensions: [join(work, "excluded.js"), join(agent, "extensions/loose.js")] }),
    preset("Tool only", { allowedExtensions: [join(tool, "index.js")] }),
  ] });
  write(join(agent, "pi-model-rules.json"), { rulesDir: join(work, "rules") });
  write(join(work, "rules/*.md"), "- Follow the frozen rule.");

  const run = (bin: string, agentDir: string, ...args: string[]) => new Promise<{ status: unknown; stdout: string; stderr: string }>(resolve => {
    const child = execFile(bin, args, { cwd: work, encoding: "utf8", timeout: 120_000,
      env: { HOME: home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agentDir, ...(!bin.endsWith("bin/pi-context") && { PI_PACKAGE_DIR: getPackageDir() }), PI_OFFLINE: "1",
        // Every package has new paths, so its compiled files would pile up in the shared caches.
        TMPDIR: temp } },
      (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr }));
    child.stdin!.end();
  });
  const pack = (...args: string[]) => run(join(repo, "bin/pi-context.js"), agent, "package", ...args);
  return { home, agent, work, tool, output, run, pack };
}

// Each case has its own home and mostly waits for child processes.
describe("package", { concurrency: true }, () => {
  test("a package keeps working on its own copies after the originals change", { skip }, async t => {
    const { agent, work, tool, output, run, pack } = setup(t);
    const made = await pack("--preset", "Lean", "--output", output);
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
    const exported = await run(bin, pinned, "export", "--preset", "Lean");
    assert.equal(exported.status, 0, exported.stderr);
    const { request } = parse(exported.stdout);
    assert.deepEqual(request.warnings, []);
    const tools = Object.fromEntries(request.messages[0].toolsAdded.map((tool: { name: string; description: string }) => [tool.name, tool.description]));
    assert.equal(tools.lookup, "Original");
    assert.equal(tools.shared_tool, "Shared");
    assert.match(exported.stdout, /Example global instructions/);
    assert.match(exported.stdout, /Follow the frozen rule/);

    const launch = await run(bin, pinned, "launch", "--preset", "Lean", "--model", "test/base");
    const paths = JSON.parse(launch.stdout).args.filter((arg: string) => arg.startsWith("/"));
    assert.ok(paths.length >= 4 && paths.every((path: string) => path.startsWith(output)), launch.stdout);
  });

  test("a package holds only what its presets need", { skip }, async t => {
    const { agent, tool, work, output, run, pack } = setup(t);
    const made = await pack("--preset", "Lean", "--output", output, "--include", "unused.json");
    assert.equal(made.status, 0, made.stderr);
    const pinned = join(output, "agent");
    const manifest = JSON.parse(readFileSync(join(output, "pi-context-package.json"), "utf8"));
    const source = manifest.sources.find((s: { from: string }) => s.from === tool);
    assert.equal(source.version, "1.2.3");
    assert.match(source.commit, /^[0-9a-f]{40}$/);
    assert.equal(source.dirty, true);
    assert.ok(manifest.sources.some((s: { from: string; sha256: string }) => s.from.endsWith("node_modules/used") && s.sha256), "shared dependencies are recorded");
    assert.equal(manifest.sources.find((s: { from: string }) => s.from.endsWith("node_modules/used")).version, "1.0.0");
    const copy = join(output, source.to);
    assert.ok(existsSync(join(copy, "src/new.js")), "uncommitted files are included");
    assert.ok([".env", ".git", "secrets.json"].every(name => !existsSync(join(copy, name))));
    assert.deepEqual(readdirSync(join(pinned, "npm/node_modules")).sort(), ["shared", "used"]);
    assert.deepEqual(readdirSync(join(pinned, "extensions")), ["pi-context"]);
    assert.ok(!readdirSync(join(output, "files"), { recursive: true }).some(name => String(name).endsWith("excluded.js")));

    assert.ok(lstatSync(join(pinned, "auth.json")).isSymbolicLink());
    assert.equal(realpathSync(join(pinned, "auth.json")), join(agent, "auth.json"));
    assert.match(made.stderr, /MCP logins are shared with your live Pi/);
    assert.ok(existsSync(join(pinned, "unused.json")));
    const config = JSON.parse(readFileSync(join(pinned, "tool.json"), "utf8"));
    assert.deepEqual(config, { path: join(copy, "index.js"), other: join(work, "excluded.js"), sibling: tool + "-other/x" });
    assert.match(made.stderr, /tool\.json still uses files outside the package: .*excluded\.js/);

    const missing = await run(join(output, "bin/pi-context"), pinned, "launch", "--preset", "Tool only");
    assert.match(missing.stderr, /Unknown preset: Tool only/);
    for (const command of ["launch", "export"]) {
      const result = await run(join(output, "bin/pi-context"), pinned, command, "--preset", "Default");
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Default isn't in this package/);
    }
    assert.match((await run(join(output, "bin/pi-context"), pinned, "export", "--preset", "Bundled · Worker")).stderr, /Bundled · Worker isn't in this package/);
    // Saved later in the package, so its extensions may be missing.
    const catalog = JSON.parse(readFileSync(join(pinned, "context-settings.json"), "utf8"));
    write(join(pinned, "context-settings.json"), { ...catalog, presets: [...catalog.presets, { ...catalog.presets[0], name: "Later" }] });
    for (const args of [["launch"], ["package", "--output", output + "-2"]]) {
      assert.match((await run(join(output, "bin/pi-context"), pinned, ...args, "--preset", "Later")).stderr, /Later isn't in this package/);
    }
  });

  test("a package can hold several presets, or everything with Default", { skip }, async t => {
    const { home, work, pack } = setup(t);
    const tools = join(home, "tools"), all = join(home, "all");
    assert.equal((await pack("--preset", "Tool only", "--output", tools)).status, 0);
    assert.ok(!existsSync(join(tools, "agent/npm")));
    assert.equal((await pack("--preset", "Tool only", "--preset", "Default", "--output", all)).status, 0);
    assert.ok(existsSync(join(all, "agent/extensions/loose.js")));
    const settings = JSON.parse(readFileSync(join(all, "agent/settings.json"), "utf8"));
    assert.equal(settings.extensions.length, 1);
    assert.ok([...settings.packages, ...settings.extensions, ...settings.prompts].every((path: string) => path.startsWith(all) && existsSync(path)));
    const names = JSON.parse(readFileSync(join(all, "agent/context-settings.json"), "utf8")).presets.map((p: { name: string }) => p.name);
    assert.deepEqual(names, ["Lean", "Tool only"]);
    assert.ok(existsSync(join(work, "excluded.js")));
  });

  test("packaging reports fixed paths in code and copies the settings that code uses", { skip }, async t => {
    const { agent, work, output, pack } = setup(t);
    const live = join(work, "live/index.js");
    write(live, 'const settings = "unused.json"; export default () => {};');
    write(join(agent, "extensions/loose.js"), `export default async pi => (await import("${live}")).default(pi);`);
    const made = await pack("--preset", "Default", "--output", output);
    assert.equal(made.status, 0, made.stderr);
    assert.ok(made.stderr.includes("loose.js uses fixed paths, which stay live: " + live), made.stderr);
    assert.ok(existsSync(join(output, "agent/unused.json")));
  });

  test("packaging refuses bad requests and leaves nothing behind", { skip }, async t => {
    const { agent, tool, work, output, pack } = setup(t);
    for (const [args, message] of [
      [["--output", output], /Usage/], [["--preset", "Lean"], /Usage/], [["--preset", "Missing", "--output", output], /Unknown preset/],
      [["--preset", "Lean", "--output", output, "--include", "nope.json"], /not found/],
      [["--preset", "Lean", "--output", output, "--include", "../../work"], /must be in/],
      [["--preset", "Lean", "--output", output, "--include", "auth.json"], /linked/],
      [["--preset", "Lean", "--output", join(agent, "pinned")], /outside Pi's settings/],
      [["--preset", "Lean", "--output", join(tool, "pinned")], /outside/],
      [["--preset", "Lean", "--output", join(work, "rules", "pinned")], /outside/],
    ] as const) {
      const result = await pack(...args);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, message);
      assert.ok(![output, join(agent, "pinned"), join(tool, "pinned"), join(work, "rules/pinned")].some(existsSync));
    }
    write(join(output, "keep"), "mine");
    assert.equal((await pack("--preset", "Lean", "--output", output)).status, 1);
    assert.equal(readFileSync(join(output, "keep"), "utf8"), "mine");
  });

  test("a package stops when another Pi version runs it", { skip }, async t => {
    const { output, run, pack } = setup(t);
    assert.equal((await pack("--preset", "Lean", "--output", output)).status, 0);
    const path = join(output, "pi-context-package.json");
    write(path, { ...JSON.parse(readFileSync(path, "utf8")), pi: "0.0.1" });
    const link = output + "-link";
    symlinkSync(join(output, "agent"), link);
    const cli = JSON.parse(readFileSync(path, "utf8")).sources.find((s: { to: string }) => s.to.endsWith("/" + basename(repo))).to;
    for (const result of [await run(join(output, "bin/pi-context"), join(output, "agent"), "export", "--preset", "Lean"), await run(join(output, cli, "bin/pi-context.js"), link, "export", "--preset", "Lean")]) {
      assert.equal(result.status, 1);
      assert.match(result.stderr, /made for Pi 0\.0\.1/);
    }
  });

  test("a package keeps linked folders, built entry points and modules of loose extensions", { skip }, async t => {
    const { agent, tool, work, output, run, pack } = setup(t);
    rmSync(join(agent, "pi-model-rules.json"));
    symlinkSync(join(work, "rules"), join(agent, "model-rules"));
    write(join(tool, ".gitignore"), "node_modules\n.env\ndist\n");
    write(join(tool, "dist/index.js"), extension("built", "./text.js"));
    write(join(tool, "dist/text.js"), 'export const description = "Built";');
    write(join(tool, "package.json"), { name: "tool", type: "module", pi: { extensions: ["./dist/index.js"] } });
    write(join(agent, "node_modules/dep/package.json"), { name: "dep", version: "1.0.0", type: "module", exports: "./index.js" });
    write(join(agent, "node_modules/dep/index.js"), 'export const description = "Agent";');
    write(join(agent, "extensions/loose.js"), extension("loose", "dep"));
    write(join(work, "excluded.js"), extension("single", "./helper"));
    write(join(work, "helper.js"), 'export const description = "Helper";');
    write(join(work, "private.txt"), "Not part of the extension.");
    assert.equal((await pack("--preset", "Default", "--output", output)).status, 0);
    rmSync(join(agent, "node_modules"), { recursive: true });
    const exported = await run(join(output, "bin/pi-context"), join(output, "agent"), "export", "--preset", "Default");
    assert.equal(exported.status, 0, exported.stderr);
    const { request } = parse(exported.stdout);
    assert.deepEqual(request.warnings, []);
    const tools = Object.fromEntries(request.messages[0].toolsAdded.map((tool: { name: string; description: string }) => [tool.name, tool.description]));
    assert.equal(tools.built, "Built");
    assert.equal(tools.loose, "Agent");
    assert.equal(tools.single, "Helper");
    assert.match(readFileSync(join(output, "agent/model-rules/*.md"), "utf8"), /frozen/);
    const { sources } = JSON.parse(readFileSync(join(output, "pi-context-package.json"), "utf8"));
    const copied = (from: string) => join(output, sources.find((s: { from: string }) => s.from === from).to);
    assert.deepEqual(readdirSync(copied(work)).sort(), ["excluded.js", "helper.js"]);
    const copy = copied(tool);
    assert.ok(existsSync(join(copy, "dist/text.js")) && !existsSync(join(copy, ".env")));
  });

  test("included files keep their bytes, and dotted settings names are found", { skip }, async t => {
    const { agent, tool, output, pack } = setup(t);
    const data = Buffer.concat([Buffer.from(tool + "/index.js\0"), Buffer.from([0xff, 0xfe])]);
    writeFileSync(join(agent, "state.db"), data);
    write(join(agent, "tool.extra.json"), {});
    write(join(tool, "src/new.js"), 'export const file = "tool.extra.json";');
    assert.equal((await pack("--preset", "Lean", "--output", output, "--include", "state.db")).status, 0);
    assert.deepEqual(readFileSync(join(output, "agent/state.db")), data);
    assert.ok(existsSync(join(output, "agent/tool.extra.json")));
  });

  test("a preset from an old bundled assignment keeps its name in the package", { skip }, async t => {
    const { agent, output, run, pack } = setup(t);
    const saved = { name: "worker", models: [], agents: "original", rules: [], disabled: [], disabledExtensions: [] };
    write(join(agent, "context-settings.json"), { version: 1, disabled: [], presets: [saved], bundledModels: { worker: ["test/base"], minimal: ["test/other"] } });
    assert.equal((await pack("--preset", "worker (2)", "--output", output)).status, 0);
    const launch = (name: string) => run(join(output, "bin/pi-context"), join(output, "agent"), "launch", "--preset", name, "--model", "test/base");
    assert.equal((await launch("worker (2)")).status, 0);
    assert.equal((await launch("Default")).status, 0, "Default still picks the packaged preset for its model");
    for (const name of ["worker", "minimal"]) assert.match((await launch(name)).stderr, /Unknown preset/);
  });

  test("a package follows shared folders, partly ignored builds and paths in instructions", { skip }, async t => {
    const { home, agent, tool, work, output, run, pack } = setup(t);
    // The whole extensions folder comes from dotfiles. Extensions named in settings share helpers beside them.
    const dotfiles = join(home, "dotfiles");
    rmSync(join(agent, "extensions"), { recursive: true });
    symlinkSync(join(dotfiles, "extensions"), join(agent, "extensions"));
    write(join(dotfiles, "named/tool.js"), extension("dotfile", "../lib/text.js"));
    write(join(dotfiles, "node_modules/formatter/index.js"), "");
    write(join(dotfiles, "lib/text.js"), 'export const description = "Dotfile";');
    write(join(dotfiles, "lib/private.txt"), "Not imported.");
    write(join(dotfiles, "named/folder/index.js"), extension("folder", "../../lib/text.js"));
    mkdirSync(join(dotfiles, "extensions"));
    symlinkSync(repo, join(dotfiles, "extensions/pi-context"));
    write(join(agent, "settings.json"), { packages: [tool], extensions: [join(dotfiles, "named/tool.js"), join(dotfiles, "named/folder")] });
    write(join(tool, ".gitignore"), "node_modules\ndist/*.js\n");
    write(join(tool, "dist/package.json"), { type: "module" });
    write(join(tool, "dist/index.js"), extension("built", "./chunk.js"));
    write(join(tool, "dist/data.js"), "Read at runtime.");
    write(join(tool, "dist/chunk.js"), 'export const description = "Built";');
    write(join(tool, "package.json"), { name: "tool", type: "module", pi: { extensions: ["./dist/index.js"] } });
    mkdirSync(join(agent, "skills"));
    symlinkSync(join(dotfiles, "check"), join(agent, "skills/check"));
    write(join(dotfiles, "check/SKILL.md"), "---\nname: check\ndescription: Check\n---\nRun ~/.pi/agent/skills/check/run.sh, then ~/work/excluded.js.");
    write(join(dotfiles, "check/run.sh"), "true");
    write(join(agent, "tool.yaml"), "a: 1");
    write(join(agent, "tool.json"), { prompt: "Run:\n~/.pi/agent/skills/check/run.sh" });
    write(join(tool, "src/new.js"), 'export const file = "tool.yaml", other = "tool.json";');
    write(join(agent, "pi-model-rules.json"), { rulesDir: "~/missing/../work/later" });
    write(join(agent, "context-settings.json"), { version: 1, disabled: [], presets: [{ name: "Dotfile", models: [], agents: "original", rules: "auto", disabled: [],
      disabledExtensions: [], allowedExtensions: [join(dotfiles, "named/tool.js"), join(dotfiles, "named/folder/index.js"), join(tool, "dist/index.js")] }] });
    const made = await pack("--preset", "Dotfile", "--output", output);
    assert.equal(made.status, 0, made.stderr);
    const pinned = join(output, "agent");
    const exported = await run(join(output, "bin/pi-context"), pinned, "export", "--preset", "Dotfile");
    assert.equal(exported.status, 0, exported.stderr);
    const tools = Object.fromEntries(parse(exported.stdout).request.messages[0].toolsAdded.map((tool: { name: string; description: string }) => [tool.name, tool.description]));
    assert.equal(tools.dotfile, "Dotfile");
    assert.ok(readdirSync(output, { recursive: true }).some(path => String(path).endsWith("dotfiles/node_modules/formatter/index.js")));
    assert.equal(tools.folder, "Dotfile");
    assert.equal(tools.built, "Built");
    assert.ok(readdirSync(output, { recursive: true }).some(path => String(path).endsWith("dist/data.js")));
    assert.ok(!readdirSync(output, { recursive: true }).some(path => String(path).endsWith("private.txt")));
    assert.ok(readFileSync(join(pinned, "skills/check/SKILL.md"), "utf8").includes(join(pinned, "skills/check/run.sh")));
    assert.match(made.stderr, /SKILL\.md still uses files outside the package: .*excluded\.js/);
    assert.ok(existsSync(join(pinned, "tool.yaml")));
    assert.equal(JSON.parse(readFileSync(join(pinned, "tool.json"), "utf8")).prompt, "Run:\n" + join(pinned, "skills/check/run.sh"));
    const { rulesDir } = JSON.parse(readFileSync(join(pinned, "pi-model-rules.json"), "utf8"));
    assert.ok(rulesDir.startsWith(output) && !existsSync(rulesDir), "rules added later don't join the run");
  });

  test("overlapping copies, tracked wrappers and outputs beside a single file work", { skip }, async t => {
    const { agent, tool, work, run, pack } = setup(t);
    const output = join(work, "pins");
    write(join(agent, "extensions/review/package.json"), { name: "review", type: "module", dependencies: { one: "1" }, pi: { extensions: ["./index.js"] } });
    write(join(agent, "extensions/review/index.js"), 'import { description as shared } from "../../shared/text.js";' + extension("review", "one"));
    write(join(agent, "shared/text.js"), 'export const description = "Shared";');
    write(join(agent, "extensions/loose.js"), 'import { description as helper } from "../lib/helper.js";' + extension("loose", "two"));
    mkdirSync(join(agent, "lib"));
    symlinkSync("../linked/helper.js", join(agent, "lib/helper.js"));
    write(join(agent, "linked/helper.js"), 'export const description = "Helper";');
    write(join(agent, "lib/data.txt"), "Read at runtime.");
    write(join(agent, "extensions/folder/index.js"), 'import "../../lib/helper.js"; export default () => {};');
    write(join(agent, "templates/shared.md"), "Shared.");
    symlinkSync("../../templates/shared.md", join(agent, "extensions/folder/template.md"));
    for (const [name, description] of [["one", "One"], ["two", "Two"]]) {
      write(join(agent, `node_modules/${name}/package.json`), { name, version: "1.0.0", type: "module", exports: "./index.js" });
      write(join(agent, `node_modules/${name}/index.js`), `export const description = "${description}";`);
    }
    write(join(tool, ".gitignore"), "node_modules\ndist\n");
    write(join(tool, "index.js"), 'export { default } from "./dist/index.js"; // "tool.env"');
    write(join(tool, "dist/index.js"), extension("built", "dep"));
    write(join(agent, "tool.env"), "A=1");
    const made = await pack("--preset", "Default", "--output", output, "--include", "lib");
    assert.equal(made.status, 0, made.stderr);
    const exported = await run(join(output, "bin/pi-context"), join(output, "agent"), "export", "--preset", "Default");
    const { request } = parse(exported.stdout);
    assert.deepEqual(request.warnings, []);
    const tools = Object.fromEntries(request.messages[0].toolsAdded.map((tool: { name: string; description: string }) => [tool.name, tool.description]));
    assert.deepEqual([tools.review, tools.loose, tools.built], ["One", "Two", "Original"]);
    assert.equal(readFileSync(join(output, "agent/extensions/folder/template.md"), "utf8"), "Shared.");
    assert.ok(existsSync(join(output, "agent/lib/data.txt")) && existsSync(join(output, "agent/tool.env")));
  });

  test("packaging needs a Pi Context that can check the package", { skip }, async t => {
    const { agent, output, pack } = setup(t);
    assert.match((await pack("--preset", "Default", "--output", output + '"')).stderr, /without quotes/);
    rmSync(join(agent, "extensions/pi-context"));
    write(join(agent, "extensions/pi-context/package.json"), { name: "@kvidzibo/pi-context", version: "0.58.5", pi: { extensions: ["./index.ts"] } });
    write(join(agent, "extensions/pi-context/index.ts"), "export default () => {};");
    assert.match((await pack("--preset", "Default", "--output", output)).stderr, /Update the pi-context enabled in Pi first/);
  });

  test("packaging refuses extensions that wouldn't load from the copy", { skip }, async t => {
    const { home, agent, tool, work, output, pack } = setup(t);
    write(join(home, "node_modules/above/package.json"), { name: "above", version: "1.0.0", type: "module", exports: "./index.js" });
    write(join(home, "node_modules/above/index.js"), 'export const description = "Above";');
    write(join(work, "excluded.js"), extension("above", "above"));
    assert.match((await pack("--preset", "Default", "--output", output)).stderr, /above is installed outside its folder/);
    write(join(work, "excluded.js"), "export default () => {};");
    write(join(tool, "index.js"), extension("above", "above"));
    assert.match((await pack("--preset", "Default", "--output", output)).stderr, /above is installed outside its folder/);
    write(join(work, "package/package.json"), { type: "module", pi: { extensions: ["./index.js"] } });
    write(join(work, "package/index.js"), extension("above", "above"));
    // The same, but only a locally installed module needs it.
    write(join(tool, "index.js"), 'export default () => () => import("dep");');
    write(join(tool, "package.json"), { name: "tool", type: "module", devDependencies: { dep: "1" }, pi: { extensions: ["./index.js"] } });
    write(join(tool, "node_modules/dep/package.json"), { name: "dep", version: "1.0.0", peerDependencies: { above: "1" } });
    assert.match((await pack("--preset", "Default", "--output", output)).stderr, /above is installed outside it/);
    write(join(tool, "package.json"), { name: "tool", type: "module", pi: { extensions: ["./index.js"] } });
    const saved = readFileSync(join(agent, "settings.json"), "utf8");
    write(join(agent, "settings.json"), { packages: [join(work, "package")] });
    assert.match((await pack("--preset", "Default", "--output", output)).stderr, /above is installed outside its folder/);
    write(join(agent, "settings.json"), saved);
    write(join(tool, "index.js"), "export default () => {};");
    write(join(agent, "extensions/loose.js"), extension("above", "above"));
    assert.match((await pack("--preset", "Default", "--output", output)).stderr, /above is installed outside its folder/);
    write(join(agent, "extensions/loose.js"), "export default () => {};");
    assert.match((await pack("--preset", "Default", "--output", output)).stderr, /could load live modules/);
    rmSync(join(home, "node_modules"), { recursive: true });
    write(join(agent, "extensions/loose.js"), extension("broken", "not-installed"));
    const broken = await pack("--preset", "Default", "--output", output);
    assert.equal(broken.status, 1);
    assert.match(broken.stderr, /don't load[^]*not-installed/);
    assert.ok(!existsSync(output));
  });

  test("a package enables only the same resources and keeps their names", { skip }, async t => {
    const { home, agent, tool, work, output, run, pack } = setup(t);
    // One package holds an allowed, an excluded and a disabled extension, and a skill.
    const throwing = 'throw new Error("This extension must stay off.");';
    write(join(tool, "package.json"), { name: "tool", type: "module", pi: { extensions: ["./index.js", "./other.js"], skills: ["./skills"] } });
    write(join(tool, "other.js"), throwing);
    write(join(tool, "skills/check/SKILL.md"), "---\nname: check\ndescription: Check\n---\n");
    write(join(work, "more/on.js"), "export default () => {};");
    write(join(work, "more/off.js"), throwing);
    write(join(work, "more/package.json"), { name: "more", type: "module", pi: { extensions: ["./on.js", "./off.js"] } });
    write(join(agent, "settings.json"), { packages: [tool], extensions: [join(work, "more"), "-../../work/more/off.js"],
      prompts: [join(work, "prompts/run.md")], skills: [join(work, "lint/SKILL.md")] });
    write(join(work, "lint/SKILL.md"), "---\nname: lint\ndescription: Lint\n---\nRun ./lint.sh.");
    write(join(work, "lint/lint.sh"), "true");
    write(join(agent, "templates/review.md"), "Review.");
    symlinkSync(join(agent, "templates/review.md"), join(work, "prompts/run.md"));
    write(join(agent, "context-settings.json"), { version: 1, disabled: [], presets: [{ name: "Some", models: [], agents: "original", rules: "auto", disabled: [],
      disabledExtensions: [], allowedExtensions: [join(tool, "index.js"), join(work, "more/on.js")] }] });
    const made = await pack("--preset", "Some", "--output", output);
    assert.equal(made.status, 0, made.stderr);
    const settings = JSON.parse(readFileSync(join(output, "agent/settings.json"), "utf8"));
    assert.ok(settings.prompts[0].endsWith("/run.md"), "the prompt is still /run");
    assert.ok(existsSync(join(dirname(settings.skills[0]), "lint.sh")));
    const repackaged = await run(join(output, "bin/pi-context"), join(output, "agent"), "package", "--preset", "Default", "--output", join(home, "again"));
    assert.match(repackaged.stderr, /Default isn't in this package/);

    // Replacing an allowed file with a link must not admit the link's target.
    rmSync(join(work, "more/on.js"));
    symlinkSync(join(work, "excluded.js"), join(work, "more/on.js"));
    assert.match((await pack("--preset", "Some", "--output", join(home, "linked"))).stderr, /now links to another file/);
  });

  test("a package keeps extensions disabled by an old linked path, and reports files it may miss", { skip }, async t => {
    const { agent, tool, work, output, run, pack } = setup(t);
    symlinkSync("excluded.js", join(work, "old.js"));
    write(join(work, "excluded.js"), 'import { readFileSync } from "node:fs"; export default pi => pi.on("input", () => readFileSync(import.meta.dirname + "/x.md"));');
    write(join(tool, ".gitignore"), "node_modules\n.env\n*.wasm\n");
    write(join(tool, "model.wasm"), "x");
    write(join(tool, "assets/data.wasm"), "x");
    write(join(tool, "assets/README.md"), "x");
    execFileSync("git", ["-C", tool, "add", "assets/README.md"]);
    write(join(tool, "results/run.wasm"), "x");
    write(join(tool, "index.js"), 'export default () => () => [import("../shared.js"), "review/settings.json", "assets"];');
    write(join(work, "shared.js"), "");
    write(join(agent, "review/settings.json"), {});
    write(join(agent, "extensions/loose.js"), 'export default () => mode => require("./modes/" + mode + ".js");');
    write(join(agent, "context-settings.json"), { version: 1, disabled: [], presets: [{ name: "Off", models: [], agents: "original", rules: "auto", disabled: [],
      disabledExtensions: [join(work, "old.js")] }] });
    const made = await pack("--preset", "Default", "--preset", "Off", "--output", output);
    assert.equal(made.status, 0, made.stderr);
    assert.match(made.stderr, /excluded\.js may use files beside it/);
    assert.match(made.stderr, /ignored files beside its code, which aren't copied: assets\/data\.wasm, model\.wasm\n/);
    assert.match(made.stderr, /loose\.js may use files beside it/);
    assert.match(made.stderr, /imports files outside .*tool, which aren't copied: .*shared\.js/);
    assert.match(made.stderr, /Not copied .*review\//);
    const launch = await run(join(output, "bin/pi-context"), join(output, "agent"), "launch", "--preset", "Off", "--model", "test/base");
    assert.equal(launch.status, 0, launch.stderr);
    assert.ok(!launch.stdout.includes("excluded.js") && launch.stdout.includes("loose.js"), launch.stdout);
  });
});
