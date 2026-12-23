#!/usr/bin/env node
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

try {
  // Pi-managed packages may not have local peer dependencies. Use the
  // launcher's Pi installation, not dependencies from the worker's project.
  const root = process.env.PI_PACKAGE_DIR;
  const host = createJiti(root ? join(root, "package.json") : import.meta.url);
  const alias = {};
  for (const name of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"]) {
    alias[name] = fileURLToPath(host.esmResolve(name));
  }
  const loader = createJiti(import.meta.url, { alias });
  if (process.argv[2] === "export") {
    // Never install packages during inspection. Keep extension startup logs out of the YAML.
    process.env.PI_OFFLINE = "1";
    const stdout = process.stdout.write.bind(process.stdout);
    process.stdout.write = process.stderr.write.bind(process.stderr);
    const { exportContext } = await loader.import("../src/export-cli.ts");
    const yaml = await exportContext(process.argv.slice(3));
    if (yaml) stdout(yaml);
  } else {
    const { launch } = await loader.import("../src/cli.ts");
    console.log(JSON.stringify(await launch(process.argv.slice(2))));
  }
} catch (error) {
  console.error("pi-context:", error.message);
  process.exitCode = 1;
}
