import { spawn } from "node:child_process";
import { getShellConfig } from "@earendil-works/pi-coding-agent";

/**
 * Runs the user's editor command with the directory as its last argument, detached from Pi.
 * Like Pi's own shell commands, it runs in the session directory, in the configured shell.
 * Resolves when the command exits; rejects when it cannot start or exits non-zero.
 */
export function openDirectory(command: string, directory: string, cwd: string, shellPath?: string): Promise<void> {
  return new Promise((done, fail) => {
    // The path is passed as "$1", never interpolated into the shell command.
    // Pi's shell, so Windows finds Git Bash even when no sh is on PATH.
    const { shell, args, commandTransport } = getShellConfig(shellPath);
    if (commandTransport === "stdin") return fail(new Error("this shell cannot pass the directory to the editor command"));
    const child = spawn(shell, [...args, `${command} "$1"`, "sh", directory], { cwd, detached: true, stdio: "ignore" });
    child.once("error", fail);
    child.once("exit", (code, signal) => code === 0 ? done() : fail(new Error(`${command} ${signal ? `was stopped by ${signal}` : `exited with code ${code}`}`)));
    child.unref();
  });
}
