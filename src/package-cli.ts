import { isUtf8 } from "node:buffer";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import {
  DefaultPackageManager, getAgentDir, getPackageDir, SettingsManager, VERSION, type PackageSource, type ResolvedResource,
} from "@earendil-works/pi-coding-agent";
import { copyFirst, localPresets, namedPreset, readCatalog, unlessUnused } from "./catalog.ts";
import { isContext } from "./cli.ts";
import { defaultFolder, loadFolders } from "./config.ts";
import { usage } from "./help.ts";
import { stored } from "./links.ts";
import { manifestName, requirePackaged } from "./pinned.ts";
import { extensionAllowed, real } from "./reload.ts";
import { builtinExtensions } from "./toggle.ts";

// Refreshed logins must reach the original file, or the copy would revoke it.
const logins = ["auth.json", "mcp-auth.json", "oauth.json"];
const piFiles = ["AGENTS.md", "SYSTEM.md", "APPEND_SYSTEM.md", "keybindings.json", "mcp.json", "models.json", "models-store.json",
  "trust.json", "context-settings.json", "pi-model-rules.json"];
const resourceTypes = ["skills", "prompts", "themes"] as const;
const types = ["extensions", ...resourceTypes] as const;

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);
const expand = (path: string, base: string) => resolve(base, path.replace(/^~(?=\/|$)/, homedir()));
const isOverride = (entry: string) => /^[!+-]/.test(entry);
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args],
  { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] });
// Programs and devices that come with the system, not with an extension.
const system = /^\/(bin|sbin|usr|lib\w*|etc|dev|proc|sys|run|System|Library|[^/]+$|var\/tmp$|$)/;
// Where a path can start, including after a line break inside a JSON string.
const pathStart = "(?<=^|[^\\w./~-]|\\\\[nrt])";
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

// `import x from "y"`, `import("y")`, `require("y")` and `new URL("y", import.meta.url)`, but not in comments that start a line.
const imports = (file: string) => [...readFileSync(file, "utf8").replace(/^\s*(\/\/.*$|\/\*[^]*?\*\/)/gm, "").matchAll(/\b(?:from|import|require|URL)\s*\(?\s*["'`]([^"'`\n]+)["'`]/g)].map(match => match[1]);

/** The checkout or package holding an entry point, since it can import anything in there. */
function codeRoot(entry: string, agentDir: string) {
  let found: string | undefined;
  for (let dir = statSync(entry).isDirectory() ? entry : dirname(entry); !inside(homedir(), dir) && !inside(agentDir, dir) && dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return { root: dir, git: true, loose: false, own: false };
    if (existsSync(join(dir, "package.json"))) found ??= dir;
  }
  // Without a package, only a folder named after its extension is known to belong to it.
  const folder = statSync(entry).isDirectory() ? entry : dirname(entry);
  const shared = folder === join(agentDir, "extensions") || inside(homedir(), folder) || inside(agentDir, folder);
  const own = !found && (folder === entry || (!shared && /^index\./.test(basename(entry))));
  return { root: found ?? folder, git: false, loose: !found, own };
}

/** A file, the files it imports by relative path, and modules installed beside it. */
function importedFiles(entry: string, found = new Set<string>()) {
  if (found.has(entry) || !statSync(entry).isFile()) return found;
  found.add(entry);
  importedFiles(realpathSync(entry), found);
  for (const path of imports(entry).filter(path => /^\.\.?\//.test(path) && !basename(path).startsWith(".env"))) {
    const base = resolve(dirname(entry), path);
    const file = [base, base + ".ts", base + ".js", base.replace(/\.js$/, ".ts"), join(base, "index.ts"), join(base, "index.js")]
      .find(file => statSync(file, { throwIfNoEntry: false })?.isFile());
    if (file) importedFiles(file, found);
  }
  const modules = join(dirname(entry), "node_modules");
  if (existsSync(modules)) found.add(modules);
  return found;
}

function commonFolder(files: Iterable<string>, agentDir: string) {
  const paths = [...files];
  let dir = dirname(paths[0]);
  while (!paths.every(path => inside(path, dir))) dir = dirname(dir);
  // Keep these where they were, like npm installs.
  return inside(dir, agentDir) ? agentDir : dir;
}

interface Source { from: string; to: string; version?: string; commit?: string; dirty?: boolean; sha256: string }

class Snapshot {
  readonly sources: Source[] = [];
  readonly warnings: string[] = [];
  readonly aliases = new Map<string, string>();
  private readonly packages = new Set<string>();
  private readonly entries = new Set<string>();
  readonly agentDir: string;
  readonly output: string;
  readonly agent: string;

  constructor(agentDir: string, output: string) {
    this.agentDir = agentDir;
    this.output = output;
    this.agent = join(output, "agent");
  }

  /** Where a copied path now lives. */
  locate(path: string) {
    // Two names for one file have a copy each. Pi uses only one of them.
    const alias = this.aliases.get(path);
    if (alias && existsSync(alias)) return alias;
    // A link in a copied folder was replaced by what it points to, so its own path counts too.
    return [realpathSync(path), path].flatMap(target => this.sources.filter(s => inside(target, s.from))
      .sort((a, b) => b.from.length - a.from.length).map(s => join(s.to, relative(s.from, target)))).find(existsSync);
  }

  /** Links within `top` stay links. Anything they reach outside it is copied, so nothing in the package stays live. */
  copy(from: string, to: string, hash?: Hash, top = from, topTo = to, chain: string[] = []) {
    const info = lstatSync(from);
    hash?.update(`\0${relative(top, from)}\0`);
    // Copies can overlap, such as an imported helper in a folder that is also included.
    const exists = !info.isDirectory() && lstatSync(to, { throwIfNoEntry: false });
    if (info.isSymbolicLink()) {
      if (!existsSync(from)) return;
      const target = realpathSync(from);
      if (inside(target, top)) {
        mkdirSync(dirname(to), { recursive: true });
        if (!exists) symlinkSync(relative(dirname(to), join(topTo, relative(top, target))) || ".", to);
        hash?.update(relative(top, target));
      } else {
        if (chain.some(dir => inside(dir, target))) throw new Error("Circular link: " + from);
        this.copy(target, to, hash, target, to, [...chain, dirname(from), target]);
      }
    } else if (info.isDirectory()) {
      if (inside(this.output, from)) throw new Error(`Choose an output directory outside ${from}, which is copied into it.`);
      mkdirSync(to, { recursive: true });
      for (const name of readdirSync(from).sort()) if (name !== ".git") this.copy(join(from, name), join(to, name), hash, top, topTo, chain);
    } else if (info.isFile()) {
      const data = readFileSync(from);
      hash?.update(data);
      mkdirSync(dirname(to), { recursive: true });
      if (!exists) writeFileSync(to, data, { mode: info.mode });
    }
  }

  private place(from: string, name = basename(from)) {
    // Keep npm and Git installs in place, so node_modules lookups and saved preset paths still work.
    // Keep names too, since prompt commands and skills can be named after them.
    return inside(from, this.agentDir) && name === basename(from) ? join(this.agent, relative(this.agentDir, from))
      : join(this.output, "files", String(this.sources.length + 1), name);
  }

  /** Copies one file or folder as is. */
  addData(path: string, to = this.place(realpathSync(path), basename(path))) {
    const from = realpathSync(path);
    const hash = createHash("sha256");
    this.copy(from, to, hash);
    const manifest = join(from, "package.json");
    this.sources.push({ from, to, version: existsSync(manifest) ? readJson(manifest).version : undefined, sha256: hash.digest("hex") });
    this.aliases.set(path, to);
    return to;
  }

  /** Copies the code an entry point or package folder belongs to, including its dependencies. */
  addCode(path: string) {
    const entry = realpathSync(path);
    if (this.entries.has(entry)) return this.locate(entry)!;
    this.entries.add(entry);
    const { root: folder, git: tracked, loose, own } = codeRoot(entry, this.agentDir);
    const imported = importedFiles(entry);
    const files = new Set(own ? [folder, ...imported] : imported);
    const root = loose ? commonFolder(files, this.agentDir) : folder;
    if (loose && !own && [...imported].some(file => statSync(file).isFile() && /import\.meta\.|__dirname|\b(?:import|require)\(\s*(?!["'][^"'\n]*["']\s*[,)])/.test(readFileSync(file, "utf8")))) {
      this.warnings.push(`${entry} may use files beside it at runtime. Only the files it imports by name are copied. Give it its own folder with a package.json to copy everything.`);
    }
    this.checkModules(imported, root);
    if (!loose) {
      // Neighbours in Pi's settings directory are copied below.
      const reach = inside(root, this.agentDir) ? this.agentDir : root;
      const linked = new Set([...imported].filter(file => inside(file, reach)).map(real));
      const outside = [...imported].filter(file => !inside(file, reach) && !linked.has(file) && basename(file) !== "node_modules");
      if (outside.length) this.warnings.push(`${entry} imports files outside ${reach}, which aren't copied: ${outside.join(", ")}`);
    }
    // Keep helpers shared with the package's neighbours, such as ../../lib/format.ts.
    if (!loose && inside(root, this.agentDir)) for (const file of files) if (!inside(file, root) && inside(file, this.agentDir)) this.copy(file, this.place(file));
    if (loose) for (const file of imported) {
      for (let dir = dirname(file); inside(dir, root); dir = dirname(dir)) {
        if (existsSync(join(dir, "node_modules"))) files.add(join(dir, "node_modules"));
        if (dir === root) break;
      }
    }
    const known = this.sources.find(s => s.from === root);
    const to = known?.to ?? this.place(root), hash = createHash("sha256");
    const source: Source = known ?? { from: root, to, sha256: "" };
    if (tracked) {
      const list = (...args: string[]) => git(root, "ls-files", "-z", "--exclude-standard", ...args).split("\0").filter(Boolean).map(file => join(root, file));
      // Leave out ignored files, such as results and local secrets, but not installed dependencies or builds the entry point uses.
      const ignored = list("--others", "--ignored", "--directory").map(path => resolve(path));
      const modules = (path: string) => basename(path) === "node_modules";
      const built = [...imported].filter(file => !modules(file) && ignored.some(path => inside(file, path)));
      const wanted = ignored.filter(path => modules(path) || built.some(file => inside(file, path) || (dirname(file) !== root && inside(path, dirname(file)))));
      const folders = new Set([...imported].filter(file => !modules(file) && inside(file, root)).map(file => dirname(file)));
      const code = [...imported].filter(file => statSync(file).isFile()).map(file => readFileSync(file, "utf8")).join("\n");
      // The rest of the checkout also holds unrelated files, so report only files next to imported code and names the code mentions.
      const named = (name: string) => !name.startsWith(".") && new RegExp(`["'\`/]${name.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}["'\`/]`).test(code);
      const beside = (path: string) => named(basename(path)) || named(relative(root, path).split(sep)[0]) ||
        (folders.has(root) && dirname(path) === root && !basename(path).startsWith(".") && statSync(path, { throwIfNoEntry: false })?.isFile());
      const left = ignored.filter(path => !wanted.includes(path) && (beside(path) || [...folders].some(dir => dir !== root && inside(path, dir))));
      if (left.length) this.warnings.push(`${root} has ignored files beside its code, which aren't copied: ${left.map(path => relative(root, path)).join(", ")}`);
      for (const file of [...known ? [] : list("--cached", "--others"), ...wanted]) files.add(resolve(file));
      source.commit = git(root, "rev-parse", "HEAD").trim();
      source.dirty = !!git(root, "status", "--porcelain").trim();
    }
    if (tracked || loose) {
      for (const file of files) if (inside(file, root) && lstatSync(file, { throwIfNoEntry: false })) {
        // Only parts of a loose root are copied, so a link in one part can't rely on another.
        const target = join(to, relative(root, file));
        if (loose) this.copy(file, target, hash);
        else this.copy(file, target, hash, root, to);
      }
    } else if (!known) this.copy(root, to, hash);
    // Another entry point can add to the same source.
    source.sha256 = hash.update(source.sha256).digest("hex");
    const manifest = join(root, "package.json");
    if (!loose && existsSync(manifest)) {
      source.version = readJson(manifest).version;
      this.addDependencies(root, root);
    }
    if (!known) this.sources.push(source);
    return this.locate(entry)!;
  }

  /** Modules installed above a loose extension or checkout aren't copied. Refuse rather than break it or load them live. */
  private checkModules(files: Iterable<string>, root: string) {
    const copied = inside(root, this.agentDir) ? this.agentDir : root;
    for (const file of files) {
      if (!statSync(file).isFile()) continue;
      for (const path of imports(file)) {
        const name = /^(@[\w.-]+\/)?[\w-][\w.-]*/.exec(path)?.[0];
        if (!name || name.startsWith("@earendil-works/pi-")) continue;
        let dir = dirname(file);
        while (!existsSync(join(dir, "node_modules", name)) && dir !== dirname(dir)) dir = dirname(dir);
        const found = join(dir, "node_modules", name);
        if (existsSync(found) && !inside(found, copied)) throw new Error(`Cannot package ${file}: ${name} is installed outside its folder, in ${found}`);
        if (existsSync(join(found, "package.json")) && inside(found, root)) this.addDependencies(found, root);
        // An npm install can provide modules that the package doesn't declare. The top node_modules is copied whole.
        if (existsSync(join(found, "package.json")) && !inside(found, root) && !inside(found, join(this.agentDir, "node_modules"))) {
          this.addModule(found);
          this.addDependencies(found, found);
        }
      }
    }
  }

  private addModule(path: string) {
    if (!this.sources.some(s => s.from === realpathSync(path))) this.addData(path, this.place(path));
  }

  // npm installs share one large node_modules. Copy only what this package can import.
  private addDependencies(dir: string, root: string) {
    if (this.packages.has(dir)) return;
    this.packages.add(dir);
    const { dependencies = {}, optionalDependencies = {}, peerDependencies = {} } = readJson(join(dir, "package.json"));
    for (const name of Object.keys({ ...peerDependencies, ...optionalDependencies, ...dependencies })) {
      // Pi provides its own packages to extensions.
      if (name.startsWith("@earendil-works/pi-")) continue;
      let base = dir;
      while (!existsSync(join(base, "node_modules", name, "package.json")) && base !== dirname(base)) base = dirname(base);
      const found = join(base, "node_modules", name);
      if (!existsSync(found)) {
        if (name in dependencies && !(name in optionalDependencies)) this.warnings.push(`${dir} needs ${name}, which isn't installed.`);
        continue;
      }
      if (!inside(found, root)) {
        if (!inside(found, this.agentDir)) throw new Error(`Cannot package ${dir}: ${name} is installed outside it, in ${found}`);
        this.addModule(found);
      }
      this.addDependencies(found, root);
    }
  }

  /** Points paths in copied settings and instructions at the copies. */
  rewrite(text: string) {
    const targets = new Map([...this.sources.map(({ from, to }) => [from, to] as const), ...this.aliases, [this.agentDir, this.agent] as const]);
    for (const [from, to] of [...targets]) if (inside(from, homedir())) targets.set("~" + from.slice(homedir().length), to);
    const names = [...targets.keys()].sort((a, b) => b.length - a.length).map(s => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
    return text.replace(new RegExp(`${pathStart}(${names.join("|")})(?![\\w.-])((?:/[^\\s"'\`,;:<>()|\\\\]*)?)`, "g"), (match, from, rest) => {
      const to = targets.get(from)! + rest;
      // Don't break a path to something that wasn't copied. It is reported as still live.
      return !existsSync(to) && existsSync(expand(match, "/")) ? match : to;
    });
  }

  livePaths(text: string) {
    const paths = text.match(new RegExp(pathStart + "~?/[^\\s\"'`,;:<>()|\\\\]+", "g")) ?? [];
    return [...new Set(paths.map(path => path.replace(/[.\/]+$/, "")))].filter(path => {
      const full = expand(path, "/");
      return !system.test(full) && !inside(homedir(), full) && !inside(full, this.output) && existsSync(full);
    });
  }
}

/** Names of extension settings files. Extensions don't declare them, so look for the name in their code. */
function configNames(dirs: string[], names: string[]) {
  const found = new Set<string>();
  const visit = (path: string) => {
    const info = lstatSync(path);
    if (info.isDirectory()) {
      for (const name of readdirSync(path)) if (!/^(\.|(node_modules|tests|eval)$)/.test(name)) visit(join(path, name));
    } else if (info.isFile() && /\.[cm]?[jt]s$/.test(path)) {
      const text = readFileSync(path, "utf8");
      for (const name of names) if (['"', "'", "`"].some(quote => text.includes(quote + name + quote) || text.includes(quote + name + "/"))) found.add(name);
    }
  };
  for (const dir of dirs) visit(dir);
  return found;
}

/** Paths moved and packages were copied whole, so make Pi enable exactly the resources it should. */
async function limitResources(agent: string, file: string, expected: Record<typeof types[number], Set<string>>) {
  const difference = async () => {
    const settingsManager = SettingsManager.create(agent, agent, { projectTrusted: false });
    const resolved = await new DefaultPackageManager({ cwd: agent, agentDir: agent, settingsManager, builtinExtensions }).resolve(async () => "error");
    return types.flatMap(type => {
      const found = resolved[type].filter(r => r.metadata.scope === "user" && !r.path.startsWith("builtin:"));
      const enabled = new Set(found.filter(r => r.enabled).map(r => real(r.path)));
      const missing = [...expected[type]].filter(path => !enabled.has(path)).map(path => ({ type, path, enable: true, resource: found.find(r => real(r.path) === path) }));
      return [...missing, ...found.filter(r => r.enabled && !expected[type].has(real(r.path))).map(r => ({ type, path: r.path, enable: false, resource: r }))];
    });
  };
  const changes = await difference();
  if (!changes.length) return;
  const settings = readJson(file);
  for (const { type, enable, resource } of changes) {
    if (!resource) continue;
    const { origin, source } = resource.metadata;
    let target = settings;
    if (origin === "package") {
      const index = settings.packages.findIndex((pkg: PackageSource) => (typeof pkg === "string" ? pkg : pkg.source) === source);
      if (typeof settings.packages[index] === "string") settings.packages[index] = { source };
      target = settings.packages[index];
    }
    target[type] = [...target[type] ?? [], (enable ? "+" : "-") + resource.path];
  }
  writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  const left = await difference();
  if (left.length) throw new Error(`Cannot keep the same resources enabled in the package: ${left.map(change => change.path).join(", ")}`);
}

/** Listing models loads every extension without starting a session, so a missing import shows up now rather than during the run. */
function checkExtensions(agent: string) {
  const host = getPackageDir();
  const { status, stderr, error } = spawnSync(process.execPath, [join(host, readJson(join(host, "package.json")).bin.pi), "--list-models"], {
    cwd: agent, encoding: "utf8", timeout: 60_000, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" },
  });
  if (error || status !== 0 || stderr.includes("Failed to load extension")) throw new Error(`The packaged extensions don't load. Check that they load in Pi now.\n${error?.message ?? stderr.trim()}`);
}

export async function packageContext(args: string[]) {
  const { values: { preset: names, output: requested, include = [] } } = parseArgs({ args, options: {
    preset: { type: "string", multiple: true }, output: { type: "string" }, include: { type: "string", multiple: true },
  } });
  if (!names?.length || !requested) throw new Error(usage.package);
  if (process.platform === "win32") throw new Error("Packages need Linux or macOS.");
  const configured = resolve(getAgentDir()), agentDir = realpathSync(configured);
  const presets = localPresets(await readCatalog(join(agentDir, "context-settings.json"), agentDir, (message, unsupported) => {
    // Default packages every preset.
    if (names.includes("Default")) throw new Error(message);
    for (const name of names) unlessUnused(name)(message, unsupported);
  }));
  const selected = names.map(name => namedPreset(presets, name, copyFirst));
  const everything = selected.includes(undefined);
  for (const name of names) requirePackaged(agentDir, name);
  for (const preset of everything ? presets : selected) {
    // Pi Context doesn't follow these links, so a preset can't gain an extension. Its copy must not either.
    const link = preset?.allowedExtensions?.find(path => real(path) !== path);
    if (link) throw new Error(`Preset ${preset!.name} allows ${link}, which now links to another file. Update the preset first.`);
  }

  const settingsManager = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
  const [failure] = settingsManager.drainErrors();
  if (failure) throw failure.error;
  const settings = structuredClone(settingsManager.getGlobalSettings());
  // Keyed by live path. Only used to announce extension updates.
  if ("extensionChangelogVersions" in settings) delete settings.extensionChangelogVersions;
  const resolved = await new DefaultPackageManager({ cwd: agentDir, agentDir, settingsManager, builtinExtensions }).resolve(async () => "error");
  const user = (resources: ResolvedResource[]) => resources.filter(r => r.metadata.scope === "user" && !r.path.startsWith("builtin:"));
  const extensions = user(resolved.extensions);
  const allowed = selected.map(extensionAllowed);
  const needed = new Set(extensions.filter(r => r.enabled && (isContext(r.path) || allowed.some(allow => allow(real(r.path))))));
  const context = [...needed].find(r => isContext(r.path));
  if (!context) throw new Error("Enable pi-context in Pi's user settings first.");
  if (!existsSync(join(dirname(realpathSync(context.path)), "src", "pinned.ts"))) throw new Error(`Update the pi-context enabled in Pi first: ${context.path}`);
  const enabled = (type: typeof types[number]) => user(resolved[type]).filter(r => r.enabled);
  const others = resourceTypes.flatMap(enabled);

  mkdirSync(dirname(resolve(requested)), { recursive: true });
  const output = join(realpathSync(dirname(resolve(requested))), basename(resolve(requested)));
  // Paths are written into JSON settings and instructions.
  if (/["'`\\\n]/.test(output)) throw new Error("Choose an output path without quotes or backslashes.");
  if (inside(output, agentDir)) throw new Error("Choose an output directory outside Pi's settings directory.");
  for (const { path } of needed) {
    const { root, loose } = codeRoot(realpathSync(path), agentDir);
    if (!loose && inside(output, root)) throw new Error(`Choose an output directory outside ${root}, which is copied into it.`);
  }
  mkdirSync(output, { mode: 0o700 });
  try {
    const snapshot = new Snapshot(agentDir, output), { agent } = snapshot;
    mkdirSync(agent, { mode: 0o700 });
    snapshot.aliases.set(configured, agent);
    for (const { path } of needed) snapshot.aliases.set(path, snapshot.addCode(path));

    // Presets can turn an extension off by an older path that now links to it.
    for (const path of presets.flatMap(p => p.disabledExtensions)) {
      const copy = existsSync(path) && real(path) !== path ? snapshot.locate(path) : undefined;
      if (copy) snapshot.aliases.set(path, copy);
    }

    // Extensions without a package.json can import modules installed here.
    const modules = join(agentDir, "node_modules");
    if (existsSync(modules)) snapshot.addData(modules, join(agent, "node_modules"));

    // Auto-discovered extensions keep their names. Links point at the copies.
    const discovered = join(agentDir, "extensions");
    for (const name of existsSync(discovered) ? readdirSync(discovered) : []) {
      const from = join(discovered, name), to = join(agent, "extensions", name);
      const entries = extensions.filter(r => inside(r.path, from));
      if (existsSync(to) || !existsSync(from) || (entries.length && !entries.some(r => needed.has(r)))) continue;
      // Settings name the first copy, so a second one would be another extension.
      const copy = entries.length ? snapshot.locate(from) : undefined;
      mkdirSync(dirname(to), { recursive: true });
      if (copy) symlinkSync(relative(dirname(to), copy), to);
      else snapshot.copy(from, to);
    }

    settings.extensions = settings.extensions?.flatMap(entry => {
      if (isOverride(entry)) return [entry];
      const path = expand(entry, agentDir);
      if (![...needed].some(r => inside(r.path, path))) return [];
      return [snapshot.locate(path) ?? snapshot.addData(path)];
    });
    settings.packages = settings.packages?.flatMap((pkg): PackageSource[] => {
      const source = typeof pkg === "string" ? pkg : pkg.source;
      const used = [...needed, ...others].find(r => r.metadata.origin === "package" && r.metadata.source === source);
      if (!used) return [];
      const { packageRoot, baseDir } = used.metadata;
      const root = packageRoot ?? baseDir;
      if (!root) throw new Error("Cannot find package " + source);
      // A local path never installs or updates, unlike an npm or Git source.
      const path = snapshot.addCode(packageRoot ? root : used.path);
      snapshot.aliases.set(packageRoot ? root : used.path, path);
      return [typeof pkg === "string" ? path : { ...pkg, source: path }];
    });

    const text: string[] = [];
    const addText = (path: string) => {
      if (!statSync(path).isDirectory()) { if (statSync(path).size < 1 << 24) text.push(path); return; }
      for (const name of readdirSync(path)) if (name !== "node_modules" && (/\.(md|json)$/.test(name) || lstatSync(join(path, name)).isDirectory())) addText(join(path, name));
    };
    for (const type of resourceTypes) {
      settings[type] = settings[type]?.flatMap(entry => {
        if (isOverride(entry)) return [entry];
        const path = expand(entry, agentDir);
        if (!existsSync(path)) return [];
        // A skill can use any file in its folder.
        const skill = type === "skills" && basename(path) === "SKILL.md";
        const to = snapshot.addData(skill ? dirname(path) : path);
        addText(to);
        return [skill ? join(to, "SKILL.md") : to];
      });
      const from = join(agentDir, type);
      if (existsSync(from)) addText(snapshot.addData(from, join(agent, type)));
    }
    for (const { path, metadata } of others) {
      const copy = snapshot.locate(path);
      if (copy && metadata.origin === "package") addText(basename(copy) === "SKILL.md" ? dirname(copy) : copy);
    }
    if (others.some(r => !inside(r.path, agentDir) && r.metadata.source === "auto")) {
      snapshot.warnings.push("Skills in ~/.agents/skills stay live. Pi always loads them from your home directory.");
    }
    const folders = await loadFolders(agentDir);
    const newFolders: typeof folders = {};
    for (const key of ["rulesDir", "agentsDir"] as const) {
      const custom = folders[key], path = custom ?? defaultFolder(agentDir, key);
      if (existsSync(path)) {
        const to = custom ? snapshot.addData(path) : snapshot.addData(path, defaultFolder(agent, key));
        addText(to);
        if (custom) newFolders[key] = to;
      // Created later, it would start affecting the run. Point at a folder that never exists instead.
      } else if (custom) newFolders[key] = join(output, "files", "missing-" + key);
    }

    const top = readdirSync(agentDir).filter(name => statSync(join(agentDir, name), { throwIfNoEntry: false })?.isFile());
    const candidates = top.filter(name => !logins.includes(name) && name !== "settings.json");
    // A database or log is history rather than settings, and can't be copied safely while in use.
    const state = /\.(sqlite\d?|db|log|lock|pid)$/;
    const code = [...needed].map(r => snapshot.locate(r.path)!).map(path => snapshot.sources.find(s => inside(path, s.to))!.to);
    // An entry can load code from a fixed path elsewhere, which this can't redirect. Its settings still belong here.
    for (const { path } of needed) {
      if (!statSync(path).isFile()) continue;
      const live = snapshot.livePaths(readFileSync(path, "utf8"));
      if (live.length) snapshot.warnings.push(`${path} uses fixed paths, which stay live: ${live.join(", ")}`);
      for (const file of live) {
        const from = realpathSync(expand(file, "/"));
        if (!statSync(from).isFile() || !/\.[cm]?[jt]s$/.test(from)) continue;
        const { root, loose } = codeRoot(from, agentDir);
        code.push(loose ? from : root);
      }
    }
    const configs = configNames([...new Set(code)], candidates);
    const wanted = include.map(name => {
      const path = expand(name, agentDir);
      if (!inside(path, agentDir) || path === agentDir) throw new Error("Included files must be in Pi's settings directory: " + name);
      if (!existsSync(path)) throw new Error("Included file not found: " + path);
      if (logins.includes(relative(agentDir, path))) throw new Error("Logins are linked, not copied: " + name);
      return relative(agentDir, path);
    });
    const copied = [...new Set([...piFiles.filter(name => top.includes(name)), ...[...configs].filter(name => !state.test(name)), ...wanted])];
    for (const name of copied) {
      const to = join(agent, name);
      snapshot.copy(join(agentDir, name), to);
      addText(to);
    }
    for (const name of logins) if (top.includes(name)) symlinkSync(realpathSync(join(agentDir, name)), join(agent, name));
    // Pi keeps its MCP refresh lock in each agent directory, not beside the file the link points to.
    if (top.includes("mcp-auth.json")) snapshot.warnings.push("MCP logins are shared with your live Pi, but their refresh lock isn't. If both refresh the same login at once, the server may revoke it and you must sign in again. Avoid using the same MCP server in both at the same time.");

    const settingsFile = join(agent, "settings.json");
    writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
    text.push(settingsFile);
    const saved = join(agent, "context-settings.json");
    if (!everything && existsSync(saved)) {
      // Other presets may need extensions that aren't here. Fail on them rather than run without.
      const { bundledModels: _, ...catalog } = readJson(saved);
      catalog.presets = presets.filter(p => names.includes(p.name)).map(stored);
      writeFileSync(saved, JSON.stringify(catalog, null, 2) + "\n");
    }
    if (Object.keys(newFolders).length) writeFileSync(join(agent, "pi-model-rules.json"), JSON.stringify(newFolders, null, 2) + "\n");
    for (const path of new Set(text)) {
      const data = readFileSync(path);
      if (!isUtf8(data) || data.includes(0)) continue;
      const before = data.toString(), after = snapshot.rewrite(before);
      if (after !== before) writeFileSync(path, after);
      const live = path === saved ? [] : snapshot.livePaths(after);
      if (live.length) snapshot.warnings.push(`${relative(output, path)} still uses files outside the package: ${live.join(", ")}`);
    }

    mkdirSync(join(output, "bin"));
    // The copy may no longer find the Pi SDK that was installed next to it.
    const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
    const cli = join(dirname(snapshot.locate(context.path)!), "bin", "pi-context.js");
    writeFileSync(join(output, "bin", "pi-context"), ["#!/bin/sh", `export PI_CODING_AGENT_DIR=${quote(agent)}`,
      `[ -n "$PI_PACKAGE_DIR" ] || export PI_PACKAGE_DIR=${quote(getPackageDir())}`, `exec node ${quote(cli)} "$@"`, ""].join("\n"), { mode: 0o755 });
    const copies = (resources: Iterable<ResolvedResource>) => new Set([...resources].map(r => real(snapshot.locate(r.path) ?? r.path)));
    await limitResources(agent, settingsFile, { extensions: copies(needed), skills: copies(enabled("skills")), prompts: copies(enabled("prompts")), themes: copies(enabled("themes")) });
    for (let dir = dirname(output); ; dir = dirname(dir)) {
      if (existsSync(join(dir, "node_modules"))) throw new Error(`Choose an output directory outside ${dir}. Extensions there could load live modules from ${join(dir, "node_modules")}.`);
      if (dir === dirname(dir)) break;
    }
    checkExtensions(agent);
    const { sources, warnings } = snapshot;
    writeFileSync(join(output, manifestName), JSON.stringify({
      created: new Date().toISOString(), pi: VERSION, presets: names, sources: sources.map(s => ({ ...s, to: relative(output, s.to) })), settings: copied, warnings,
    }, null, 2) + "\n", { mode: 0o600 });

    const known = new Set(["extensions", "npm", "git", "node_modules", "sessions", "model-rules", "model-agents", ...resourceTypes]);
    const directories = readdirSync(agentDir).filter(name => !known.has(name) && !copied.includes(name) && statSync(join(agentDir, name), { throwIfNoEntry: false })?.isDirectory());
    const skippedFolders = [...configNames([...new Set(code)], directories)].map(name => name + "/");
    const skipped = candidates.filter(name => (configs.has(name) || /\.(json[c5]?|ya?ml|toml|ini|conf|env)$/.test(name)) && !copied.includes(name));
    console.error(`Copied extensions, instructions and these settings, which may contain secrets: ${copied.join(", ")}`);
    if (skipped.length || skippedFolders.length) console.error(`Not copied (use --include if needed): ${[...skipped, ...skippedFolders].join(", ")}`);
    for (const warning of warnings) console.error("Warning: " + warning);
    return agent;
  } catch (error) {
    rmSync(output, { recursive: true, force: true });
    throw error;
  }
}
