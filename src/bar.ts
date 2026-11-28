import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { terminalSafe } from "./capture.ts";

export interface BarState { saved: number; directory: string; editor: string }

const LABEL = "● capture";
const GAP = 3;

/**
 * One row shown below the editor while capture is on. In fullscreen mode a click on the
 * capture text stops capture and a click on the open label opens the directory; regular
 * mode has no mouse input, so the settings menu offers both.
 */
export function captureBar(theme: Theme, state: () => BarState, stop: () => void, open: () => void): Component {
  // Columns from the latest render: [0, stopEnd) stops, [openStart, openEnd) opens.
  let stopEnd = 0;
  let openStart = 0;
  let openEnd = 0;
  return {
    render(width) {
      const { saved, directory, editor } = state();
      const openLabel = `open in ${terminalSafe(editor)}`;
      // Drop the path, then the count, before dropping the open label.
      for (const detail of [` · ${saved} saved · ${terminalSafe(directory)}`, ` · ${saved} saved`, ""]) {
        stopEnd = visibleWidth(LABEL + detail);
        openStart = stopEnd + GAP;
        openEnd = openStart + visibleWidth(openLabel);
        if (openEnd > width) continue;
        return [theme.bold(theme.fg("error", LABEL)) + theme.fg("muted", detail) + " ".repeat(GAP) + theme.fg("accent", openLabel)];
      }
      // A long command is shortened rather than losing the open action.
      const short = truncateToWidth(openLabel, Math.max(0, width - openStart), "…");
      if (visibleWidth(short) > "open in ".length) {
        openEnd = openStart + visibleWidth(short);
        return [theme.bold(theme.fg("error", LABEL)) + " ".repeat(GAP) + theme.fg("accent", short)];
      }
      stopEnd = Math.min(width, stopEnd);
      openStart = openEnd = 0;
      return [truncateToWidth(theme.bold(theme.fg("error", LABEL)), width)];
    },
    handleMouse(event) {
      if (event.type !== "click" || event.button !== "left" || event.y !== 0) return undefined;
      if (event.x < stopEnd) stop();
      else if (event.x >= openStart && event.x < openEnd) open();
      else return undefined;
      return { handled: true };
    },
    invalidate() {},
  };
}
