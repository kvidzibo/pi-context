import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, unlink } from "node:fs/promises";
import { dirname } from "node:path";

/** Atomically replace a settings file under a lock. `update` rereads it and returns the new text, or undefined to delete it. */
export async function updateLocked(path: string, update: () => Promise<string | undefined>): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock`;
  const lock = await open(lockPath, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw new Error(`Preferences are busy: lock exists at ${lockPath}`);
    throw error;
  });
  let temporaryPath: string | undefined;
  try {
    const text = await update();
    if (text === undefined) return await rm(path, { force: true });
    const candidate = `${path}.${randomUUID()}.tmp`;
    const temporary = await open(candidate, "wx", 0o600);
    temporaryPath = candidate;
    try {
      await temporary.writeFile(text, "utf8");
      await temporary.sync();
    } finally {
      await temporary.close();
    }
    await rename(temporaryPath, path);
    temporaryPath = undefined;
  } finally {
    try {
      if (temporaryPath !== undefined) await unlink(temporaryPath);
    } finally {
      try {
        await lock.close();
      } finally {
        await unlink(lockPath);
      }
    }
  }
}
