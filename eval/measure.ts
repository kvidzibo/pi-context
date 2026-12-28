import { globSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";

export interface Entry {
  type: string;
  message?: {
    role: string; stopReason?: string; toolName?: string; toolCallId?: string; details?: { fullOutputPath?: string };
    content: string | { type: string; id?: string; name?: string; text?: string; arguments?: Record<string, unknown> }[];
    usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: { total: number } };
  };
}

const files = (text: string) => new Set(text.match(/(?:[\w.@-]+\/)*[\w.-]+\.(?:tsx?|m?js|json|md|log|txt)\b/g)?.map(path => path.split("/").at(-1)!) ?? []);

/** One session's totals. A reread is a cut result whose files, or saved full output, are used again within two requests. */
export function measure(entries: Entry[]) {
  const messages = entries.flatMap(entry => entry.type === "message" && entry.message ? [entry.message] : []);
  const total = { turns: 0, tokens: 0, output: 0, cost: 0, scripts: 0, cut: 0, rereads: 0 };
  const calls = new Map<string, { code: string; turn: number }>();
  const byTurn: string[] = [];
  const cut: { turn: number; code: string; path: string }[] = [];
  for (const message of messages) {
    const content = typeof message.content === "string" ? [] : message.content;
    if (message.role === "assistant") {
      total.turns++;
      const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cost } = message.usage ?? {};
      total.tokens += input + output + cacheRead + cacheWrite;
      total.output += output;
      total.cost += cost?.total ?? 0;
      const used = content.filter(block => block.type === "toolCall");
      for (const block of used) calls.set(block.id!, { code: JSON.stringify(block.arguments), turn: total.turns });
      byTurn[total.turns] = used.map(block => JSON.stringify(block.arguments)).join("\n");
    } else if (message.role === "toolResult" && message.toolName === "codemode") {
      total.scripts++;
      const call = calls.get(message.toolCallId!);
      const path = message.details?.fullOutputPath;
      if (call && path) cut.push({ ...call, path });
    }
  }
  total.cut = cut.length;
  total.rereads = cut.filter(({ turn, code, path }) => {
    const next = [byTurn[turn + 1], byTurn[turn + 2]].join("\n"), again = files(next);
    return next.includes(path) || [...files(code)].some(file => again.has(file));
  }).length;
  const last = messages.findLast(message => message.role === "assistant");
  return { ...total, finished: last?.stopReason === "stop" };
}

export interface Run { case: string; rep: number; limit: number; status: number | "timeout" | null; seconds: number }

const usable = (entry: Entry | null) => typeof entry?.type === "string" &&
  (entry.type !== "message" || typeof entry.message?.content === "string" || Array.isArray(entry.message?.content));

/** The model controls these folders, so skip links and special files. */
export function transcript(root: string): Entry[] {
  const base = realpathSync(root);
  return globSync("home/.pi/agent/sessions/*/*.jsonl", { cwd: base }).map(name => join(base, name)).filter(path => {
    try { return realpathSync(path) === path && statSync(path).isFile(); } catch { return false; }
  }).flatMap(path => readFileSync(path, "utf8").trim().split("\n").flatMap(line => { try { const entry = JSON.parse(line); return usable(entry) ? [entry] : []; } catch { return []; } }));
}

/** Includes interrupted sessions. */
export const spent = (out: string) => globSync("runs/*", { cwd: out }).reduce((sum, name) => sum + measure(transcript(join(out, name))).cost, 0);

/** Not the model's fault, such as a rate limit or a killed process: run it again. A timeout counts. */
export function incomplete(status: Run["status"], entries: Entry[]) {
  const last = entries.findLast(entry => entry.message?.role === "assistant")?.message;
  return status !== "timeout" && (status !== 0 || !last || last.stopReason === "error");
}

/** Sessions whose case and repeat ran with every limit, so limits are compared on the same work. */
export const paired = <T extends { run: Run }>(runs: T[], limits: number[]) => runs.filter(({ run }) =>
  limits.every(limit => runs.some(other => other.run.case === run.case && other.run.rep === run.rep && other.run.limit === limit)));
