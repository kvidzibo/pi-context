import test from "node:test";
import assert from "node:assert/strict";
import { normalize } from "../src/normalize.ts";
import { branches, filterStartup, flatten } from "../src/startup.ts";
import { startupPanel } from "../src/tree.ts";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";

test("guideline previews preserve the warning and scope of an ambiguous prompt", () => {
  const base = "<rules>\n- Review\n</rules>\n\n<project_context>\n```\n</project_context>";
  const messages = [{ role: "system", content: base }];
  const preview = { base, sections: [], guidelines: new Map([["- Review", "/review.ts"]]) };
  assert.deepEqual(branches(messages, undefined, preview), branches(messages));
});

test("quoted project instructions stay in their message, not the file or another quote", () => {
  const wrapper = '<project_instructions path="/a.md">\nKeep\nShared\n</project_instructions>';
  const system = { role: "system", content: `<project_context>\n${wrapper}\n</project_context>` };
  const quote = { role: "custom", customType: "quote", content: wrapper };
  const other = { ...quote, customType: "other" };
  const user = { role: "user", content: wrapper };
  const messages = [system, quote, other, quote, user, quote, system];
  const original = structuredClone(messages);
  const nodes = flatten(branches(messages));
  const lines = nodes.filter(node => node.raw === "Shared\n");
  assert.deepEqual(lines.map(({ exclusion: e }) => [e.source, e.occurrence, e.count]), [
    ["file:/a.md", 0, 1], ["message:quote", 0, 2], ["message:other", 0, 1], ["message:quote", 1, 2],
  ]);
  assert.equal(new Set(lines.map(node => node.id)).size, 4);
  const trimmed = (message: typeof system) => ({ ...message, content: message.content.replace("Shared\n", "") });
  assert.deepEqual(filterStartup(messages, [lines[3].exclusion], messages.slice(0, 4)),
    [system, quote, other, trimmed(quote), user, quote, system]);
  const quotes = nodes.filter(node => node.source === "message:quote" && node.raw === wrapper);
  assert.deepEqual(filterStartup(messages, [quotes[0].exclusion]), [system, other, quote, user, quote, system]);
  const saved = { source: "file:/a.md", text: "Shared\n", occurrence: 0, count: 1 };
  assert.deepEqual(filterStartup(messages, [saved]), [trimmed(system), quote, other, quote, user, quote, trimmed(system)]);
  assert.deepEqual(messages, original);
});

test("repeated sections and files share duplicate counts without retargeting on reorder", () => {
  for (const tag of ["rules", 'project_instructions path="/a.md"']) {
    const wrap = (name: string) => `<${tag}>\n${name}\nShared\n</${tag.split(" ")[0]}>`;
    const a = wrap("Alpha"), b = wrap("Beta");
    const system = (...parts: string[]) => [{ role: "system", content: parts.join("\n") }];
    const single = branches(system(a))[0].children[0];
    assert.deepEqual(filterStartup(system(a, a), [single.exclusion]), system(a, a));
    for (const repeated of [system(a, a), system(a, b), system(b, a), [...system(a), ...system(a)]]) {
      assert.deepEqual(filterStartup(repeated, [single.children[1].exclusion]), repeated);
      const lines = flatten(branches(repeated)).filter(node => node.raw === "Shared\n");
      assert.notEqual(lines[0].id, lines[1].id);
      assert.deepEqual(lines.map(node => node.exclusion.count), [2, 2]);
      assert.deepEqual(filterStartup(system(a), [lines[0].exclusion]), system(a));
    }
    const [first, second] = branches(system(a, a))[0].children;
    assert.deepEqual([first.exclusion.occurrence, second.exclusion.occurrence], [0, 1]);
    assert.deepEqual(filterStartup(system(a, a), [second.exclusion]), system(a, ""));
    assert.deepEqual(filterStartup(system(a), [second.exclusion]), system(a));
    const shared = branches(system(a, b))[0].children[0].children[1].exclusion;
    assert.deepEqual(filterStartup(system(b, a), [shared]), system(b, a.replace("Shared\n", "")));
    assert.deepEqual(filterStartup(system(b, a), [single.children[0].exclusion]), system(b, a.replace("Alpha\n", "")));
  }
});

test("an instruction matching the end of its heading targets the body line", () => {
  const system = (body: string) => [{ role: "system", content:
    `<project_instructions path="/a.md">\n## Run tests.\n${body}</project_instructions>` }];
  const leaf = flatten(branches(system("Run tests.\nOther.\n"))).find(node => node.raw === "Run tests.\n")!;
  assert.equal(leaf.exclusion.occurrence, 1);
  for (const gap of ["", "\n"]) {
    assert.deepEqual(filterStartup(system(gap + "Run tests.\n"), [leaf.exclusion]), system(gap));
  }
});

test("section patches replace rather than duplicate the head even before the first user", () => {
  const system = (name: string, shared = "Shared\n") =>
    ({ role: "system", content: "", sections: { rules: `<rules>\n${name}\n${shared}</rules>` } });
  const saved = { source: "section:rules", text: "Shared\n", occurrence: 0, count: 1 };
  const user = { role: "user", content: "Shared\n" };
  const messages = [system("Head"), system("Before"), user, system("After")];
  const lines = flatten(branches(messages)).filter(node => node.raw === saved.text);
  assert.deepEqual(lines.map(node => node.exclusion), [saved, saved]);
  assert.deepEqual(filterStartup(messages, [saved]), [system("Head", ""), system("Before", ""), user, system("After", "")]);
});

test("startup tree boundaries and filtering keep code examples opaque", () => {
  const examples = [
    { code: "```markdown\n# Example heading, not a real section\nexample text\n```\n", wrapped: false },
    { code: "```xml\n</project_instructions>\n<tag>example</tag>\n```\n", wrapped: true },
    {
      code: '````markdown\n```\n# Example heading, not a real section\n</project_instructions>\n<project_instructions path="/fake.md">\n`````\n',
      wrapped: true,
    },
    {
      code: '  ~~~markdown\n# Example heading, not a real section\n</project_instructions>\n<project_instructions path="/fake.md">\n  ~~~~\n',
      wrapped: true,
    },
    {
      code: '    # Example heading, not a real section\n    </project_instructions>\n    <project_instructions path="/fake.md">\n\t# Tab example\n\t</project_instructions>\n',
      wrapped: true,
    },
    { code: "```markdown\n# Example heading, not a real section\n", wrapped: false, unclosed: true },
  ];
  for (const example of examples) {
    const rules = `# Rules\nKeep this rule.\n${example.code}Keep this too.\n`;
    const next = "# Next\nOther rule.\n";
    const before = example.wrapped ? '<project_instructions path="/real.md">\n' : example.unclosed ? "Unrelated preface.\n" : "";
    const after = example.wrapped ? "</project_instructions>\nUnrelated outside text.\n" : "";
    const raw = before + rules + next + after;
    const messages = [
      { role: "system", content: raw },
      { role: "user", content: raw },
      { role: "assistant", content: raw },
      { role: "toolResult", content: raw },
    ];
    const original = structuredClone(messages);
    const roots = branches(messages);
    const nodes = flatten(roots);
    if (example.code.includes('path="/fake.md"') && !example.code.startsWith("    ")) {
      // Literal file delimiters inside a fence cannot be distinguished from an
      // unclosed fence crossing into another file. Do not invent selectable scopes.
      assert.equal(nodes.length, 1);
      assert.match(roots[0].label, /ambiguous source delimiters/);
      assert.equal(roots[0].raw, raw);
      assert.equal(roots[0].source, "prompt");
      assert.equal(filterStartup(messages, [roots[0].exclusion])[0].content, "");
      assert.deepEqual(messages, original);
      continue;
    }
    const source = example.wrapped ? "file:/real.md" : "prompt";
    const ruleNode = nodes.find((node) => node.label === 'heading: "Rules"')!;
    assert.ok(ruleNode, example.code);
    assert.equal(ruleNode.raw, rules + (example.unclosed ? next : ""));
    assert.equal(ruleNode.source, source);
    assert.ok(nodes.filter((node) => node.label.startsWith("heading:")).every((node) =>
      !node.label.includes("Example heading") && !node.label.includes("Tab example")));
    assert.ok(nodes.every((node) => node.source === "prompt" || node.source === source));
    if (example.wrapped) {
      const wrapper = nodes.find((node) => node.source === source)!;
      assert.equal(wrapper.raw, (before + rules + next + "</project_instructions>"));
    }
    const filtered = filterStartup(messages, [ruleNode.exclusion]);
    assert.equal(filtered[0].content, before + (example.unclosed ? "" : next) + after);
    for (let i = 1; i < messages.length; i++) assert.strictEqual(filtered[i], messages[i]);
    assert.deepEqual(messages, original);
    if (!example.unclosed) {
      const nextNode = nodes.find((node) => node.label === 'heading: "Next"')!;
      assert.equal(nextNode.raw, next);
      assert.equal(nextNode.source, source);
      assert.equal(filterStartup(messages, [nextNode.exclusion])[0].content, before + rules + after);
      const tail = nodes.find((node) => node.raw === "Keep this too.\n")!;
      assert.ok(tail);
      assert.equal(filterStartup(messages, [tail.exclusion])[0].content, raw.replace("Keep this too.\n", ""));
    }
  }

  // Malformed examples cannot borrow a terminator or change wrapper balance
  // across files. Keep uncertain ranges whole, including literal tag examples.
  const aOpen = '<project_instructions path="/a/AGENTS.md">\n';
  const aClose = "</project_instructions>\n";
  const b = '<project_instructions path="/b/AGENTS.md">\n# B rules\nKeep B.\n</project_instructions>\n';
  for (const literal of ["Unclosed example\n", '<project_instructions path="/example.md">\n']) {
    for (const following of [b, b.replace("Keep B.\n", "Keep B.\n```sh\nB example\n```\n")]) {
      const aBody = `# A rules\n\`\`\`xml\n${literal}`;
      const content = aOpen + aBody + aClose + following;
      const messages = [{ role: "system", content }, { role: "user", content }];
      const nodes = flatten(branches(messages));
      assert.equal(nodes.length, 1);
      assert.equal(nodes[0].raw, content);
      assert.match(nodes[0].label, /ambiguous source delimiters/);
      // This was the unsafe heading exclusion produced by the old parser.
      const unsafe = { source: "prompt", text: aBody + aClose + following, occurrence: 0, count: 1 };
      assert.deepEqual(filterStartup(messages, [unsafe]), messages);
      assert.strictEqual(filterStartup(messages, [nodes[0].exclusion])[1], messages[1]);
    }
  }
});

test("fences opened on list marker lines stay opaque without disabling other exclusions", () => {
  const saved = { source: "file:/a.md", text: "Omit\n", occurrence: 0, count: 1 };
  const wrap = (body: string) => [{ role: "system", content:
    `<project_context>\n<project_instructions path="/a.md">\n${body}</project_instructions>\n</project_context>` }];
  for (const [first, indent, close] of [
    ["- ```md", "  ", "```"], ["* ~~~", "  ", "~~~~"], ["1. ```", "   ", "```"], ["10) ~~~md", "    ", "~~~"],
    ["  - ```", "    ", "```"], ["- 1. ```", "     ", "```"], ["-\t```", "\t", "```"], ["- ````", "  ", "````"], ["- ```", "", "```"],
    ["- Parent\n    - ~~~sh", "      ", "~~~"], ["1. Parent\n\t- ```", "\t  ", "```"],
  ]) {
    const example = `${first}\n${indent}# Example\n${indent}<tag>\n${indent}${close}\n`;
    const body = `# Rules\n${example}# Next\nOmit\n`;
    const nodes = flatten(branches(wrap(body)));
    assert.deepEqual(nodes.filter(node => node.label.startsWith("heading:")).map(node => node.raw),
      [`# Rules\n${example}`, "# Next\nOmit\n"], first);
    assert.ok(nodes.some(node => node.raw === example.replace(/^.*Parent\n/, "")), first);
    assert.deepEqual(filterStartup(wrap(body), [saved]), wrap(body.replace("Omit\n", "")));
    const view = JSON.stringify(normalize(wrap(body)[0].content + "\n\n<docs>\nRead\n</docs>"));
    assert.match(view, /"tag":"docs"/, first);
  }
  // Inline code is not a fence, so it cannot swallow the rest of the prompt.
  // Neither is a marker in an indented example.
  for (const line of ["- ```npm test``` first", "-\t\t~~~sh", "-     ```", "Text\n\n    - ```"]) {
    const body = `${line}\n\n# Next\nOmit\n`;
    assert.deepEqual(filterStartup(wrap(body), [saved]), wrap(body.replace("Omit\n", "")), line);
  }
  // An unclosed nested fence ends with its indentation.
  const nested = wrap("- Parent\n    - ~~~sh\n      echo hello\n# Next\nOmit\n");
  assert.deepEqual(filterStartup(nested, [{ ...saved, text: "      echo hello\n" }]), nested);
  assert.deepEqual(filterStartup(nested, [saved]), wrap("- Parent\n    - ~~~sh\n      echo hello\n# Next\n"));
  const open = wrap("- ```\n  # Example\nOmit\n");
  assert.match(branches(open)[0].label, /ambiguous source delimiters/);
  assert.deepEqual(filterStartup(open, [saved]), open);
});

test("tools read as text and exclusions show what they save", () => {
  const browser = { path: "/ext/browser.ts" } as ToolInfo["sourceInfo"];
  const tools = [
    { name: "open", description: "Open a page, e.g. a URL. Then wait.", parameters: { required: ["url"], properties: { url: { description: "Absolute URL." }, wait: { type: "number" } } } },
    { name: "close", description: "Close it.", parameters: {} },
  ];
  const roots = branches([{ role: "system", content: "<rules>\n- One\n</rules>", toolsAdded: tools }]);
  const disabled = roots.map(root => root.exclusion);
  const owner = { id: "browser", name: "Browser", path: browser.path };
  const sources = { paths: new Map([[browser.path, owner]]), messages: new Map(), sections: new Map(), rules: new Map() };
  for (const attributed of [undefined, sources]) {
    const { items } = startupPanel(roots, tools.map(tool => ({ ...tool, sourceInfo: browser }) as unknown as ToolInfo), disabled, new Set(), () => {}, false,
      undefined, undefined, attributed);
    const size = roots[1].raw.length + roots[2].raw.length;
    assert.deepEqual(items.map(item => [item.chars, item.savedChars]), [[0, roots[0].raw.length], [0, size]]);
    const group = attributed ? items[1].children![0] : items[1];
    assert.equal(group.preview, "open\nOpen a page, e.g. a URL.\n\nclose\nClose it.");
    const [open] = group.children!;
    assert.equal(open.preview, "Open a page, e.g. a URL. Then wait.\n\nParameters\n· url: Absolute URL.\n· wait (optional): number");
    assert.equal(open.raw, JSON.stringify(tools[0]));
  }
});
