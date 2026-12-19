import { fileURLToPath } from "node:url";

// Deliberately separate from user filenames and automatic model matching.
// Only these packaged files can be selected by an example ID.
export const agentExamples = [
  {
    id: "example:astra", label: "Example · GPT-6.3 Astra",
    path: fileURLToPath(new URL("../examples/gpt-6.3-astra.md", import.meta.url)),
    note: "Includes automatic Git push and PR creation after review.",
  },
  {
    id: "example:delegation", label: "Example · Delegation only",
    path: fileURLToPath(new URL("../examples/delegation.md", import.meta.url)),
    note: "Only delegation rules, for the delegate tool with recon and implement roles.",
  },
];

export const agentExample = (id: string) => agentExamples.find(example => example.id === id);
