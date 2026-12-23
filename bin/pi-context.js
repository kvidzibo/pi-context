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
  const { launch } = await loader.import("../src/cli.ts");
  console.log(JSON.stringify(await launch(process.argv.slice(2))));
} catch (error) {
  console.error("pi-context:", error.message);
  process.exitCode = 1;
}
