export function column(indent: string, at = 0) {
  for (const char of indent) at += char === "\t" ? 4 - at % 4 : 1;
  return at;
}

/** Match a code fence opener, including one on a list marker line, and return a test for its closing line.
 * `nested` also accepts list markers indented by four or more columns, which need a parent list to be fences. */
export function openFence(line: string, nested = false): ((line: string) => boolean) | undefined {
  // Backticks in the info string make this inline code, not a fence.
  const match = /^([ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(`{3,}(?!`)(?!.*`)|~{3,})/.exec(line);
  if (!match) return;
  const [, prefix, marker] = match;
  // Text four or more columns past its container is an indented example, not a fence.
  let content = 0, at = 0;
  for (const [, item, gap] of prefix.matchAll(/([^ \t]*)([ \t]+)/g)) {
    const start = at + item.length;
    at = column(gap, start);
    if (at - start > (item ? 4 : 3) && !(nested && !item && prefix.trim())) return;
    if (item) content = at;
  }
  // A closer may be indented by up to three columns past the list item's content.
  const close = new RegExp(`^([ \\t]*)${marker[0]}{${marker.length},}\\s*$`);
  return line => {
    const found = close.exec(line);
    return !!found && column(found[1]) <= content + 3;
  };
}
