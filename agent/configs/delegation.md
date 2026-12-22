# Native delegation

Herdr owns every main, leaf, pane and process lifecycle. Standalone `pi-intercom` owns messaging. There is no headless delegate tool or saved-run controller.

A project Coordinator stays responsive while multiple independent Delivery Leads work concurrently in separate admitted trees. Each Delivery Lead (`delivery-lead`) owns a high-quality change. It launches sequential native worker and fresh reviewer leaves, unblocks them, triggers review, mediates and adjudicates findings, sends valid fixes back to a worker, escalates stuck work and reports results. Neither main writes code. Leaves never launch actors, trigger review or adjudicate their own implementation.

## Owner launch

`launch_agent` reads qualified model, explicit effort and complete role contract from `configs/session-roles.json`. Names are labels, not profiles. Leave `defaultModel` unchanged. Every brief carries the verbatim `Owner outcome:` block and assigned absolute cwd.

When review is needed, choose the opposite model family explicitly: `reviewFamily:"anthropic"` for OpenAI-authored output (including Astra), `reviewFamily:"openai"` for Anthropic-authored output. Only `reviewer` and `reviewer-security` accept it. Their `reviewModels` config selects Opus or Sol respectively; both keep the role's xhigh effort, instruction file and complete contract. Omission keeps the configured default Sol. Invalid selectors or missing configured choices fail before pane creation. The launcher does not infer authorship or change who may commission review.

The launcher submits the task once without waiting for activity, then reads fresh native identity. A successful `prompted` record acknowledges ordered PTY writes, not Pi consumption or execution. Code-leaf admission uses the caller's current native UUID/file/pane and canonical task tree, not launch history. Any live or uncertain launch by the caller into a tree, whatever its role, blocks that caller's later launches there, except review beside its settled retained author. A Delivery Lead relaunch reports the previous Delivery Lead from the parent's own launch records: name, session, pane, last phase and time, with unknown fields marked unknown.

```js
launch_agent({
  name: "implementation",
  role: "worker",
  cwd: "/assigned/admitted/task/worktree",
  task: "Owner outcome:\n<verbatim ask>\n\n<bounded task, acceptance and authority>"
});
// OpenAI-authored output, including Astra; use openai for Anthropic output.
launch_agent({name:"review", role:"reviewer", reviewFamily:"anthropic", cwd, task});
```

After an Opus worker, both shortcut reviews use OpenAI/Sol.
For OpenAI-authored output, including Astra, use `--review-family anthropic` for both instead.

```text
/delegate --role reviewer --review-family openai --cwd "/same/admitted/tree" <name> <task>
/delegate --role reviewer-security --review-family openai --cwd "/same/admitted/tree" <name> <task>
```

Delivery code leaves (worker, reviewer and reviewer-security) require the caller's current native UUID/file/pane, with its session and execution directory in the same linked task tree. A full session the human asked to take over a tree may continue there. The launcher refuses live agents in the tree and the caller's own uncertain launches; only review may run beside the owner's retained author (see Author continuity). It cannot see a closed predecessor's detached commands: the human or replacement checks predecessor and background-command settlement manually before taking over. The launcher reuses the admission lock, refuses legacy claims and other observed occupants, and adds no worktree or persistent writer claim. Only the owner starts the next leaf. Reviewer/security-review leaves can also be launched by the same full main that originally launched a successful isolated fixer/writer delivery in that canonical tree. The launcher verifies original UUID/file ownership and native identity, exclusive admission and absence of live/uncertain predecessors other than the retained author. The parent must separately inspect completion, command results and owned subprocess exits before requesting review. Missing exits or unknown actors block handoff; pane/roster absence or a final assistant answer is not command-closure proof. Worker launches belong to the tree's delivery owner: its Delivery Lead or a human-requested replacement. An uncertain leaf launch blocks the same canonical tree. Independence requires the original caller-owned record and a recorded tree key matching live Git identity. Missing, invalid or mismatched ownership/tree identity blocks across trees. Historical scout records without a tree key remain unknown.

Fixer (trivial configuration only) and writer require an explicit unclaimed linked task tree for repository edits. They use the same exclusive admission/occupancy gate without requiring a nested Delivery Lead. Scout, context-builder, oracle and debugger use their explicit assigned directory. These non-code roles need no nested Delivery Lead. Repository edits stay isolated in linked task worktrees.

An explicit external-only writer (`externalOnly:true`, `/delegate --external-only`) updates external records, such as Linear, from an ordinary assigned task directory. It needs no Git worktree, setup, install, archival or cleanup. The launcher admits it only where Git reports no repository. It refuses unrelated occupants, the caller's earlier live or uncertain launches at that path and any uncertain launch of unknown scope. Keep only the local evidence the task needs in that directory. The writer never edits a repository; repository edits need a writer in a linked task worktree. A reviewer or reviewer-security launched with `externalOnly:true` in that directory reviews only the caller's own external-only writer's fixed candidate. It edits no files or repositories and changes no external records. Only an owner holding the needed external-write authority assigns the writes.

## Author continuity

One author (worker, fixer or writer) keeps a change from its first brief through PR completion. Without a PR, it stays until the whole change is complete. The owner returns review findings to that same session with `herdr agent prompt`. Never launch a fresh author for corrections. Replace an author only when it is lost or unrecoverable, after verifying its settlement.

Review needs a fixed candidate. When the author reports, verify its command and descendant exits, then launch a fresh reviewer. Do not prompt the author while review runs. After the reviewer reports, verify its settlement, close it and send valid findings to the author. Every review round uses a fresh reviewer; the fresh reviewer establishes independence.

The launcher admits review beside the caller's one retained author only when the author's own prompted launch record matches its live pane, session and saved session header and its native status is idle or done. Idle and done show a settled turn, not exited commands; the owner's command check stays a prerequisite. Working, blocked or unknown status, missing or mismatched identity, a second author or reviewer, an unowned or unrelated actor and any uncertain launch still block. No author launch runs beside a live author.

## Checks and review

The owner chooses checks in proportion to the artifact and its risk. The author runs them and reports evidence. Reviewers verify that evidence. Pure prose needs no dependency install or full code suite; it runs the checks its artifact has, such as manifest validation. The owner may check routine prose and trivial configuration itself by reading the complete diff and check evidence; that is owner review, not independent review. Substantive behavior or safety instructions get fresh independent review. After a narrow fix, review the complete correction and the contracts it touches; carry forward earlier coverage only when its baseline and inputs still match. Code keeps the repository's full required checks and review. Staged secret scans and publication authority are unchanged.

## Leaf contract

Execute only the role contract and bounded assignment in your task prompt. Preserve unrelated work and obey the supplied execution venue. Do not delegate, launch panes, trigger review or adjudicate your own implementation. Your role grants no merge, deploy or native lifecycle authority. A PR assignment carries the commits, task-branch pushes and PR updates its outcome needs.

Report changed paths and changed-object links, commands and exits, verification, decisions and remaining risks, concisely. Use ordinary Intercom for decisions. Continue the authorized assignment until it is complete, stopped or genuinely blocked. A question pauses only the work that depends on it: name the blocker, who can resolve it and what work continues. A question does not cancel authorization, and no answer leaves dependent work blocked. There is no automatic resume or retry loop. Report each round once, then remain idle and available: the owner returns review findings to this same session until it closes you. Do not close your pane or worktree.

## Roles

| Role | Qualified model | Native thinking | Assignment |
| --- | --- | --- | --- |
| worker | cloudflare-ai-gateway/claude-opus-5-6 | high | Complete bounded implementation, focused regression coverage and required checks. |
| fixer | cloudflare-ai-gateway/claude-opus-5-6 | low | Trivial configuration only, with required checks. |
| reviewer (default / openai) | cloudflare-ai-gateway/gpt-6.2-sol | xhigh | Independent fresh-context read-only intent and complete-diff review. |
| reviewer-security (default / openai) | cloudflare-ai-gateway/gpt-6.2-sol | xhigh | Separate fresh read-only trust, lineage, authority, credential and lifecycle review. |
| reviewer / reviewer-security (anthropic) | cloudflare-ai-gateway/claude-opus-5-6 | xhigh | Review OpenAI-authored output, including Astra. |
| writer | cloudflare-ai-gateway/claude-fable-5-2 | medium | Requested prose or external records only. Preserve facts and decisions. No code. |
| scout / context-builder | cloudflare-ai-gateway/claude-sonnet-5-6 | medium | Read-only paths, call boundaries, evidence and gaps. No full suites. |
| oracle | cloudflare-ai-gateway/gpt-6.2-sol | high | Concrete technical cause, evidence and smallest repair proposal. No edits. |
| debugger | cloudflare-ai-gateway/gpt-6.3-astra | high | Bounded reproduction and diagnosis. Route code to the owner's worker. |

The launcher includes the selected complete role contract in the actual prompt and passes native `--model` and `--thinking`. Pi clamps effort to model capabilities; verify the effective setting in the native session. Do not change parent effort, invent fallbacks or restrict reviewer tools. Read-only roles are prompt contracts, not a sandbox.

## Messaging and continuation

Use `intercom({action:"status"})` and `intercom({action:"list"})` for real standalone peer IDs. Pawprint claims the native session UUID through the supported identity hook. A rename does not change it. Native replacement uses the new session UUID; resume uses the saved one. Never derive a hashed ID or route by workspace/role label.

Standalone actions are `list`, `list-cwd`, `send`, `ask`, `reply`, `pending`, `status`, `cancel` and `handover`. Use exact IDs and ordinary send/ask/reply. Do not pass bundled-only `scope`, `delivery`, `queueMode` or `last`. Busy delivery is global `steer` or `human-first`, not a per-message option. Model tool requests with `openProjectPaneIfMissing: true` are blocked, including nested codemode calls for send/ask/handover. Explicit human slash commands are a separate native entrypoint; they do not grant model tool authority. Broker acceptance is not proof of recipient persistence or completion.

Immediately before any native prompt or close, run `herdr agent get <recorded-pane>` and verify it still binds that pane to the original recorded session UUID. Missing or mismatched identity stops the action.

End the turn after launch. Reports arrive through Intercom. Inspect with `herdr agent get <recorded-pane>` and `herdr agent read <recorded-pane> --source recent-unwrapped --lines 120`. Continue the same settled native session with `herdr agent prompt <recorded-pane> '<Owner outcome and bounded continuation>'` only while its recorded pane remains open. After independent review, verify and close the reviewer, then return valid findings to the same author. Do not resend a prompt whose delivery timed out with an uncertain outcome.

A leaf that stopped on a model transport error from network loss or laptop sleep is paused, not finished. Its earlier timeout does not prohibit later contact. Recover it once connectivity returns, as in the network interruption section of `managed-code-workflow.md`: inspect what ran, prefer prompting the same settled verified session with its original brief, and replace it only after verifying settlement.

Owners verify final settlement and command/descendant exits before native `herdr pane close <recorded-pane>`. Inspect native state afterward and close only confirmed-owned settled panes. Busy-stop safety is not established; never stop a busy actor as a routine transition. No result, idle label or pane-close receipt proves detached commands exited. Preserve original launch/session/pane and command evidence. There is no automatic retry, restart, question ledger or second actor registry.

## herdr-core host

A run has one host: the one that launched the parent Pi. A Pi in a herdr-core (`hc`) terminal launches, inspects and closes every descendant through `hc` on that core, and sends tasks and continuations through Intercom. Each child is a terminal of its caller's terminal. Start the hc parent in an hc terminal whose core has no `HERDR_*` in its environment. With both `HERDR_ENV=1` and `HC_TERMINAL_ID` set, pawprint's launcher refuses without querying either host. With `HC_TERMINAL_ID` set, pawprint's Herdr name and state reporting stay off. That rule covers pawprint only: hooks outside pawprint, such as a Herdr-installed `~/.pi/agent/extensions/herdr-agent-state.ts`, may still report to Herdr. Changing hosts needs a fresh parent. Launch records from another host or core count as live and block their tree. `/ws`, `/start-ticket` and Herdr worktree workspaces are Herdr-only. On hc, every `herdr` command in these instructions is replaced by this section; no hc owner needs a Herdr TUI operation.

On hc the full launching parent creates each fresh linked task worktree with `configs/hc-worktree.ts create` and removes, with its `remove`, only trees its own receipt still matches, as in the herdr-core paragraph and hc cleanup of `managed-code-workflow.md`. A verified tree the human supplied is admitted as an explicit cwd but stays the human's to remove. Receiving a cwd grants no deletion authority. The launcher only admits an explicit verified cwd and creates or removes no worktree there; it refuses a Coder without one before any Git, terminal or claim. A Delivery Lead or code leaf uses its assigned tree and creates or removes none. Every live terminal occupies its directory, including a plain shell, which may be running a script. `/fleet` hides plain shells from display only. A claim recorded on another host or core stays held; release it from that host.

Pawprint puts `pi session=<UUID> file=<session file>` in Pi's process title at session start and resets it to `pi` at shutdown. hc reads the title live from the terminal's foreground process. The launch record keeps the terminal address (`paneId`), core (`hcCore`) and the launched process (`childPid`). The child joins the caller's Intercom pool at launch, including the default pool. If the caller switches pools before the send, no task is sent and a spawned child stays in the launch pool with its terminal and any claim. After the title appears and the child's session UUID joins Intercom, the launcher rechecks identity and sends the task once through Intercom's extension outbox to that UUID; it never enters argv or terminal input. One 60 s readiness limit covers the title, the Intercom join and that identity check. A missing or disconnected Intercom, a child that does not join in time, or cancellation before the send means no task was sent. `sent` means Intercom accepted it, not that the child ran it. A named outbox refusal is reported as returned. A failure, no result within 60 s, or cancellation after the send leaves delivery unknown. Never resend blindly. The parent closes every hc child; no role closes its own terminal.

Immediately before any continuation or close, verify fresh identity and stop on any mismatch:

```sh
hc server status --json   # core.id equals the recorded hcCore
hc get <terminal> --json  # state "live"; parent is your $HC_TERMINAL_ID; pid, foreground.pid and recorded childPid are equal;
                          # cwd and foreground.cwd resolve to the recorded cwd;
                          # foreground.argv[0] is exactly "pi session=<recorded UUID> file=<its session file>" or "pi session=<recorded UUID>"
```

- Inspect: `hc get <terminal>` and `hc read <terminal> --lines 120`.
- Continue: after the identity check, `intercom({action:"send", to:"<recorded UUID>", message:"<Owner outcome and bounded continuation>"})`. Intercom's normal delivery applies.
- Finish: after settlement and command/descendant exits are verified, rerun the identity check, then `hc kill <terminal>`, then `hc get <terminal>` shows `finished`. A title for any other session, including one started by `/new`, stops the close. A kill receipt does not prove detached commands exited.

A title of `pi`, a cut-off one such as `pi sessio`, or no foreground Pi means no identity proof: the launcher and these checks refuse. A switch shows `pi` until the next session starts. libuv limits the title to the process's original argv size, so only a Pi started with a command line shorter than 47 characters cannot show it; the launcher's children always fit. Keep such a terminal, inspect it, and replace the actor only after verifying it and its commands settled. A parent needs no title: its own check is that its terminal's foreground process is itself, or the shell that started it with Pi as that shell's only child in its foreground process group, as hc's `+` does.
