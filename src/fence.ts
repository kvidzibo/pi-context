const column = (indent: string) => [...indent].reduce((at, char) => char === "\t" ? at + 4 - at % 4 : at + 1, 0);

/** Match a code fence opener, including one on a list marker line, and return a test for its closing line. */
export function openFence(line: string): ((line: string) => boolean) | undefined {
  // Backticks in the info string make this inline code, not a fence.
  const match = /^( {0,3}(?:(?:[-*+]|\d{1,9}[.)])[ \t]{1,4})*)(`{3,}(?!.*`)|~{3,})/.exec(line);
  if (!match) return;
  const [, prefix, marker] = match;
  // A closer may be indented by up to three columns past the list item's content.
  const limit = (prefix.trim() ? column(prefix) : 0) + 3;
  const close = new RegExp(`^([ \\t]*)${marker[0]}{${marker.length},}\\s*$`);
  return line => {
    const found = close.exec(line);
    return !!found && column(found[1]) <= limit;
  };
}
