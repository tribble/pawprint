// herdr-agent-state-gate.ts — loads herdr's managed Pi integration (lib/herdr-agent-state.ts, kept unedited)
// only when this Pi cannot be on herdr-core. A Pi with HC_TERMINAL_ID never reports to a Herdr TUI pane,
// even when stale HERDR_* metadata came along from the core's environment.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default async function herdrAgentStateGate(pi: ExtensionAPI) {
  if (process.env.HC_TERMINAL_ID) return;
  // The integration reads its environment at import, so import it only after the gate.
  const { default: herdrAgentState } = await import("./lib/herdr-agent-state.ts") as { default: (pi: ExtensionAPI) => void };
  herdrAgentState(pi);
}
