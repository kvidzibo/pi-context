// Match the entire serialized Pi schema, not just field names. A new constraint,
// changed hint or extension-defined schema must never inherit stale instructions.
function schemas(compact: boolean) {
  const string = (description?: string) => description ? { type: "string", description } : { type: "string" };
  const number = (description: string) => ({ type: "number", description });
  const object = (required: string[], properties: object) => ({ type: "object", required, properties });
  const path = (verb: string) => string(compact ? "Relative or absolute." : `Path to the file to ${verb} (relative or absolute)`);
  return new Map([
    ["read", object(["path"], {
      path: path("read"),
      offset: number(compact ? "First line (1-based)." : "Line number to start reading from (1-indexed)"),
      limit: number(compact ? "Max lines." : "Maximum number of lines to read"),
    })],
    ["bash", object(["command"], {
      command: string(compact ? undefined : "Shell command to execute"),
      timeout: number(compact ? "Seconds; set for long commands (default may be 120)." : "Timeout in seconds (optional, no default timeout)"),
    })],
    ["edit", object(["path", "edits"], {
      path: path("edit"),
      edits: {
        type: "array",
        items: object(["oldText", "newText"], {
          oldText: string(compact ? undefined : "Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call."),
          newText: string(compact ? undefined : "Replacement text for this targeted edit."),
        }),
        description: compact ? "One or more non-overlapping replacements. Match each oldText once in the original."
          : "One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
      },
    })],
    ["write", object(["path", "content"], {
      path: path("write"), content: string(compact ? undefined : "Content to write to the file"),
    })],
  ]);
}

const stock = new Map([...schemas(false)].map(([name, schema]) => [name, JSON.stringify(schema)]));
const short = schemas(true);

export function compactParameters(name: string, parameters: unknown) {
  const original = stock.get(name);
  if (original && JSON.stringify(parameters) === original) return structuredClone(short.get(name)!);
}
