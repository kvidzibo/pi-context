/**
 * Measured on the text added between consecutive requests, compared with the input the provider reported.
 * Claude 5 models took 2.3–2.5 characters per token and GPT models 3.7–4.0, for the same kind of text.
 * Older Claude models are not measured, so they keep the default.
 */
export function charsPerToken(model = "") {
  const claude = /claude-[a-z]+-(\d+)/.exec(model);
  return claude && Number(claude[1]) >= 5 && Number(claude[1]) < 100 ? 2.5 : 4;
}

// The menu, startup table and footer all describe the current model of the one session with a terminal UI.
let ratio = charsPerToken();
export function estimateFor(model: string) { ratio = charsPerToken(model); }
export const currentRatio = () => ratio;
export const toTokens = (chars: number, perToken = ratio) => Math.ceil(chars / perToken);
