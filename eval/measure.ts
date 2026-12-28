export interface Entry {
  type: string;
  message?: {
    role: string; stopReason?: string; toolName?: string; toolCallId?: string; details?: { fullOutputPath?: string };
    content: string | { type: string; id?: string; name?: string; text?: string; arguments?: Record<string, unknown> }[];
    usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: { total: number } };
  };
}

const files = (text: string) => new Set(text.match(/(?:[\w.@-]+\/)*[\w-]+\.(?:tsx?|m?js|json|md|log|txt)\b/g)?.map(path => path.split("/").at(-1)!) ?? []);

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
  return { ...total, finished: last?.stopReason === "stop", failed: !last || last.stopReason === "error" };
}
