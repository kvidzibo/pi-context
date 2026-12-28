import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

export interface Case {
  prompt: string;
  /** The project the model sees. No later history is included. */
  commit: string;
  /** Commit whose tests fail in the project and pass once it is fixed. Read-only when absent. */
  fix?: string;
  tests?: string[];
  setup?(work: string): void;
  /** Left uncommitted, for the model to review. */
  change?(work: string): void;
  expected?(): Record<string, unknown>;
  grade?(answer: string): boolean;
}

export const repo = resolve(import.meta.dirname, "..");
export const show = (ref: string, path: string) =>
  execFileSync("git", ["show", `${ref}:${path}`], { cwd: repo, encoding: "utf8", maxBuffer: 1e8 });
// Exact answers in a fixed shape: matching prose would credit partial ones.
const last = (answer: string): unknown => {
  try { return JSON.parse(answer.match(/\{[^{}]*\}/g)?.at(-1) ?? ""); } catch { return undefined; }
};
const exactly = (expected: () => Record<string, unknown>) => ({ expected, grade: (answer: string) => isDeepStrictEqual(last(answer), expected()) });
const failing = (names: string) => `Tests in ${names} are failing. Find the cause and fix the source. Do not change the tests.`;

const current = "ff380da";
export const cases: Record<string, Case> = {
  history: { commit: "69c9374^", fix: "69c9374", tests: ["history", "menu"], setup: dropOutdatedTest, prompt: failing("tests/history.test.ts and tests/menu.test.ts") },
  sections: { commit: "f98fcac^", fix: "f98fcac", tests: ["startup"], prompt: failing("tests/startup.test.ts") },
  presets: { commit: "0e7b898^", fix: "0e7b898", tests: ["presets"], prompt: failing("tests/presets.test.ts") },
  trace: {
    commit: current,
    prompt: "Read only: trace how the active preset changes a model request, starting at Pi's context_with_system event in src/controls.ts. " +
      "Then end with one flat line of JSON. Give functions as \"name path\", such as \"startupContext src/projection.ts\". Keys: " +
      '"apply": the function that applies the whole preset to the messages. "remove": the exported function it calls to remove excluded startup text. ' +
      '"number": the function that gives each piece of startup text its occurrence number, so exclusions can match it. ' +
      '"describe": the exported function that replaces tool descriptions in the messages. ' +
      '"entry": the customType of the session entry that stores the original startup messages. "resume": the function that reads that entry back.',
    ...exactly(() => ({ apply: "applyPreset src/controls.ts", remove: "filterStartup src/startup.ts", number: "assignExclusions src/startup.ts",
      describe: "applyDescriptions src/descriptions.ts", entry: "context-startup", resume: "restore src/controls.ts" })),
  },
  review: {
    commit: current, change: plantBugs,
    prompt: "Read only: review the uncommitted change to src/startup.ts. It is meant to be a refactor with no behavior change. " +
      "Explain each regression it introduces. Do not report style or issues that were there before. " +
      'End with one line of JSON naming the top-level functions that contain a regression, sorted: {"functions":["branches"]}',
    ...exactly(() => ({ functions: ["assignExclusions", "startupTrees", "visitChildren"] })),
  },
  incidents: {
    commit: current, setup: work => writeFileSync(join(work, "incidents.md"), incidents.map(i => i.text).join("\n\n") + "\n"),
    prompt: "Read only: incidents.md holds incident notes. The wording varies, so read them all. In which incidents was the real cause a credential " +
      "(certificate, token, key or password) that was past its validity? Leave out incidents where that was only suspected. " +
      'End with one line of JSON, IDs sorted: {"ids":["INC-100"]}',
    ...exactly(() => ({ ids: incidents.filter(i => i.hit).map(i => i.id) })),
  },
};

// This old test checks a tool catalog that newer Pi versions no longer build, so no fix passes it.
function dropOutdatedTest(work: string) {
  const file = join(work, "tests/menu.test.ts");
  const source = readFileSync(file, "utf8");
  const start = source.indexOf('test("Pi\'s Codemode loadout keeps'), end = source.indexOf("\ntest(", start);
  if (start < 0 || end < 0) throw new Error("History fixture changed.");
  writeFileSync(file, source.slice(0, start) + source.slice(end + 1));
}

// Three regressions behind harmless renames that touch most of the file.
function plantBugs(work: string) {
  const file = join(work, "src/startup.ts");
  let source = readFileSync(file, "utf8");
  for (const [before, after] of [
    ['    while (at > 0 && node.raw[at - 1] !== "\\n") at = node.raw.indexOf(child.raw, at + 1);\n', ""],
    ["      owners.sort((a, b) => a.raw < b.raw ? -1 : a.raw > b.raw ? 1 : 0);\n", "      owners.reverse();\n"],
    ['    if (message.role === "user") break;\n', '    if (message.role === "user") continue;\n'],
  ]) {
    if (source.split(before).length !== 2) throw new Error("Review fixture changed: " + before);
    source = source.replace(before, after);
  }
  writeFileSync(file, source.replace(/\bowners\b/g, "holders").replace(/\broots\b/g, "trees").replace(/\bchild\b/g, "item"));
}

// About 7,000 tokens of generated prose, so the default 3,000 and 5,000 both cut it
// and the middle has to be read separately.
const services = ["billing", "search", "uploads", "mail relay", "sign-in", "reports", "webhooks", "image proxy"];
const symptoms = [
  "Requests failed for part of the traffic and the error rate alert fired",
  "Customers saw a blank page after about thirty seconds",
  "The queue grew steadily while workers reported nothing unusual",
  "A partner told us that calls had stopped arriving",
];
const suspects = ["a slow database query", "the release from the same morning", "a full disk", "a regional network fault", "a certificate that had run out"];
const expired = [
  "The certificate between the proxy and the service had lapsed overnight",
  "The access token had been issued for ninety days, and day ninety-one was a Sunday",
  "The signing key was only valid until the end of the month",
  "Nobody had renewed the password that the policy retires every quarter",
];
const others = [
  "A retry loop had used up the connection pool",
  "A configuration change pointed the service at the old host",
  "The token was still valid, but its account had lost a permission",
  "The certificate was in date; the clients rejected its new issuer",
  "A log directory had filled the volume",
  "A cache key ignored the locale, so entries overwrote each other",
];
const steps = [
  "The on-call engineer compared the graphs with the previous week, found no change in volume, and then went through the logs of both regions.",
  "Restarting two instances helped for a few minutes, which made the first explanation look right for longer than it should have.",
  "We replayed a captured request against staging, where it worked, and then compared the settings of the two environments line by line.",
];
const incidents = Array.from({ length: 44 }, (_, i) => {
  const hit = [3, 9, 17, 20, 26, 31, 38].includes(i);
  const cause = hit ? expired[i % expired.length] : others[(i * 5 + 1) % others.length];
  const id = `INC-${100 + i}`;
  return { id, hit, text: `## ${id}: ${services[(i * 3) % services.length]}\n\n${symptoms[(i * 7) % symptoms.length]}. ` +
    `At first we suspected ${suspects[(i * 3 + 4) % suspects.length]}. ${steps[i % steps.length]} ` +
    `${cause}. Service was back ${12 + (i * 17) % 70} minutes after the first alert. ` +
    `Follow-up: the ${services[(i * 3) % services.length]} team adds a check and reviews the runbook with support.` };
});

export function prepare(c: Case, work: string) {
  mkdirSync(work, { recursive: true });
  execFileSync("tar", ["-xf", "-"], { cwd: work, input: execFileSync("git", ["archive", c.commit], { cwd: repo, maxBuffer: 1e8 }) });
  for (const name of c.tests ?? []) writeFileSync(join(work, `tests/${name}.test.ts`), show(c.fix!, `tests/${name}.test.ts`));
  c.setup?.(work);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: work });
  git("init", "-q", "-b", "trial");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Initial snapshot");
  c.change?.(work);
}
