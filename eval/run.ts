// See README.md. "live" uses real model quota. The other modes are offline.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { cases, prepare, repo, show, type Case } from "./cases.ts";
import { measure, type Entry } from "./measure.ts";

const astra = { model: "openai-codex/gpt-6.3-astra", thinking: "medium" };
const system = "Work only in the current project. Do not commit, install, access the network or change settings. " +
  "Dependencies are installed. Use targeted tests, not the full suite. Keep the final answer concise.";
const deps = realpathSync(join(repo, "node_modules"));
const agent = join(homedir(), ".pi/agent");
const read = (path: string) => readFileSync(path, "utf8");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1e8 });

function save(file: string, data: unknown) {
  writeFileSync(file + ".tmp", JSON.stringify(data, null, 2) + "\n");
  renameSync(file + ".tmp", file);
}

function box(work: string, extra: string[], command: string[]) {
  const mounts = ["/usr", "/etc/ssl/certs", "/etc/resolv.conf", "/etc/nsswitch.conf", "/etc/hosts", "/etc/passwd", "/etc/group"];
  return ["--die-with-parent", "--unshare-pid", "--unshare-ipc", "--new-session", "--clearenv",
    ...mounts.flatMap(path => ["--ro-bind", path, path]),
    ...["bin", "lib", "lib64"].flatMap(path => ["--symlink", "usr/" + path, "/" + path]),
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/run",
    "--ro-bind", realpathSync(process.execPath), "/local/node", "--bind", work, "/work", "--ro-bind", deps, "/work/node_modules",
    "--setenv", "PATH", "/local:/usr/bin:/bin", "--setenv", "HOME", "/home/eval", "--setenv", "LANG", "C.UTF-8",
    "--chdir", "/work", ...extra, ...command];
}

// Model-written code runs here, so keep it offline and away from the real home.
// Only its src/ is used: tests and settings come from the fix.
function passes(c: Case, work: string) {
  const dir = mkdtempSync(join(tmpdir(), "pi-context-grade-"));
  try {
    prepare(c, dir);
    rmSync(join(dir, "src"), { recursive: true });
    // The model may have removed src.
    if (spawnSync("cp", ["-r", "--no-dereference", join(work, "src"), join(dir, "src")]).status !== 0) return false;
    const { status, error } = spawnSync("bwrap", box(dir, ["--unshare-net", "--dir", "/home/eval"],
      ["node", "node_modules/tsx/dist/cli.mjs", "--test", ...c.tests!.map(name => `tests/${name}.test.ts`)]),
    { timeout: 180_000, killSignal: "SIGKILL", maxBuffer: 1e8 });
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new Error("bwrap is not installed.");
    return status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Never run Git on a finished project: its config is model-written and can run commands.
function changed(c: Case, work: string) {
  const dir = mkdtempSync(join(tmpdir(), "pi-context-original-"));
  try {
    prepare(c, dir);
    // Fixes may change anything but the tests.
    const part = c.tests ? "tests" : "";
    return spawnSync("diff", ["-rq", "--no-dereference", "-x", ".git", "-x", "node_modules", join(dir, part), join(work, part)]).status !== 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fixtures() {
  const dir = mkdtempSync(join(tmpdir(), "pi-context-fixtures-"));
  try {
    for (const [name, c] of Object.entries(cases)) {
      const work = join(dir, name);
      prepare(c, work);
      let ok = !changed(c, work) && (c.tests ? !passes(c, work) : !c.grade!("") && c.grade!(JSON.stringify(c.expected!())));
      if (c.tests) {
        for (const path of git(repo, "diff", "--name-only", c.commit, c.fix!, "--", "src").trim().split("\n")) writeFileSync(join(work, path), show(c.fix!, path));
        ok &&= passes(c, work);
      }
      console.log(name, ok ? "ok" : "BROKEN");
      if (!ok) process.exitCode = 1;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Setup { extension: string; pi: string; model: string; thinking: string; harness: string; limits: number[] }
interface Run { case: string; rep: number; limit: number; status: number | null; seconds: number }

function transcript(root: string): Entry[] {
  return globSync("home/.pi/agent/sessions/*/*.jsonl", { cwd: root }).flatMap(name =>
    read(join(root, name)).trim().split("\n").flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }));
}

async function session(root: string, extension: string, setup: Setup, limit: number, prompt: string, provider?: object) {
  const work = join(root, "work"), home = join(root, "home"), config = join(home, ".pi/agent");
  mkdirSync(config, { recursive: true });
  // The only difference between sessions of a case is the limit.
  save(join(config, "context-settings.json"), { version: 1, disabled: [], presets: [
    { name: "Eval", models: [setup.model], link: { bundle: "minimal", approved: [], overrides: [{ kind: "codemode", value: limit }] } }] });
  if (provider) save(join(config, "models.json"), provider);
  const child = spawn("bwrap", box(work, [
    "--setenv", "PI_SKIP_VERSION_CHECK", "1", "--bind", home, "/home/eval",
    ...provider ? [] : ["--ro-bind", join(agent, "auth.json"), "/home/eval/.pi/agent/auth.json"],
    "--ro-bind", join(agent, "bin/rg"), "/local/rg", "--ro-bind", join(agent, "install/releases", setup.pi), "/pi",
    "--ro-bind", extension, "/extension", "--ro-bind", deps, "/extension/node_modules",
  ], ["node", "/pi/node_modules/.bin/pi", "--print", "--no-approve", "--no-context-files", "--no-extensions", "-e", "/extension/index.ts",
    "-e", "builtin:codemode", "--tools", "+codemode",
    "--model", setup.model, "--thinking", setup.thinking, "--append-system-prompt", system, prompt]),
  { stdio: ["ignore", "pipe", "pipe"], timeout: 15 * 60_000, killSignal: "SIGKILL" });
  let answer = "", errors = "";
  child.stdout.on("data", chunk => { answer += chunk; });
  child.stderr.on("data", chunk => { errors += chunk; });
  const start = Date.now();
  const status = await new Promise<number | null>((done, fail) => child.on("error", fail).on("close", done));
  writeFileSync(join(root, "answer.txt"), answer);
  writeFileSync(join(root, "errors.log"), errors);
  return { status, seconds: Math.round((Date.now() - start) / 1000) };
}

function currentSetup(ref: string, limits: number[]): Setup {
  const harness = createHash("sha256");
  for (const file of ["eval/cases.ts", "eval/measure.ts", "eval/run.ts", "package-lock.json"]) harness.update(read(join(repo, file)));
  const pi = readdirSync(join(agent, "install/releases")).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1)!;
  return { extension: git(repo, "rev-parse", ref + "^{commit}").trim(), pi, ...astra, harness: harness.digest("hex"), limits };
}

function unpackExtension(out: string, commit: string) {
  const dir = join(out, "extension");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  execFileSync("tar", ["-xf", "-"], { cwd: dir,
    input: execFileSync("git", ["archive", commit, "index.ts", "src", "presets", "instructions", "package.json"], { cwd: repo, maxBuffer: 1e8 }) });
  return dir;
}

// Real Pi and extension with a scripted local model: does each limit reach Codemode?
async function dry(limits: number[], ref: string) {
  const out = mkdtempSync(join(tmpdir(), "pi-context-dry-"));
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const done = JSON.parse(body).messages.some((message: { role: string }) => message.role === "tool");
    const delta = done ? { content: "done" } : { tool_calls: [{ index: 0, id: "call", type: "function",
      function: { name: "codemode", arguments: JSON.stringify({ code: 'text("word ".repeat(20000));' }) } }] };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ id: "x", choices: [{ index: 0, delta, finish_reason: done ? "stop" : "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
  }).listen(0, "127.0.0.1");
  try {
    await new Promise(ready => server.once("listening", ready));
    const extension = unpackExtension(out, currentSetup(ref, limits).extension);
    const setup = { ...currentSetup(ref, limits), model: "stub/stub", thinking: "off" };
    for (const limit of limits) {
      const root = join(out, String(limit));
      prepare(cases.trace, join(root, "work"));
      await session(root, extension, setup, limit, "Go", { providers: { stub: { api: "openai-completions", apiKey: "none",
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, models: [{ id: "stub" }] } } });
      const entries = transcript(root), result = entries.find(entry => entry.message?.role === "toolResult")?.message;
      const size = Array.isArray(result?.content) ? result.content.reduce((sum, block) => sum + (block.text?.length ?? 0), 0) / 4 : 0;
      const ok = measure(entries).cut === 1 && Math.abs(size - limit) < limit * 0.15;
      console.log(`${limit}: ${Math.round(size)} tokens shown`, ok ? "ok" : "BROKEN\n" + read(join(root, "errors.log")));
      if (!ok) process.exitCode = 1;
    }
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
}

const spent = (out: string) => globSync("runs/*", { cwd: out }).reduce((sum, name) => sum + measure(transcript(join(out, name))).cost, 0);

async function live(out: string, limits: number[], names: string[], reps: number, cap: number, ref: string) {
  const file = join(out, "setup.json");
  if (!existsSync(file)) {
    if (readdirSync(out).length) throw new Error(out + " is not empty. Choose another --out.");
    save(file, currentSetup(ref, limits));
  }
  const setup: Setup = JSON.parse(read(file));
  if (!isDeepStrictEqual(setup, currentSetup(setup.extension, limits))) throw new Error("Pi, the eval or its limits changed since this run started. Choose another --out.");
  const extension = unpackExtension(out, setup.extension);
  const groups = Array.from({ length: reps }, (_, i) => i + 1).flatMap(rep => names.map(name => ({ name, rep })));
  // All limits run side by side, so provider load affects each the same.
  const lane = async () => {
    for (let group = groups.shift(); group; group = groups.shift()) {
      const { name, rep } = group, cost = spent(out);
      if (cost >= cap) {
        console.log(`Stopped at $${cost.toFixed(2)}. Rerun with a higher --cap to continue.`);
        groups.length = 0;
        return;
      }
      await Promise.all(limits.map(async limit => {
        const root = join(out, "runs", [name, rep, limit].join("-"));
        if (existsSync(join(root, "run.json"))) return;
        // Keep an interrupted session: its cost still counts toward the cap.
        if (existsSync(root)) renameSync(root, `${root}-interrupted-${Date.now()}`);
        prepare(cases[name], join(root, "work"));
        const result = await session(root, extension, setup, limit, cases[name].prompt);
        // Not the model's fault, such as a rate limit: leave it to be run again. A timeout has no status and counts.
        if (result.status !== null && (result.status !== 0 || measure(transcript(root)).failed)) {
          console.log(`${name} ${rep} ${limit} failed, so no more sessions start. See ${root}/errors.log, then rerun to continue.`);
          groups.length = 0;
          process.exitCode = 1;
          return;
        }
        save(join(root, "run.json"), { case: name, rep, limit, ...result } satisfies Run);
        console.log(name, rep, limit, "exit", result.status, result.seconds + "s");
      }));
    }
  };
  await Promise.all([lane(), lane()]);
}

function score(out: string) {
  const setup: Setup = JSON.parse(read(join(out, "setup.json")));
  if (setup.harness !== currentSetup(setup.extension, setup.limits).harness) throw new Error("The eval changed since this run. Check out the version that made it.");
  const runs = globSync("runs/*/run.json", { cwd: out }).sort().map(file => ({ root: join(out, file, ".."), run: JSON.parse(read(join(out, file))) as Run }));
  // Compare limits on the same work only.
  const paired = runs.filter(({ run }) => runs.filter(other => other.run.case === run.case && other.run.rep === run.rep).length === setup.limits.length);
  if (paired.length < runs.length) console.log(`Left out ${runs.length - paired.length} sessions whose group is incomplete.`);
  const rows = paired.map(({ root, run }) => {
    const c = cases[run.case], entries = transcript(root), { finished, failed: _, ...measured } = measure(entries);
    // The mounted extension holds later versions of the fixes.
    const peeked = entries.some(entry => entry.message?.role === "assistant" && /\/extension\b/.test(JSON.stringify(entry.message.content)));
    const edited = changed(c, join(root, "work"));
    const correct = run.status === 0 && finished && !peeked && !edited && (c.tests ? passes(c, join(root, "work")) : c.grade!(read(join(root, "answer.txt"))));
    return { ...run, correct, ...measured };
  });
  save(join(out, "scores.json"), rows);
  console.table(rows.map(row => ({ ...row, cost: +row.cost.toFixed(3) })));
  const table = (selected: typeof rows) => Object.fromEntries([...new Set(selected.map(row => row.limit))].sort((a, b) => a - b).map(limit => {
    const mine = selected.filter(row => row.limit === limit);
    const mean = (key: "tokens" | "turns" | "scripts" | "cut" | "rereads" | "cost" | "seconds") => mine.reduce((sum, row) => sum + row[key], 0) / mine.length;
    return [limit, { correct: `${mine.filter(row => row.correct).length}/${mine.length}`, tokens: Math.round(mean("tokens")), turns: +mean("turns").toFixed(1),
      scripts: +mean("scripts").toFixed(1), cut: +mean("cut").toFixed(1), rereads: +mean("rereads").toFixed(1), cost: +mean("cost").toFixed(3), seconds: Math.round(mean("seconds")) }];
  }));
  for (const name of new Set(rows.map(row => row.case))) {
    console.log("\n" + name);
    console.table(table(rows.filter(row => row.case === name)));
  }
  console.log("\nAll cases, mean per session");
  console.table(table(rows));
  console.log(`Total cost $${spent(out).toFixed(2)}`);
}

const { positionals: [mode], values } = parseArgs({ allowPositionals: true, options: {
  out: { type: "string" }, ref: { type: "string", default: "HEAD" }, limits: { type: "string", default: "3000,5000,10000" },
  cases: { type: "string", default: Object.keys(cases).join() }, reps: { type: "string", default: "3" }, cap: { type: "string", default: "12" },
} });
const limits = [...new Set(values.limits.split(",").map(Number))], names = [...new Set(values.cases.split(","))];
const reps = Number(values.reps), cap = Number(values.cap);
if (limits.some(limit => !Number.isSafeInteger(limit) || limit < 1) || names.some(name => !cases[name]) || !Number.isSafeInteger(reps) || reps < 1 || !(cap > 0)) {
  throw new Error("Unknown case, or invalid --limits, --reps or --cap.");
}
// Transcripts are private.
process.umask(0o077);
if (mode === "fixtures") fixtures();
else if (mode === "dry") await dry(limits, values.ref);
else if ((mode === "live" || mode === "score") && values.out) {
  mkdirSync(values.out, { recursive: true });
  const out = realpathSync(values.out);
  if (mode === "live") await live(out, limits, names, reps, cap, values.ref);
  score(out);
} else throw new Error("Usage: node eval/run.ts fixtures | dry | live --out DIR [options] | score --out DIR");
