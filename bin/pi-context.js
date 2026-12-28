#!/usr/bin/env node
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const sdkName = "@earendil-works/pi-coding-agent";
const tuiName = "@earendil-works/pi-tui";

function managedRootOnPath() {
  const launcher = process.platform === "win32" ? "pi.cmd" : "pi";
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    // Ignore implicit and relative working-directory entries.
    if (!isAbsolute(dir)) continue;
    let path;
    try {
      path = realpathSync(join(dir, launcher));
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
    } catch { continue; }
    // The first executable wins, even if unmanaged. The managed launcher is
    // <install-home>/bin/pi, regardless of PI_CODING_AGENT_DIR or PATH symlinks.
    const bin = dirname(path);
    const root = join(dirname(bin), "install");
    if (basename(bin) === "bin" && existsSync(join(root, "current-version"))) return root;
    break;
  }
}

function sdkHost() {
  if (process.env.PI_PACKAGE_DIR) return join(process.env.PI_PACKAGE_DIR, "package.json");
  const root = process.env.PI_MANAGED_INSTALL_ROOT?.trim() || managedRootOnPath();
  if (!root) return import.meta.url;
  const pointer = join(root, "current-version");
  const version = readFileSync(pointer, "utf8").trim();
  if (!/^[0-9A-Za-z._+-]+$/.test(version) || version === "." || version === "..") {
    throw new Error(`Invalid managed Pi version in ${pointer}`);
  }
  const manifest = join(root, "releases", version, "node_modules", sdkName, "package.json");
  if (!existsSync(manifest)) throw new Error(`Managed Pi SDK is missing: ${manifest}`);
  return manifest;
}

async function run() {
  // Status promises to change no files, including the transpile cache.
  const fsCache = process.argv[2] !== "status";
  const { help, helpFor } = await createJiti(import.meta.url, { fsCache }).import("../src/help.ts");
  const text = helpFor(process.argv.slice(2));
  if (text) return console.log(text);
  if (!["export", "launch", "package", "status"].includes(process.argv[2])) throw new Error(help);
  // Resolve both peers from the same Pi installation, never from the project.
  const host = createJiti(sdkHost(), { fsCache });
  const sdk = host.esmResolve(sdkName);
  const alias = {
    [sdkName]: fileURLToPath(sdk),
    [tuiName]: fileURLToPath(host.esmResolve(tuiName)),
  };
  const loader = createJiti(import.meta.url, { alias, fsCache });
  if (process.argv[2] === "export") {
    // Never install packages during inspection. Keep extension startup logs out of the YAML.
    process.env.PI_OFFLINE = "1";
    const stdout = process.stdout.write.bind(process.stdout);
    process.stdout.write = process.stderr.write.bind(process.stderr);
    // Pi doesn't re-export its CLI factory list (including llama.cpp) from the SDK.
    // Resolve the sibling module from the same host, never from the current project.
    const { builtInExtensions } = await import(new URL("./extensions/index.js", sdk));
    const { exportContext } = await loader.import("../src/export-cli.ts");
    const yaml = await exportContext(process.argv.slice(3), builtInExtensions);
    if (yaml) stdout(yaml);
  } else if (process.argv[2] === "package") {
    const { packageContext } = await loader.import("../src/package-cli.ts");
    console.log(await packageContext(process.argv.slice(3)));
  } else if (process.argv[2] === "status") {
    const { status } = await loader.import("../src/status.ts");
    console.log(await status(process.argv.slice(3)));
  } else {
    const { launch } = await loader.import("../src/cli.ts");
    console.log(JSON.stringify(await launch(process.argv.slice(3))));
  }
}

try {
  await run();
} catch (error) {
  console.error("pi-context:", error.message);
  process.exitCode = 1;
}
