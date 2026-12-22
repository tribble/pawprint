// needs-you.ts — on herdr-core, an interactive owner-facing Pi puts what needs the human in Triage's Needs you inbox.
// The model calls needs_you when it needs the human or stops short of their ask during an agent turn; a run that
// settles on an unrecovered model error or output-limit stop, where the model could not call a tool, raises a
// generic line (never the provider's text, which can carry request details) unless an item is already open.
// Nothing is guessed from reply text. Each is Pi's own blocked program status (OSC 7501) from an invisible,
// non-capturing overlay: Pi >= 1.6.0 keeps an overlay's blocked status from show until done(), above
// working/done/error/idle, so it survives turn settlement. Only text the human types clears it; agent traffic and
// settlement do not.
// Observed once on installed Pi 1.10.0 in a pty with PI_PROGRAM_STATUS=1 (no probe kept): the blocked line stayed
// through settlement, sendMessage/sendUserMessage turns and a select dialog (which showed its own line, then
// handed back), and a typed reply cleared it; a retried 503 raised nothing. A confirm dialog opened before
// needs_you in the same tool batch kept its line through settlement and agent turns; the item showed when the
// dialog was answered, and a replacement while shown went through Pi's ui_prompt_end. In regular and fullscreen
// modes the focused component was the CustomEditor except while a picker (/trust, /login's menu, an extension
// select) held the keyboard; the line was withdrawn while /trust was open and came back on Escape, and an item
// requested while it was open waited for Escape. The owner saw an OSC 7501 blocked line in Triage. Herdr's display
// is not tested here. Pickers without a blocked status of their own put no line in Triage.
// hc-delegated launches escalate to their parent instead and get nothing: PAWPRINT_DELEGATED=1, or
// PAWPRINT_FLEET_LEAF=1 on leaves launched before that marker existed. Neither does a Pi outside herdr-core or
// outside the terminal UI.
import { StringEnum } from "@earendil-works/pi-ai";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type Kind = "question" | "permission";
const WIDGET = "needs-you";

export default function needsYou(pi: ExtensionAPI) {
  if (!process.env.HC_TERMINAL_ID || process.env.HERDR_ENV === "1" || process.env.PAWPRINT_DELEGATED === "1" || process.env.PAWPRINT_FLEET_LEAF === "1") return;

  // The item the human should see. It stays until they type a reply, also while it waits to be shown.
  let want: { kind: Kind; message: string } | undefined;
  // The overlay showing it; hidden before its factory runs still closes it once the factory runs.
  let shown: { done?: () => void; cleared: boolean } | undefined;
  // Whether a UI prompt span is open. Pi coalesces nested prompts, ours included, into one span.
  let prompting = false;
  // While an item is wanted, a zero-row widget holds the TUI. Pi's renderers expose getFocusedComponent(), and every
  // configured editor extends CustomEditor; anything else focused (login, trust, a picker) owns the keyboard.
  let tui: unknown;
  const editorFocused = () => (tui as { getFocusedComponent?: () => unknown } | undefined)?.getFocusedComponent?.() instanceof CustomEditor;
  const hide = () => {
    if (!shown) return;
    shown.cleared = true;
    shown.done?.();
    shown = undefined;
  };
  // Pi reports the newest blocked status, so ours waits until no dialog is open: shown over an open dialog, it
  // would mask that dialog. A dialog opened later is newer and keeps priority on its own.
  const flush = (ctx: ExtensionContext) => {
    if (!want || shown || prompting || ctx.mode !== "tui" || !editorFocused()) return;
    const entry: { done?: () => void; cleared: boolean } = { cleared: false };
    shown = entry;
    void ctx.ui.custom<void>((_tui, _theme, _keybindings, done) => {
      entry.done = () => done();
      if (entry.cleared) done();
      return { render: () => [], invalidate() {} };
    }, {
      overlay: true,
      overlayOptions: { nonCapturing: true, visible: () => false },
      blocked: { ...want },
    });
  };

  // Pi renders on every focus change. While something other than the editor takes the keyboard, the item is
  // withdrawn, not just hidden, and comes back when the editor has focus again.
  const request = (ctx: ExtensionContext, item: { kind: Kind; message: string }) => {
    want = item;
    hide();
    if (ctx.mode !== "tui" || tui) return;
    const sync = () => {
      if (shown && !editorFocused()) hide();
      flush(ctx);
    };
    ctx.ui.setWidget(WIDGET, (t) => {
      tui = t;
      return { render: () => (queueMicrotask(sync), []), invalidate() {} };
    });
  };

  pi.on("input", (event, ctx) => {
    if (event.source !== "interactive") return;
    want = undefined;
    hide();
    if (tui) ctx.ui.setWidget(WIDGET, undefined);
    tui = undefined;
  });
  pi.on("ui_prompt_start", () => {
    prompting = true;
  });
  pi.on("ui_prompt_end", (_event, ctx) => {
    prompting = false;
    flush(ctx);
  });
  // An explicit item shows after its tool batch, when a dialog another tool in the batch opened has closed.
  pi.on("turn_end", (_event, ctx) => flush(ctx));

  // As Pi's status reporter does, the latest assistant response decides: a retry or continuation that succeeds is not raised.
  const STOPPED: Record<string, string> = {
    error: "Stopped on a model error before finishing your ask. Check the session, then reply to continue.",
    length: "Stopped when the model hit its output limit, before finishing your ask. Check the session, then reply to continue.",
  };
  let stopped: string | undefined;
  pi.on("agent_start", () => {
    stopped = undefined;
  });
  pi.on("message_end", (event) => {
    if (event.message.role === "assistant") stopped = STOPPED[event.message.stopReason];
  });
  pi.on("agent_settled", (event, ctx) => {
    const line = stopped;
    stopped = undefined;
    // Escape means the human is already here; an open item already says what they must do.
    if (line && !event.aborted && !want) request(ctx, { kind: "question", message: line });
    flush(ctx);
  });

  pi.registerTool({
    name: "needs_you",
    label: "Needs you",
    description: "Put one concise, actionable line in the human's Needs you inbox. It stays there, also after this turn ends, until the human types a reply. A new call replaces the previous line.",
    promptSnippet: "Raise one line in the human's Needs you inbox when you need them or cannot deliver their ask",
    promptGuidelines: [
      "Call needs_you with one concise, actionable line whenever you need the human's input, decision, approval or intervention, including when your reply explains a blocker only they can clear. It pauses only the work that depends on it: continue independent authorized work, and name the blocker in your reply.",
      "Call needs_you before ending any turn that leaves part of the human's ask undelivered, whatever the cause (a failed command, launch, tool, check or service, missing access, or partial delivery), even when you ask nothing and the rest of the turn succeeded. Name what did not happen, e.g. 'PR not opened: push was rejected. Fix access, then reply retry?'",
      "Keep needs_you lines free of secrets, tokens, credentials, personal data and raw error output; the inbox shows them outside this session.",
      "Do not call needs_you for ordinary completion, a failure you already recovered from or are still retrying in this turn, or while waiting on other agents. Stopping with only a plan to retry later still leaves the ask undelivered.",
    ],
    parameters: Type.Object({
      question: Type.String({ minLength: 1, maxLength: 200, description: "One line the human can act on, e.g. 'Approve deleting branch foo?'" }),
      kind: Type.Optional(StringEnum(["question", "permission"] as const, { description: "permission for an approval; question otherwise (default)" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      // ctx.hasUI is also true in RPC mode, which has no terminal inbox.
      if (ctx.mode !== "tui") return { content: [{ type: "text", text: "No interactive terminal: say it in your reply instead." }], details: {} };
      // Pi replaces control characters too; doing it here also refuses a line with nothing visible left.
      const line = params.question.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
      if (!line) throw new Error("needs_you needs a visible line of text");
      // A new item replaces the previous one, so a session holds at most one inbox entry.
      request(ctx, { kind: params.kind ?? "question", message: line });
      return { content: [{ type: "text", text: "Added to the human's Needs you inbox until they reply; it shows once this tool batch ends and nothing else holds the keyboard. Only work that depends on it waits: continue independent authorized work, and name the blocker in your reply." }], details: {} };
    },
  });
}
