export const column = (text: string) => [...text].reduce((at, char) => char === "\t" ? at + 4 - at % 4 : at + 1, 0);

/** Match a code fence opener, including one on a list marker line, and return a test for its closing line.
 * `nested` also accepts list markers indented by four or more columns, which need a parent list to be fences. */
export function openFence(line: string, nested = false): ((line: string) => boolean) | undefined {
  // Backticks in the info string make this inline code, not a fence.
  const match = /^([ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(`{3,}(?!.*`)|~{3,})/.exec(line);
  if (!match) return;
  const [, prefix, marker] = match;
  // Text four or more columns past its container is an indented example, not a fence.
  let content = 0;
  for (const { index, 0: gap } of prefix.matchAll(/[ \t]+/g)) {
    const start = column(prefix.slice(0, index));
    const end = column(prefix.slice(0, index + gap.length));
    if (end - start > (index ? 4 : 3) && !(nested && !index && prefix.trim())) return;
    if (index) content = end;
  }
  // A closer may be indented by up to three columns past the list item's content.
  const close = new RegExp(`^([ \\t]*)${marker[0]}{${marker.length},}\\s*$`);
  return line => {
    const found = close.exec(line);
    return !!found && column(found[1]) <= content + 3;
  };
}
