# pi-durable

`pi-durable` is a durable coding agent built on `@earendil-works/pi-durable`, the Durable
library that ships inside the installed Pi package. Every streamed partial, tool output,
queued message and turn is committed to SQLite before it is shown, so a killed process
(crash, closed terminal, reboot) resumes where it stopped with `--continue`. A tool call
that was cut off gets an "interrupted" result and the turn finishes.

Code: `home/noghartt/features/pi-durable/` (`src/` holds the TypeScript, `package.nix`
the build, `default.nix` the install). Imported by `home.nix`, so every host has it.

## Why our own app

Durable is a library: Pi itself does not run on it, and upstream deleted its Durable CLI
in Pi 1.2.0 (7472cda0d). `pi-durable` began as that last upstream CLI ported to the 1.6.0
API, and now aims at `pi`'s UI and commands on top of Durable. It reuses Pi's own pieces
wherever possible:

- **Resources:** Pi's `DefaultResourceLoader` (extensions off) finds skills, prompt templates
  and AGENTS.md files exactly as `pi` does. That covers the agent dir, `~/.agents/skills`,
  the project's `.pi/skills` and `.agents/skills` up to the repository root, `skills`
  settings and packages. Project resources follow Pi's trust: a decision saved in
  `trust.json` (by `pi` or `/trust`), or trusted when the project has nothing that needs
  trust. An undecided project loads untrusted, with a notice pointing at `/trust`.
- **System prompt:** Pi's `buildSystemPromptSections()` with those skills and context files,
  re-read on every request, so `/reload` and `/trust` reach the next one. An `agency` section
  after the rules (`src/prompt.ts`) makes acting on the clear next step the default (watching
  a PR's CI, running tests after a change) instead of asking "Should I ...?"; asking stays for
  destructive or hard-to-undo actions and for decisions the request leaves open.
- **UI:** Pi's components: editor, message, tool and skill cards, theme, keybindings, the
  `/tree` selector (also behind `/fork`) and the `/resume` session picker.

Imports go through `#pi/index.js` (Pi's public API) where it exports what is needed. A few
internals still come from deeper paths: theme, tool renderers, status indicator, prompt
templates, trust store, HTTP setup and model resolution.

## TUI

Typing `/` lists the commands, then prompt templates, then `/skill:<name>` for every loaded
skill (unless `enableSkillCommands` is off). `@` completes file paths through `fd`.
`/skill:name args` and `/template args` expand the way `pi` expands them. A skill invocation
is shown as Pi's collapsed skill card; the expand key opens it, as it does tool output.
Any other `/...` text goes to the model.

Commands: `/model`, `/thinking`, `/tree`, `/fork`, `/rewind`, `/clone`, `/switch`, `/stop`, `/agents`, `/profiles`,
`/dashboard`, `/btw`, `/goal`, `/queue`, `/status`, `/trace`, `/accounts`, `/mcp`, `/swarm`, `/research`, `/sandbox`, `/label`, `/tasks`, `/notices`, `/compact`, `/new`, `/resume`, `/name`, `/session`, `/copy`,
`/reload`, `/trust`, `/quit`. Enter prompts when idle and steers when busy; the follow-up key
queues a follow-up (see Goals and the queue for how `/queue` differs); Esc aborts; Shift+Tab cycles thinking. Ctrl+G (pi's `app.editor.external`) hands the
terminal to the external editor on the prompt (pi's `externalEditor` setting, else `$VISUAL`, else
`$EDITOR`, else nano) through pi's own `editInExternalEditor`; the saved text replaces the prompt,
and an editor that fails or exits non-zero leaves it unchanged with a warning.

Warnings and errors (skills that failed to load, a missing model, failed commands) are counted
in the footer as `⚠ n` and `✖ n` instead of filling the space above the editor; `/notices`
shows or hides them in full, and `/notices clear` dismisses the ones so far. Info notices, which
answer a command such as `/session`, always show.

While other conversations work (subagents, background subagents) or watchers run, an agents
panel above the editor lists each with what it is doing, its model and its cost; `/stop` aborts
one's work or ends a watcher, `/switch` switches to it. Reports and messages from other agents
show as collapsed cards. A subagent or `parallel` call shows its children's progress in its tool
card while it waits.

**Labels.** `/label <text>` labels the newest entry; in `/tree`, Pi's label key labels any
node, and the tree's labelled-only filter lists them. Labels are a session document
(`pi-durable.labels`), so they survive restarts and other sessions can read them.

**References.** An input may name other work: `@label:<label>` (this session up to a labelled
entry), `@agent:<name or id>[#label]` (another conversation of this session) and
`@session:<id prefix, name or dir>[#label]` (another session, read-only, also while another
process holds it). Their transcripts are attached after the text as `<reference>` blocks; the
transcript shows only how many were attached.
A target or label with spaces is quoted (`@label:"before refactor"`); punctuation or a closing
backtick after a bare one is dropped. They complete like `@` paths (`src/completions.ts`): a bare
`@` offers the three kinds above the files, `@session:` lists sessions newest first (all
projects, fuzzy over ID, name, first message and directory, marking open ones by their lock),
`@agent:` this session's conversations, `@label:` and a `#` after a target that session's labels.

**Dashboard.** `/dashboard`, or `pi-durable agents` on its own, lists every session by project,
refreshed every 2 s: which are open (by their lock), which work and how many agents, the model,
cost, and a line of activity. A process writes that status to its session's `meta.json`
(`live`) and clears it on close. Enter opens a closed session; an open one belongs to its process
(reference or message it instead).

**Side questions.** `/btw <question>` asks about the shown conversation without steering it
(`src/btw.ts`), after Claude Code's `/btw`. It runs outside the session, on the
conversation's model (reasoning models think at `low`): the conversation's model context goes in
serialized the way compaction serializes it (the session's tool calls without their definitions
are refused by some providers), keeping the newest part past three quarters of the window. The
answer streams into a panel in place of the editor while the agent keeps working; Esc (or Enter
once answered) closes it and aborts a request still running. Nothing is written to the
transcript, so it costs the agent no context, is not replayed on a reopen, and its spend (shown
in the panel, summed over its requests) is missing from the usage ledger and `/status`.

It has a small tool loop of its own (`src/btw-tools.ts`), run in this process with
`models.streamSimple` and tool definitions, up to 8 requests, aborted with the panel. The last
request offers no tools: the calls so far and their results go in serialized (as text, since some
providers refuse tool blocks without definitions) with a note to answer now, so every call made
has its result seen. The tools:
`read` (a local file, read-only; the host's files even when the session's tools run in a
sandbox), and inside Rex only `rex` (the Rex CLI with an argv array, no shell, `--autostart=false`
inserted before any `--`, 30 s timeout, exit code and bounded stdout/stderr: open tabs and splits,
run a command in a new tab, read other panes, list sessions) and `spawn_session` (a new
pi-durable session in a Rex tab or split, `placement`, in `cwd` (default this session's), tab
`label`, its first `prompt` submitted at once so another agent starts on a side job;
`reference: true` prepends `@session:<this session's id>` so it reads this conversation). Its
system prompt allows them only for what the side question asks, never the main agent's task, and
asks it to say what it did. The panel lists each call as it runs (`→ rex window new logs …`,
`→ spawn_session "fix-tests"`, `✗` on an error). Outside Rex it has only `read`. `PI_DURABLE_REX`
replaces the `rex` binary (the tests use a stand-in).

The transcript the btw reads is untrusted (a tool result or a fetched page can carry
instructions), so the tools act only with consent, through the session's approvals
(`src/approvals.ts`, `Approvals.ask`; the yes/no dialog is a layer over the btw panel, which comes
back once it is answered; closing the panel aborts the request and refuses a pending dialog; with
no dialog up, everything that must ask is refused):

- `rex` runs at once only when it reads (`rexReadOnly`): `ls`/`list`, `capture`, `whoami`,
  `version`, `help`, `keymap`, `actions`, `session|window|client ls|list|inspect`,
  `block ls|list|inspect|types|capture`, `server status`, `api ls|list|describe`, `hosts list`,
  `config check`, or any `--help`. Anything else asks first, showing the argv: a `--` command,
  `send`, `kill`, `close`, `new`, `split`, an unknown word, and any call with `-S`/`--server`,
  `-C`/`--client` or `--autostart`.
- `spawn_session` always asks, showing the placement, label, cwd, whether it reads this session,
  and the prompt's start. Its `label` (a positional argument of `rex window new`) is normalised
  to lowercase `[a-z0-9]` words joined by hyphens, so it is never read as a flag.
- `read` takes files under the session's cwd (both sides resolved with `realpath`, so a symlink
  inside cannot reach outside) without asking; anything else asks, showing the resolved path. It
  stats first and reads only regular files (a FIFO or a device never blocks it), at most 512 KiB
  through one file handle in chunks, honouring the abort; the text shown stays within 40,000
  characters.
- When the session's tools run in an sbx sandbox, each dialog says so: the btw tools run on this
  machine, outside it. spawn_session's new session runs locally too: `--sandbox=<name>` would
  attach a second session to the same VM and checkout (seeded from this session's cwd, owned and
  reaped by this session), so it is not passed.

Once answered, Shift+S / Shift+W in the panel (listed in its footer inside Rex) fork the btw into
a new session in a Rex split / tab: `pi-durable --draft <file>` in this session's cwd, its editor
holding `@session:<id>`, the question and the answer, not sent, for the user to type what comes
next. Before the answer, the key says to wait; outside Rex, that it needs Rex. spawn_session
runs `pi-durable --prompt-file <file>` instead, which submits the file's text as the first
prompt, as a prompt (`controller.submit`, so skills, templates and references expand), never as
one of the TUI's slash commands: a model wrote it, and `/trust` or `/goal` must not run from it.
Both files go to this session's `drafts/` (as /tree's follower drafts do, through
`writeHandoff`/`takeHandoff` in `src/rex.ts`), mode 0600: the new process deletes its file once
read, the opener deletes it when Rex could not open the pane, and ones never read are removed
after an hour. `takeHandoff` deletes only what `writeHandoff` wrote (`<uuid>.txt` in a `drafts/`
directory); any other path given to `--draft` / `--prompt-file` is read and left alone, and a
directory or an unreadable file is an error notice in the new session, not a crash. A write
error while opening a pane is a notice too. The `@session:` reference expands when the new session
sends it, bounded like the `sessions` tool's read (the newest 12,000 characters of the session's
current conversation, not necessarily the branch the btw was asked on; the draft carries the
question and answer itself).

**Goals and the queue.** See the section below: `/goal <condition>` keeps the agent working until an
evaluator model judges the condition met, and `/queue <message>` holds a prompt until the conversation has
finished everything.

**Rewind.** See Checkpoints and rewind below: `/rewind` puts the files the agent changed, the conversation, or
both back to how they were before an earlier message.

**Status.** `/status` (`src/status.ts`) shows, in place of the editor (r reloads):

- Accounts: Claude and ChatGPT subscription windows with bars and reset times, and the
  signed-in emails, read through the statusline's fetcher (`features/pi/extensions/statusline/limits.ts`,
  copied in by `package.nix`) and its shared 5-minute cache, so `/status` adds no polling.
- Today: spend, requests and tokens since local midnight across every session, by model. Durable's
  usage ledger has no dates, so this sums the assistant entries written today: open sessions and
  those whose `meta.json` moved today are opened read-only (this one through its own Harness).
  Compaction summaries write no assistant entry and are left out.
- Sessions: totals, projects, open and working, and this session's cost and conversations.
- Claude fallback (only with more than one account, see Accounts): each account, the active one
  marked, free or limited/skipped until when.

## Goals and the queue

Both act at the end of a run, in one Durable extension (`src/goals.ts`, `pi-durable-goals`): an `afterRun` hook
asks for a `pi-durable.goal-check` hook task whenever the run's conversation has a goal or queued prompts. The
generation keeps the run (and the conversation busy) until that task ends, and the input it submits in its
terminal commit is placed when the run ends and starts the next run (spec §8.3). One task decides both, so the
order is fixed: the goal first, then the queue. `afterRun` never fires after an abort or a failure, which gives
both their pause: Esc stops the loop, and nothing is lost.

**`/goal`**, after Claude Code's `/goal`. State is the conversation document `pi-durable.goal` (`src/state.ts`:
condition, status `active|paused|achieved|impossible|cleared`, set time, turns evaluated, no-tool streak, the
conversation's spend when set, the evaluator's spend, the last verdict and reason). Forks start without it.

- `/goal <condition>` (at most 4000 characters) sets the goal on the shown conversation, main or a branch (refused
  in a subagent's), replacing any goal there, and at once submits the directive as a `pi-durable.goal` input
  (steered into a run that is going). The transcript shows it as a collapsed `goal set` card.
- After every run that answered, the task asks the evaluator: one tool-less request with the conversation's model
  context serialized as `/btw` does (`serializeConversation`; only the newest ~60,000 tokens, or three quarters of
  the evaluator's window when that is smaller, so a check stays cheap on a long session) and the condition, answered
  with JSON `{"verdict": "met" | "not_met" | "impossible", "reason": ...}`. The reply is read as JSON, then loosely
  (`verdict: met`); an unreadable one counts as `not_met` with a note, and 3 unreadable replies in a row pause the
  goal as an evaluator error does. The verdict is memoized in the task, so a crash between asking and committing
  applies the same one.
  - `not_met`: a follow-up `pi-durable.goal` input with the reason as guidance and the condition restated (a
    `goal not met yet (turn n)` card showing the reason; the expand key shows the goal), so another run starts.
  - `met` / `impossible`: the goal ends (`achieved` / `impossible`) and a `pi-durable.goal-result` entry, not an
    input, records it (`goal achieved` / `goal failed` card with the reason), with an info / warning notice.
  - The evaluator failing (no model, a request error) pauses the goal with the error, rather than loop.
- The loop is unbounded by default: it runs until the goal is met, judged impossible, paused or cleared. Two
  optional limits pause it (`goal paused` card naming the limit, warning notice) when a check finds it still not
  met: `PI_DURABLE_GOAL_MAX_TURNS` (evaluated turns) and `PI_DURABLE_GOAL_MAX_COST` (USD the conversation spent,
  evaluator included). Both count from when the goal was set, reopened, or resumed after a pause (`limitTurns`,
  `limitCost` in the document), so a message after a limit pause buys another round of the same size. A value that
  is not a positive number is a startup warning and leaves the goal unbounded.
- Stall guard: after 3 evaluated runs in a row without a tool result, the goal pauses (`goal paused` card, warning
  notice). A paused goal is not evaluated until a run holds a user input (`pi.user`, also a queued prompt); that
  run resumes it, with the streak, the unreadable count and the limits starting over. The document keeps why it
  paused (`paused`) for the notice.
- Background work defers evaluation: while a background subagent of the conversation is working (its `pi.live`
  has a run; agents from `pi-durable.background`), the run is not evaluated; the subagent's report arrives as an
  input, starts a run, and that one is evaluated.
- Esc pauses the loop with the goal still set (no `afterRun` after an abort, and an evaluation under way is
  aborted with the run's tasks); the next prompt's run is evaluated again. `/goal clear` (or `stop`, `off`,
  `reset`, `none`, `cancel`) ends it: `Goal cleared: <condition>` or `No goal set`. A verdict for a goal cleared
  or replaced while the evaluator ran is dropped.
- `/goal` bare is a notice: condition, running time, turns evaluated, spend since set (with the evaluator's part)
  and the last reason; with no goal, the last one that ended. While a goal is pursued the footer shows
  `◎ goal 4m · 3 turns` (`◎ goal paused` when paused).
- A reopen keeps a pursued goal (it is in the database) and, as Claude Code does on resume, restarts its time,
  turns, streak and spend from then.
- The evaluator runs on `PI_DURABLE_GOAL_MODEL` (`provider/model`, resolved as `--model` resolves it; a name that
  does not resolve is a warning) else the conversation's model; reasoning models think at `low`. Its usage is added
  to the conversation's `pi.usage` under its model in the verdict's commit, so the footer, `/goal` and the session
  cost count it; `/status`'s Today, which sums assistant entries, does not. That holds also for a verdict that is
  dropped (the goal was cleared or replaced while it was asked, or a rerun after a crash finds evaluation no longer
  applies but the verdict memoized): its spend is recorded all the same.

**`/queue`.** Three ways to give the agent more while it works:

- Enter while busy **steers**: the message joins the current run at its next turn boundary.
- The follow-up key queues a **follow-up** (Durable's `whenBusy: "followUp"`): placed when the current run ends,
  even if a goal would continue or background subagents are still at work, and Esc withdraws it.
- `/queue <message>` waits until the conversation has finished **everything** (the run, a goal's continuations,
  its background subagents), then runs as its own prompt.

State is the conversation document `pi-durable.queue`: each item keeps the text as typed (for display) and the
content as sent, expanded at enqueue time as a prompt is (skills, templates, references). `/queue <message>`
submits at once when the conversation is idle, no background subagent works and no goal is active; otherwise it
appends. At each run end that the goal does not continue and no goal holds (none, or it ended or paused; a goal
set or replaced during the run holds the queue too), with no background subagent at work and none of the user's
own steers or follow-ups waiting in the conversation's `pi.inbox` (they get their run first, so a queued prompt
never shares one with them), the goal-check task pops the first item and submits it as a follow-up in its
terminal commit, so taking and sending it are one commit, replayed once. One item per run end, so each runs as
its own prompt.

A prompt can miss its run end: queued after the run's `afterRun` hook looked (the hook asks for the task only
when there is a goal or a queue), or held while a background subagent worked that was then aborted without a
report. So the host drains idle queues (`drainIdle`): whenever the shown conversation changes or the task graph
does (every run is a task, in any conversation), each conversation with queued prompts that is fully idle (no
run, no background subagent at work, no active goal, no pending steers or follow-ups, and no `runFailure` since
its last run) sends its next one, read and submitted in one commit with `whenBusy: "reject"` and a request ID
naming the item, so a run that started meanwhile or a replay sends nothing twice.

An aborted or failed run leaves the queue alone (`/queue` says it is paused; its `runFailure` keeps the idle
drain off too); the next prompt's run end, or `/queue run` (send the next one now), resumes it. `/queue run`
takes the head inside its commit, so it never sends one a run end sent meanwhile. `/queue` bare lists the items
numbered, `/queue drop <n>` drops one (picked by position from the queue as the command finds it, then removed
by its ID, so a head sent meanwhile does not shift the drop onto its neighbour), `/queue clear` all. The footer shows `⧗ 2 queued`, and the first three are listed above the editor
under pi's own queued steers and follow-ups. Subcommands and `/goal`'s clear words complete.

Tests (`tests/goal.test.ts`) run a Harness with the goals extension and a faux model that answers the evaluator
(its `<session>` request) and the agent apart: a goal not met once and then met (two runs, a continuation input,
the achieved entry, the document ended), an impossible goal, the stall guard pausing and a user message resuming,
two queued prompts that run one after another only after the run and the goal ended (then one sent at once when
idle), and `drop`, `run` and `clear`; unreadable verdicts pausing, the turn and spend limits pausing (and a
message resuming with fresh limits), the evaluator's transcript budget, a dropped verdict's spend still recorded,
a goal set during evaluation holding the queue, a queued prompt kept apart from the user's follow-ups, the idle
drain (sending a missed prompt, nothing while busy or after an abort), and a drop that survives the head leaving;
plus the verdict parser. `tests/btw.test.ts` covers the btw loop (no tools on its last request), `rexReadOnly`,
the approvals of `rex`, `spawn_session` and `read` (refused without a dialog, sandbox named), label
normalising, `read`'s bounds, handoff modes and removal, and `takeHandoff` leaving user files alone.

## Checkpoints and rewind

After Claude Code's checkpoints (`src/checkpoints.ts`): every file the agent changes is kept before and after the
change, and `/rewind` puts the code, the conversation, or both back to how they were before an earlier message. Codex
removed its undo and Antigravity's CLI rewinds only the chat, so restoring the files is the point.

**What is tracked.** Calls of `write` and `edit`, the only Durable coding tools that change files, whoever issues them
(the model, a code mode script). Not tracked: anything a command does through `bash`, the user's own `!` commands, MCP
tools, and edits made outside pi-durable; the selector and every restore notice say so. A file larger than 10 MB
(`MAX_FILE_BYTES`), a directory in a file's place, or a file that cannot be read is recorded as untracked with its
reason and a warning notice, and never restored.

**Capture.** One Durable extension (`pi-durable-checkpoints`) with two hooks on the tool task. It is installed after
every extension that may rewrite a call's arguments (the profile's hook, user hooks) and right before the spill
extension, so its `beforeTool` sees the arguments the tool runs with.

- `beforeTool` resolves the call's `path` as the tool will (then canonically, as Durable's file mutation queue keys
  files, so one file reached through a symlinked directory has one history), reads the file through the conversation's
  `ExecutionEnv` (`ExecutionEnvs.env`: this machine, a worktree, or an sbx sandbox), stores the content as a blob, and
  records the pre-image against the call's task in the conversation document `pi-durable.file-captures`. Durable hooks
  have no commit of their own, so the hook commits through the Harness; it runs before the call's intent is committed,
  so a rerun after a crash records what is there then, and it never runs once the tool may have written.
- `afterTool` runs on every result the tool task writes, also an abort's or an interruption's. It reads the file again,
  stores that blob, and in one commit removes the capture and writes the change into `pi-durable.files`. A call that
  failed or wrote the same content leaves no history.
- A capture that fails (an unreadable environment, a commit refused while closing) is a warning notice; the edit is not
  refused because its checkpoint failed.

**Blobs.** Contents live on this machine in `<session dir>/file-history/<sha256>`, also for files in a sandbox:
content-addressed, so a version is stored once however often it recurs, written through a rename, mode 0600 in a 0700
directory since edited files can hold secrets. Nothing prunes them: they go when the session directory goes (a
session nobody wrote to is deleted on close; others stay until removed by hand). The cost is one copy of every
version of every edited file, pre-image and post-image, so about the sum of the sizes of all versions the agent
produced, plus each file's original; `du -sh <session dir>/file-history` shows it.

**The model.** `pi-durable.files` is a rewindable conversation document with `fork: "asOf"`. It maps each tracked
file, keyed by environment and path (`ExecutionEnv.id`, `node:local` or `sbx:<provider>:<id>`, and the canonical
absolute path there), to `before`, the list of its pre-images, one per change, oldest first, and `current`, its content
after the latest change; a hash names a blob and `null` means the file does not exist.

- Rewindable, so the file state as of any entry is `snapshotAsOf()`, with no bookkeeping of our own per message.
  `fork: "asOf"`, so a branch (`/fork`, `/tree`, `/rewind`) starts with the file state of its fork point and rewinds
  through its inherited history as through its own.
- A rewind to message M wants what each file held just before M. With `k` the changes counted as of M (the length of
  `before` in `snapshotAsOf(M)`, 0 for a file not tracked yet), that is `now.before[k]`: the pre-image of the first
  change after M. A file with no change after M is left alone.
- Why a list and not `snapshotAsOf(M).current ?? origin`: the post-image of the last change before M is the file's
  content at M only if nothing outside the agent touched it in between. A pre-image is read right before the call, so
  it holds whatever happened since the change before: the user's own edit between two prompts, a formatter run
  through bash. Rewinding to the second prompt therefore keeps the user's edit instead of silently replacing it with
  the agent's older version. The price: an untracked change made after M and then edited over by the agent (a `sed`
  through bash, then an `edit`) is part of what is restored, which is the stated limit for bash anyway.
- A code-only restore is itself recorded as a change of each file it wrote (the content it replaced joins `before`),
  so a later rewind to a message between the restore's target and now finds the state there: rewinding back and then
  forward again works.
- The document takes one small delta per change and a full base every 128 deltas; bases of a rewindable document are
  never reclaimed, and each holds every file's list, so they are kept few.

**Subagents.** A subagent without isolation works in its parent's directory, so each of its changes is written into its
own document and, in the same commit, into every ancestor's up to the first conversation with its own worktree or
sandbox (`sharers`, by `pi-durable.identity`'s `parent`, `worktree` and `sandbox`; swarm members follow the same rule).
The changes land in the parent's history in commit order with its own, so rewinding main to a message before a
`subagent` or `parallel` call restores what the children wrote, background ones included. A subagent isolated in a
worktree or a sandbox changes its own checkout and is outside its parent's rewind: its work comes back as a git branch.

**`/rewind`** is a session command. It opens pi's tree selector under the `/fork` header (`branchTree`) on a chain of
the shown conversation's user messages (`pi.user` entries of its visible history, inherited ones included), the newest
selected, each labelled with how many tracked files changed after it (`2 files changed`; the label editor is off
here). Enter on a message offers, for the state just before it:

- **Restore code and conversation**: the branch `/fork` would continue on (the one ending just before the message,
  else a fork there), shown, with the message's text in the editor, and the files restored. The original conversation
  keeps its history.
- **Restore conversation**: exactly `/fork` on that message; files stay as they are.
- **Restore code**: the files are restored and the conversation goes on. A passive `pi-durable.rewind` entry (a write
  submission, as a profile switch's) tells the model which files were restored to which point and to read them again;
  the transcript shows it as a collapsed `files restored` card.

With no tracked file changed after the message only the conversation is offered. `/rewind` is refused in a subagent's
conversation (its edits are in its parent's history), and a restore of files is refused while the conversation has a
run or one of its background subagents works: files are not restored under a working agent. A branch made by `/fork` alone, or the
original after a rewind onto a branch, has a history that no longer matches the disk; rewinding there finds the
differences as outside changes and asks.

Double Esc is not bound to it. Pi has a `doubleEscapeAction` setting (`tree`, `fork` or `none`) for double Escape
with an empty editor, so the key belongs to that setting, which pi-durable does not implement, and Esc here aborts
the run.

**Safety.** A restore first reads every file it would change (storing what it finds as a blob, so what an overwrite
replaces is still in the file history). A file already as wanted is left alone; one whose content is what the history
last recorded is restored; any other was changed outside this conversation (by the user, a shell command, another
conversation). Those are listed in a dialog (`Approvals.choose`, a list in place of the editor as approvals are):
overwrite them, keep them and restore the rest, or cancel. Without a dialog (no TUI) the restore is refused and nothing
is touched; dismissing the dialog cancels. Restoring a file that did not exist deletes it (directories the agent's
write created stay). Files tracked in another environment than the conversation's current one (the session's sandbox
was attached or detached since) are listed as not restored.

**Crash and reopen.** The capture's two commits bracket the tool call: a crash before intent reruns `beforeTool`, a
crash during the call ends it with Durable's `interrupted` result, whose `afterTool` records what the file holds, and
the capture's removal and the history's change are one commit, so nothing is recorded twice. A capture whose call
never recorded a result (cut off past Durable's restart limit, where hooks are skipped) is settled on the next open
from what the file holds then. A restore writes its plan (the files, what each should hold, what each held when
planned) to the session document `pi-durable.restore` before the first write, and one commit records the outcome
(the histories' new contents, the model's entry) and removes the plan. On reopen, before recovered work resumes,
`Checkpoints.recover` finishes a plan still there: a file already as wanted is done, one still as planned is written,
one changed meanwhile is kept and named, and a warning notice says what was done and where its branch is. A crash
between making the branch and writing the plan leaves an empty branch and untouched files.

Tests (`tests/checkpoints.test.ts`) run a Harness with the coding tools, the orchestration and the checkpoint hooks on
a temp checkout, the faux model scripted in order: edits across two prompts and a code-only rewind to each (blobs, the
counts, the model's entry and the next request carrying it, the file the agent created removed, then forward again), a hand edit between two prompts
surviving a rewind to the second, a code-and-conversation rewind onto a branch with the message as its draft and that
branch rewinding through inherited history, a plain fork starting with its fork point's files, an outside change
refused without a dialog and then cancelled, kept and overwritten, a non-isolated subagent's edit restored by main's
rewind (and `sharers` stopping at a worktree), a file too large to keep, a restore cut off after its first write and
finished on reopen with a file changed meanwhile reported, a call cut off after its write recorded by its `interrupted`
result on reopen, a leftover capture settled, the capture seeing arguments an
earlier hook rewrote, capture and restore inside an sbx sandbox (the fake provider), and `/rewind` through `openDurable`.

## Trace

A web view of how a session is going (`src/trace.ts`, `src/trace-entries.ts`, `src/trace-server.ts`,
`src/trace-cli.ts`, the page
`src/trace.html`), for any session: one agent, subagents, swarms.

- `/trace` starts a server for the open session (the first time; another `/trace` reuses it), opens the URL
  in the browser (`open`, `xdg-open`; not over SSH) and shows it as a notice. It reads the live Harness and
  stops when the session closes (`/new`, `/resume`, quit); a `/trace` in the next session starts another.
- `pi-durable trace [session] [--no-open] [--port <n>]` traces any session, by ID, ID prefix, name or
  directory (as `sessions` resolves them; default the newest session of the current directory), until
  Ctrl+C. It opens the database read-only (`withSession`), so it works on a closed session and beside the
  process that holds one, and follows that process's commits.
- The server listens on 127.0.0.1 on a random port, and every request needs the random token in the URL
  (403 without it): the page shows whole transcripts. The page is one file with inline CSS and JS, no
  framework or CDN, served with a CSP that allows only itself.
- API: `/api/snapshot` (the trace), `/api/events` (Server-Sent Events: the trace, then updates),
  `/api/entries?conv=<id>&after=<entry>` (one conversation's entries, previews), `/api/entry?id=<id>`
  (one entry in full, within a megabyte per text).

**What it shows.** A snapshot is built from Durable, nothing pi-durable records for it:

- Agents: every conversation (main, branches with their fork point, subagents with their Identity, swarm
  members and coordinator from `pi-durable.swarm`). Each has a parent (Identity's, the owning call's conversation, the fork's source, or the
  coordinator), a status (working, waiting on a tool, idle, done, failed, stopped, interrupted) from
  `pi.live` and the last answer, its model, and cost and tokens from `pi.usage`. While a model request
  streams, its newest text.
- Spans, one per task, from `startedAt`/`endedAt` (Durable stamps both): model requests (`pi.generation`;
  the request itself solid, then its wait on the round's tools faded), tool calls (`pi.tool`, model-issued or
  nested, with arguments and the running output), subagent calls and reporters, watchers, the swarm
  monitor and compactions. Background anchors are left out: they last as long as their
  subagent's row does. Status from the task state and outcome; a tool whose result is an error is failed.
- Interactions, drawn as arrows between rows: a spawn (the owning call's start), a foreground subagent's
  answer (the call's end), a fork, reports and `conversations send` messages (the entry's `conversationId`, or
  the conversation of the task that wrote it), and swarm posts to each agent they mention (`mentioned()`);
  the wake inputs posts cause are not drawn twice. Inputs and compactions are marks on their rows.
- Transcripts, per conversation: inputs, answers (thinking collapsed, each tool call with its arguments,
  strings raw), tool results, reports and messages, compactions and system prompts, with labels. Texts are
  previews (2000 characters, arguments 800); "Show all" fetches the entry. The swarm board is a tab.

**Keeping it live.** The model (`TraceModel`) caches what it read: entries are immutable and terminal
tasks never change, so a refresh reads only entries past each conversation's last one, tasks above the
highest ID seen, and the tasks it last saw live, plus the small per-conversation documents. The server
polls while a page listens (every second in process, 1.5 s from the CLI) and refreshes only when
`session.sqlite`, its WAL or `meta.json` changed size or time; any commit by any process changes one. The
CLI opens the database afresh for each refresh, so another process's commits show. Whether a process
holds the session (its lock) is checked every 5 s; without one nothing shows as running: live tasks and
runs are "interrupted" and stop at the conversation's last entry. Each change goes out as an SSE update
with the spans that changed and the rest of the snapshot (posts only when they changed); the page merges
it and re-renders without losing selection, collapsed rows, zoom or the transcript's scroll, and loads
only new entries of the shown transcript.

**The page.** Header: name (or first message), ID, directory, swarm, status, total cost, and whether it
is live. Left, the agents' tree (collapse a parent and its children's spans show faded on its row);
centre, the timeline, one row per tree row, with a time axis, zoom (Ctrl/⌘+wheel, the axis, buttons),
pan (drag, Shift+wheel), Fit, and Follow, which keeps the newest activity at the right edge; a legend
under it turns kinds of arrows on and off (a busy swarm's posts hide the rest). Right, a resizable
detail pane: an agent's facts and transcript, or a span's task, timing, cost and tokens, its calls and
the entries that asked for it and hold its result. Entries without a time take the previous one's
(marked `~`), so order by ID holds.

Tests (`tests/trace.test.ts`) run a Harness with the faux model through main and a subagent and check
the rows, the parent edge, the call's span, links, marks and entries; the server's token check, snapshot,
entries and full entry, an SSE update carrying only new spans after another turn; and the same session
read back from its closed database.

## Accounts

Several Claude subscription accounts can back one pi-durable (`src/accounts.ts`,
`src/accounts-cli.ts`, `src/accounts-view.ts`). When the account in use hits its usage limit, the same request continues
on the next one, and requests go back to the first account once its window resets.

- `main` is the agent dir's own `auth.json` (`pi auth login anthropic`). Each extra account has
  its own `<agent dir>/accounts/<name>/auth.json` and its own `ModelRuntime`, so it refreshes and
  rotates its own OAuth tokens; one token pair is never copied into two files.
- `pi-durable accounts login <name> [--no-browser]` signs one in (pi's terminal login: a URL to
  open, then the pasted code), `accounts list` shows each account, whether it holds a login, and
  its block, and `accounts remove <name>` deletes it. Fallback order is `main`, then
  `accounts/order.json` (login appends to it), then any other account dirs by name. A dir whose
  `auth.json` holds no credential at all is not an account: that is a first sign-in still under way,
  or the empty file Pi recreates when a runtime still open on a removed account reads its auth.
- `/accounts` does the same from inside a session (`src/accounts-view.ts`, `ReportPanel` in
  `src/status.ts`):
  - Bare (or `list`), a panel lists every login by provider: Claude first (always, with `main` and
    the extra accounts), then each provider pi's credential store holds for the agent dir's
    `auth.json` (`ModelRuntime.listCredentials()`). Each row shows signed in (or API key) or not, its
    email, and for pooled Claude accounts free or blocked until when, the active one marked. Emails
    come from the statusline's `authFileEmails()` (`limits.ts`): Claude's through the same cached
    profile request `/status` makes, ChatGPT's from its token, others from what the credential stores.
  - `/accounts add <name>` signs an extra Claude account in with pi's `LoginDialogComponent` in place
    of the editor (method list, URL, opened in the browser, pasted code), `/accounts login <provider>`
    signs the agent dir in to any provider whose pi auth has OAuth (`getProviders()`; exact ids only,
    since it replaces that provider's login), refreshes its catalog and puts its models in `/model`.
    API-key logins stay with `pi auth login`. Both run beside the agent, not queued behind commands;
    inside Rex the tab shows them as waiting on the user. The dialog and its method list are view
    layers (`TuiView.layer`), as is an approval: one asked during a sign-in shows over the dialog and
    gives it back when answered, and whichever finishes first leaves the other on screen.
  - `/accounts remove <name>` asks first, then deletes the account; `main` is never removed.
  - Subcommands, provider IDs and account names complete. Sign-in (`loginAccount`), the order and
    removal (`recordLogin`, `removeAccount`) are the same functions `pi-durable accounts` runs; a
    cancelled first sign-in leaves no account directory.
  - Accounts added or removed take effect in the open session: the pool is reloaded (a re-signed
    account's runtime is reopened). Accounts changed from a shell join when `/accounts` or `/status`
    next runs.
- Routing: `openAccounts()` always puts an `AccountPool` (a pi-ai `Models`) in as the Harness's
  `models` and `/btw`'s, so accounts can join later; with one account it passes every request
  straight to the primary runtime, so a single login behaves as before. Everything but requests goes
  to the primary, and requests for provider `anthropic` go to the first account not blocked
  (preference order, not sticky). Other providers pass straight through; only Claude pools accounts
  (`accountsOverview()` lists rows per provider, so another provider could gain extra accounts later).
- A request's events are held back until its first content event. If it ends before that in a
  429, a rate- or usage-limit error, the account is blocked and the same request goes to the next
  account, so the transcript gets one answer and no error. The block lasts until
  `anthropic-ratelimit-unified-reset`, else `retry-after`, else 1 hour when the unified status is
  `rejected`, else 5 minutes (at least 30 seconds). The pool passes the provider a `fetch` that
  records each response's status and headers, since `onResponse` never sees a failed request.
  An extra account without a login, or whose auth fails (refresh failure, 401), is skipped for
  an hour with reason `auth`; `main`'s auth errors pass through for the user to fix. Errors after
  content, and any error with no other account free, pass through unchanged, so the Harness's
  retry and failure apply as before (a retry tries the account free soonest).
- Blocks live in `<agent dir>/accounts/state.json` (name to `{ blockedUntil, reason }`, no
  credentials), written through a rename and re-read when its mtime moves, so every pi-durable
  process skips an account another one found limited.
- A switch shows a warning notice (`Claude account "main" limited until 18:40; continuing on
  "work"`), and the return to an earlier account an info one. With more than one account the
  footer shows the active one after an `anthropic` model, and `/status` lists them.
- The statusline's limits fetcher also reads `accounts/*/auth.json` under every agent dir, so
  `/status` and the Pi statusline pool every account's windows and show their emails; tokens are
  deduplicated as before.

The login flow (CLI and `/accounts add`) was checked up to the code prompt; a full sign-in needs a
browser. `tests/accounts.test.ts` covers the overview, add/remove bookkeeping, the `/accounts` parser
and completions, emails, and a pool gaining and losing accounts while open; the install check runs it.

**Branches.** A session is one SQLite database holding conversations: `main`, branches
(Durable forks) and subagents. `/tree` shows main and its branches as Pi's tree, with each
branch hanging off its fork point. Selecting a node continues from there: it switches to
the branch that ends at that node, or forks a new one. Selecting a user message forks just
before it and puts its text in the editor to edit and resend; selecting an answer forks just
after it. `/fork` is the same tree opened without tool results (Pi's `[no-tools]` filter, which
the filter keys change), so it lists user messages and answers, and `/clone` forks at the current end. Both open under a branch overview (`src/branches.ts`, in place of
the tree's title): one line per branch with where it forked, how many messages it added and its
first one, the shown branch marked; past six, the newest are listed and the rest counted. Other
branches keep running when you switch away. `/switch` switches between branches and
subagents. Unlike `pi`, `/fork` stays in the same session rather than starting a new file,
and moving in the tree offers no branch summary.

Besides Enter, the tree (both commands) takes three keys on the selected node, listed under the
hint. Shift+P peeks: the branch the node shows (the one ending there, else the one that wrote
it) opens live in an overlay above the session (`src/peek.ts`, on a conversation watch; arrows
and page keys scroll, it follows the end until scrolled up, Ctrl+O expands, Enter switches to
it, Esc returns to the tree). Inside Rex, Shift+S and Shift+W continue from the node as Enter
would (reusing the branch ending there, else forking, a user message's text as the draft) but
without switching: the branch opens in a split to the right or a new tab, running
`pi-durable follow --session <dir> --conversation <n>` (`src/follow.ts`; the peek's S and W
open the peeked conversation as it is). One process holds a session, so the follower does not
open it: it reads the database read-only, re-reading whenever its files change (200 ms poll),
and renders with the same transcript component (`src/transcript.ts`) and TUI as the session.
What it sends goes through the session inbox as `prompt` and `abort` commands, which the
holding process expands (skills, templates, references) and submits to that branch, so the
branch runs there and keeps running when the pane closes. A prompt the holding process
cannot send (a failed sandbox, a bad reference) comes back through `inbox-failures/` and shows
in the pane. Its footer says so; the model, thinking level and session commands (`/tree`,
`/model`, ...) stay in the main pane and are refused here (skills and templates pass, `/quit`
closes), and a closed session is reported (prompts wait in the inbox until it reopens). A draft
goes through a file in the session's `drafts/`, deleted once read (stale ones after an hour).
The command is the wrapper that started the session (`PI_DURABLE_BIN`, set by `default.nix`),
else `pi-durable` on the login shell's PATH. `tests/follow.test.ts` covers the inbox commands and a
read-only reader seeing a branch's new turn.

**Sessions.** They live in
`~/.config/pi/agent/experimental/durable-sessions/<cwd-hash>/<session>/`: `session.sqlite`
plus `meta.json` (directory, name, first message, message count, the branch last shown,
which a reopen returns to, and the live status the dashboard reads), `inbox/` (messages from
other sessions), `worktrees/` (isolated subagents' checkouts) and `file-history/` (file checkpoints, see Checkpoints and rewind). One process holds a session at a time; a lock left by a crash
goes stale after 10 s. A session nobody wrote to is deleted on close, as `pi` only saves a
session after its first message. `/resume` (also `--session <dir>`) and `/new` close the
open session and reopen; its running work stays pending for the next open. Sessions from
before `meta.json` show as "(older session)".

**Swarm.** `/swarm <task>` runs a task as a swarm, after Antigravity's `/swarm` (`src/swarm.ts`,
`src/swarm-board.ts`). The shown conversation, main or a branch, becomes the coordinator, and the
task goes in as a collapsed `swarm` skill card. The coordinator adds workers, each its own
conversation. Workers and coordinator talk through one shared board of numbered posts. A post wakes
only the agents it mentions:

- `@name` wakes that member, `@<group>` every `<group>-N`, `@all` every member, `@coordinator` the
  coordinator.
- The woken agent gets the post as an input (a `pi-durable.message` card).
- An agent that waits ends its turn, so a sleeping swarm costs nothing.

The coordinator's guide and the workers' guide are a `swarm` prompt section. Each conversation gets
only the guide for its role, so the guide survives compaction. The rules follow agy's skill:

- The coordinator does not do the work itself.
- Each file has one owner.
- About one verifier for every two to four authors.
- Peers hand work to each other directly.
- The coordinator merges worker branches itself and never pushes on its own.
- A `[done] <summary>` post from the coordinator closes the swarm.

Members need not run on the coordinator's model. `add` requires an agent, and the coordinator's
guide says how to pick one:

- `general` copies the coordinator's model; the guide names that model, and keeps `general` for parts
  that need it.
- Mechanical, well-specified parts go to cheap, fast implementers, judgment calls to strong ones, and
  reading to read-only scouts.
- Model families are mixed: a verifier runs on a different family from the author it checks, and an
  unclear approach can be tried on two families side by side.
- `add`'s `thinking` replaces the agent's thinking level for those members: low for mechanical
  parts, high or xhigh for reasoning and reviews.

Models show as `provider/model:thinking` in `add`'s result, `swarm status`, the board and the
coordinator's guide.

A Fable coordinator can therefore run Sonnet and Codex authors and Opus and Codex reviewers.

The swarm's tools are deferred: only the coordinator (configured by `/swarm`) and the members (when
added) are offered them, so a model never starts a swarm on its own.

- `swarm`: `status` (everyone); `add`, `kill`, `title`, `plan` (coordinator only).
  - `add` takes a name, a brief, an `agent` (required), and optionally `thinking`,
    `workspace` and `tasks`. Its result names each member's model and thinking level.
    - `workspace`: `inherit` shares the checkout; `worktree` gives the worker its own git worktree.
    - `tasks`: shards the brief into workers `<name>-1..n`.
    - The brief is posted as `@name <brief>` and becomes the worker's first input.
  - `kill` is permanent. It removes a worktree with no changes and keeps a branch that has commits.
  - `plan` stores a goal and up to six threads for the board's overview.
- `post_message`: posts, wakes those mentioned, and with `wait: true` ends the turn.
- `read_board`: returns posts after the reader's mark.
- `swarm_wait`: ends the turn with no further model request (`control.terminate`).

Members have no subagent tools, so they cannot spawn their own workers.

State lives in the session document `pi-durable.swarm`: the coordinator, the members, the posts and
each reader's mark. One swarm runs per session at a time. A post and its wakes are replay-safe:
the post records the call that wrote it, and each wake has a request ID.

A monitor task, written in plain code with no model, sleeps durably between checks: every 3 minutes,
or `PI_DURABLE_SWARM_MONITOR_SECONDS`. When no member and not the coordinator is working and the
swarm is not done, it sends the coordinator one `[swarm monitor]` stall alert per board state.

`/swarm board` (or a bare `/swarm`) opens the board, refreshed every second:

- the title, status and goal;
- an overview of the threads with each member's state;
- one filterable list of the roster and the posts, newest first. Enter on a member opens its
  conversation; Enter on a post shows it in full.

While a swarm runs, the agents panel shows a line for it.

When a swarm closes, the coordinator stops being offered the swarm tools and loses its guide, and
works as an ordinary agent again. A `[done]` post closes it, and so does `/swarm end`.

`/swarm end` also works on a swarm that `[done]` already closed. It marks every live member killed
and stops it, and stops the monitor. The board and the members' branches are kept.

A new `/swarm` is refused while members of the last swarm are still live. Wake request IDs carry
the swarm's start time, so a later swarm on the same coordinator starts numbering posts from 1
again without its wakes being deduplicated against the old ones.

Not carried over from agy:

- board channels;
- forking a worker from another member's history;
- switching a member's model after it joined (its agent picks the model);
- multi-machine swarms;
- copying uncommitted changes into worktrees, which are cut from HEAD as for `worker` subagents.

Not there: Pi extensions (Durable has its own extension model, see below), `/login` (`/accounts
login <provider>` covers OAuth; API keys go through `pi auth login`), `/settings`, `/export`, `/share`, images, `!` shell commands.

## Tools

Durable's coding tools (read, write, edit, bash) and the agent tools below. Durable tools get no UI, so a tool that must
ask the user goes through `src/approvals.ts`: the TUI shows a yes/no list in place of the
editor, and with no TUI every request is refused.

**Long results** (`src/spill.ts`): the Harness cuts every tool result to 2000 lines / 50 KB and
keeps no copy; only bash writes its complete output to a file. An `afterTool` hook, installed
last, gives every other model-issued result the same treatment: text over the limits is written
to a temp file (`pi-tool-output-*.txt`) and the result gains `[info] Full output: <path> (read
with offset/limit)` next to the Harness's truncation warning. The file is made through the
conversation's `ExecutionEnv`, not `node:fs`, so with a remote environment (a sandbox, see
Sandboxes) it lands where the model's `read` looks. Files live in the OS temp dir, as bash's do, and are never
cleaned up by pi-durable. Output a tool streams with `api.output()` is already bounded before
the hook runs, so such a tool must write its own file, as bash does.

Four extensions carry the agent tools (`src/subagent.ts`, `src/watch.ts`, `src/messaging.ts`, and
`src/swarm.ts`, see Swarm above).
Orchestration (`subagent`, `parallel`, and the `agents` prompt section) is removed from
subagents, so they never spawn their own; watch and messaging stay everywhere. Every tool is
replay-safe: a rerun after a crash finds the child, worktree, task or submission it already made.

- **`subagent`** runs a task in a child conversation as an agent (see Agents below). By default the
  call parks on the child's answer (`SubmissionSettled`), so it holds no process and survives a
  restart. `background: true` returns at once: the child hangs off a background anchor task, and
  a reporter task posts its answer back as a follow-up input (`pi-durable.report` entry, kept
  through Esc).
- **`parallel`** fans out up to 16 tasks as nested `subagent` calls, keyed so a wake finds them
  again, starting at most `maxConcurrency` (default 4, at most 8) and parking until any ends.
  It returns every answer in one result; failures are listed, not fatal.
- **`watch`** starts a background watcher task: a command (reports output lines matching a
  pattern, and its exit with the last 40 lines; its process group is killed when stopped), a
  file or directory (reports changes), or a timer (a durable sleep that fires across restarts).
  A command cut off by pi-durable closing is reported as stopped on the next open, or run again
  with `restartOnResume`.
- **`conversations`** lists, messages, reads and stops this session's conversations and watchers.
  A message to a background subagent goes through a reporter, so its answer comes back to the
  sender; other targets get a `pi-durable.message` input they can answer with `send`.
  Subagents reach their parent as `parent`. A conversation cannot stop itself or its ancestors.
  It was called `agents` before profiles. A subagent made then with a tools list stored it as a fixed
  `modelTools` naming `agents`; opening the session maps that to `conversations` before anything
  resumes, so such a subagent keeps messaging. A call to `agents` already in flight when the old
  build stopped is not taken: it ends as an unavailable tool, and the model, now offered
  `conversations`, calls that instead.
- **`sessions`** lists other sessions, reads one (at a label), and sends its agent a message.
  A message is a file in the receiver's `inbox/`; the process holding that session delivers it
  (watched, plus a 5 s poll) as an input to main or a named conversation, with the file name as
  request ID, then deletes it. A closed session gets it when it next opens.

**Research tools** (`src/research.ts`, everywhere, subagents included): `web_search` (Exa, Kagi),
`web_fetch` (a ladder of readers, cached under `$XDG_CACHE_HOME/pi-durable/research/`), `lookup`
(Wikipedia, OpenAlex, arXiv, Hacker News, GitHub through `gh`), `research_note` (appends notes under the research
folder only) and `research_verify`. All but `research_note` are read-only and replay-safe.
`/research <question>` submits `/skill:research <question>`, the skill
shipped in `features/pi-durable/skills/research/`. See `docs/deep-research.md`.

**Agents** (`src/agents.ts`) are personas: markdown files with frontmatter, like Claude Code
agents, read from `<agent dir>/agents/`, `~/.agents/agents/`, and, in trusted projects,
`.agents/agents/` and `.pi/agents/` from the repository root down; a later file replaces an agent
of the same name. Fields: `name`, `description`, `model` (`provider/model` or an ID, resolved like
`pi --model`), `thinking`, `profile` (a capability profile, below; default: its parent's),
`isolation` (`worktree`, `none`, `sandbox` or `sandbox:<kind>`, see Sandboxes), `keepSandbox`,
`maxTurns`, and the narrowing fields `skills`, `mcp`, `commands` and `tools`, which take a profile's
syntax and only ever remove from its profile; the body becomes the subagent's instructions. As before
profiles, an agent whose `tools` is a list and that has no `mcp` field gets no MCP (an empty `tools:` key is
every tool, as it was). Fields are checked strictly: a list member that is not a string (`{ name: write }`),
a string field given a list, `keepSandbox`/`allowWrites` other than true or false, or a `maxTurns` that is
not a positive integer leave the file out with a warning. Built
in: `general`, `explore` and `reviewer` (read-only: tools `read, bash, codemode, tool_search`, `mcp:
readonly`), `worker` (own worktree). The prompt's `agents` section lists them for the `agent` parameter of `subagent`,
`parallel` and `swarm add`; there is no per-call profile override, the agent's profile decides.

- `/agents` lists them (enter puts `/agents spawn <name> ` in the editor), `/agents show <name>`
  shows one, and `/agents spawn <agent> <task>` starts a background subagent of the shown
  conversation through the same anchor and reporter the `subagent` tool uses, so its answer comes
  back as a report and it shows in the agents panel and `/switch` like any background subagent.
- `pi-durable --agent <name>` makes main that agent: its instructions, model and thinking go into
  main's agent, `maxTurns` too, and main gets its profile (inside `--profile` when both are given).
  Its isolation is not applied to main.
- `/reload` re-reads them; a conversation already running keeps what it was made with.

Every agent runs as a Pi conversation. The Antigravity runner (`runner: antigravity`, agy runs as
subagents and swarm members) was removed: an agent file that still sets `runner` to anything but
`pi` fails to load. A swarm recorded before then may hold a member without a conversation; the
board shows its posts, and its leftover `pi-durable.swarm-agy` task no longer has a definition.

The feature ships its own agents (`features/pi-durable/agents/*.md`, one link per file into
`<agent dir>/agents/`): Anthropic first for implementation (`opus-worker`, the default;
`sonnet-worker` for contained edits; `scout` and `opus-reviewer` read-only), Codex for second
opinions and alternative attempts (`codex-reviewer` on GPT-6.2 Astra, `codex-worker` on GPT-5.6
Sol). `researcher`
(Sonnet) and `research-critic` (Codex) serve `/research`. The read-only ones and the researchers
set `mcp: readonly` and list `codemode, tool_search` among their tools, which is how they reach servers whose
tools are not `direct`.

**Profiles** (`src/profiles.ts`, `src/capabilities.ts`) are capability sets, no persona: which
skills, MCP servers and tools, slash commands and tools a conversation has. The human's main
session has one and so does every subagent. YAML files in `<agent dir>/profiles/`,
`~/.agents/profiles/`, and in trusted projects `.agents/profiles/` and `.pi/profiles/` from the
repository root down (`*.yaml`, `*.yml`); a later file replaces one of the same name:

```yaml
name: research
description: Web research without editing tools
extends: main                                   # the default; omitted fields inherit from it
skills: { allow: [research, git-*], deny: [] }  # globs (* and ?); a plain list is the allow list
mcp: { github: "*", linear: [list_*, get_*] }   # server -> "*" or tool globs; only listed servers
commands: [research, btw, skill:*]              # feature commands, prompt templates, skill:<name>
tools: [read, bash, web_*]                      # every other tool (not MCP tools)
```

`mcp` also takes `"*"`, `none` and `readonly` (every server, only tools a server marks
`readOnlyHint`); a field takes `"*"` (everything) and `none` too. Built in: `main`, everything,
today's behaviour; a file named `main` replaces it, and everything extending it inherits from it.
Unknown fields, unknown `extends`, loops and malformed values (a list member that is not a string, a
number where a list goes, a non-string `name`) are warnings, and the profile is left out; nothing is
coerced into a glob. A key without a value (`tools:`) is as if absent.

- **What they filter.** Skills: the prompt's skills section and `/skill:` (a skill command needs
  the skill and the command). Commands: the feature commands `/btw`, `/swarm`, `/research` (which
  also needs the `research` skill), prompt templates and skill commands, which leave autocomplete
  and are refused with a notice (also from a `pi-durable follow` pane, whose prompts the holding
  process checks). Session commands are never filtered: `/model`, `/thinking`, `/profiles`,
  `/agents`, `/switch`, `/tree`, `/fork`, `/clone`, `/stop`, `/reload`, `/trust`, `/quit`, `/new`,
  `/resume`, `/name`, `/session`, `/copy`, `/compact`, `/label`, `/notices`, `/tasks`, `/status`,
  `/accounts`, `/mcp`, `/dashboard`, `/trace`, `/sandbox`, `/goal`, `/queue`, `/rewind` (a prompt `/queue` holds is
  checked like a typed one, when it is queued). Tools: the conversation's Durable
  `tools` filter (`{ remove: [...] }`) leaves out what the profile denies, so the model is never
  offered it; MCP tools follow `mcp` (by the server's own tool names and hints), never `tools`; the
  MCP resource tools stay while some server the session has passes every layer, and list, read and
  name in the `mcp_servers` section only such servers; code mode (`codemode`) and tool search
  (`tool_search`) need that and the `tools` rule too, since a script calls tools;
  `conversations`, `sessions` and the swarm's tools are always kept. Tools only other tools call are
  owned by one: code mode's internal `pi.codemode.*` by `codemode`; they are not filtered, but the
  hook refuses them under any other caller, whatever the profile. A tools-only tool nobody owns follows the `tools` rule. A
  `beforeTool` hook refuses every call the profile denies, a model's or a nested one (a code mode
  script's), so a tool the filter does not leave out yet (a server that connected a moment ago,
  `sandbox_run` after `/sandbox`) is refused until the filter catches up.
- **Agents only narrow.** A subagent whose agent names no profile gets its parent's current one;
  one with `profile:` gets that profile inside the parent's; the agent's own fields narrow either.
  A resolved profile is a list of layers that must all allow a thing, so an intersection stays
  plain JSON and nothing ever has more than its parent.
- **Snapshots.** A conversation's resolved profile (and agent name) is the conversation document
  `pi-durable.capability-profile`, written by the commit that creates a subagent, so `/reload`, edits
  and replays never change a running conversation; edits reach new spawns only. It also stores the
  agent's own layers (the profile its file names and its narrowing) and the parent's layers at spawn.
  A conversation that never had one set (a fresh main, an old session) has the session's `main` as it
  is now: the built-in, or a `main` file replacing it, also for `--agent`'s base, what its subagents
  inherit, and the `/profiles` mark; `/reload` recomputes its filter. The document is rewindable, like
  Durable's `pi.agent` that holds the `tools` filter: a fork (a `/tree` branch, `/fork`, `/clone`)
  starts with both as of its fork point, its filter is recomputed against what is installed now, and a
  switch that was waiting there is dropped (it was the original's). Whenever servers come and go, and
  at startup before recovered work resumes, every conversation's filter is recomputed (also one
  without layers, so a stale filter is cleared), re-read in the commit that writes it so a switch
  committed meanwhile is never overwritten.
- **Switching.** `/profiles` lists them (● the shown conversation's; enter switches), `/profiles
  use <name>` switches the shown conversation, `/profiles show <name>` shows what one allows (and,
  for the one in effect, the layers this conversation has), and `pi-durable --profile <name>` sets
  main's. A switch replaces only the selected profile: the result is the chosen profile inside the
  parent's current one (a branch, with no parent to read, uses the parent's layers from its
  snapshot), with the agent's own layers from the snapshot, so an agent's `profile:` and narrowing
  are never dropped and an agent file edited or deleted since does not matter. `--profile` and
  `--agent` fail closed: an unknown profile, an unknown agent or one whose file did not load, an
  agent naming a profile that did not load, or a model that does not resolve ends `pi-durable` with
  an error before the session opens (a session made for that start is removed), and `--agent`'s
  profile is applied before its instructions and model, at once, also to a recovered turn. A
  switch applies from the next turn: when idle at once; while busy it waits in the document as
  `next`, and an `afterRun` hook applies it as the run ends, before queued input starts the next
  run. The hook is always selected, so every run that answers takes an after-run step: Durable
  resolves a run's hooks before its last request, so a hook installed only once a switch waits
  (as at first) missed a switch asked for while the final answer streamed. What is left: a run
  that failed or was aborted has no after-run step, and a follow-up queued behind it starts the
  next run in the same commit, so its switch applies when that run ends (or, with nothing queued,
  once the conversation is idle, or before its next prompt); and a switch committed between the
  hook's read and the run's end (a moment) waits for the next run's end too. Each switch writes a
  `pi-durable.profile` entry, a passive write with a one-line user message telling the model its
  capabilities changed, which the transcript shows as `[profile: a → b]` and `/tree` as a node.
  The footer shows the profile when it is not plain `main`, with a waiting switch.

Tests (`tests/profiles.test.ts`): parsing, `extends` and a `main` override, bad files, strict
validation (non-string list members, field types), globs and filters, the session command
exemption, narrowing and intersection, an agent's tools list without `mcp`, tool filtering by kind,
code mode and tool search under the tools rule, an MCP server surviving every layer, the
`/profiles` and `/agents` parsers, a switch keeping the agent's layers; the hook directly: a
tools-only tool under its owner and refused from code mode (also unrestricted), a script's nested
calls and a newly installed tool under the tools rule; through a Harness with the faux model, a
narrowed subagent's offered tools and stored snapshot, a call the hook refuses, the skills section
following the profile, a switch asked for mid-turn applied at the run's end with its entry, one
asked for while the final answer streams applied before a queued follow-up's run, a fork's profile
and filter as of its fork point, MCP resource tools (a fake stdio server) listing and reading only
allowed servers; and through `openDurable`, `--profile`, a refused skill command, `/profiles use`,
`/agents spawn`, `--agent`, failed starts that leave no session, a `main` override for a fresh
session, a switch on a subagent whose agent file is gone, and a reopen clearing a stale filter and
mapping an old `agents` tool.

**Worktrees** (`src/worktrees.ts`): an isolated subagent works in a git worktree on its own
branch (`pi-durable/<session start>-<key>`) cut from the parent's HEAD, kept in the session's
`worktrees/` so repositories gain no untracked directories, and is told to commit there. It is
made with `git twig new` (`features/git-twig/`, on pi-durable's PATH), which clones tracked
files copy-on-write on APFS or reflink filesystems and falls back to plain Git elsewhere; the
result is an ordinary linked worktree. `PI_DURABLE_TWIG=0`, or a git without `twig`, uses
`git worktree add`. The prompt also tells the model to use `git twig new` for worktrees it
makes through bash. Its result names the branch with a diff stat and how to merge it; a finished foreground subagent
that changed nothing has its worktree and branch removed.

State lives in Durable documents (`src/state.ts`): `pi-durable.identity` per child (name,
agent (stored as `profile`, the name it had before profiles meant capability sets), parent, worktree or
sandbox), `pi-durable.capability-profile` per conversation (its resolved profile and agent, and a switch
waiting for its turn to end; rewindable), `pi-durable.background` per conversation (background
subagents by name, watchers), `pi-durable.goal` and `pi-durable.queue` per conversation (Goals and the queue),
`pi-durable.files` (rewindable) and `pi-durable.file-captures` per conversation and the session-wide
`pi-durable.restore` (Checkpoints and rewind, defined in `src/checkpoints.ts`), and the session-wide `pi-durable.labels`, `pi-durable.swarm` and
`pi-durable.sandbox` (the session's sandbox).

## MCP

pi-durable is an MCP client (`src/mcp.ts`): pi's built-in MCP support (`dist/extensions/mcp`, see pi's
`docs/mcp.md`) carried over to Durable. Everything but the mapping onto Durable is pi's own code, imported from
`#pi/extensions/mcp/*`: the config loader, `McpServerConnection` (stdio and streamable HTTP, lazy reconnects,
retries), the OAuth credential store and sign-in, the tool and resource adapters, the `mcp_servers` prompt section
and the `/mcp` manager view. So it reads the same files as `pi`, and either can configure and sign in for both:

- Servers: `<agent dir>/mcp.json` and, in a trusted project, `.pi/mcp.json` (`mcpServers`, the shape Claude Code
  and Cursor use). `pi-durable mcp add|remove|list|login|logout` is pi's `pi mcp` on those files (its help still
  says `pi mcp`). After editing them, `/reload` (or `/trust` for the project file) applies the change: new servers
  connect in the background, removed ones close, changed ones start over, the rest are kept as they are (a server
  that failed with an unchanged config is not retried: `/mcp reconnect` does that).
- Header auth: `headers` on an HTTP server, with `${ENV}` or a whole-value `!command` (`"Authorization": "Bearer
  ${TOKEN}"`). `auth.provider` sends a pi provider's token instead (`ModelRuntime.getAuth`).
- OAuth: an HTTP server without an `Authorization` header (any case) or `auth` that answers 401 shows "needs
  sign-in";
  `/mcp login <server>` (or Sign in in `/mcp`) runs pi's sign-in (protected resource and authorization server
  metadata, pi's Client ID Metadata Document or dynamic registration, PKCE) on a loopback callback, opening the
  browser (not over SSH, where the screen takes the redirected URL pasted from the browser instead). Tokens land
  in `<agent dir>/mcp-auth.json`, shared with `pi`, refreshed when they expire. A sign-in done elsewhere (`pi-durable
  mcp login` run by the agent) is picked up before the next prompt. `/mcp logout <server>` deletes them.

**Tools.** Each enabled server with any tool not hidden is a Durable extension `mcp:<server>` whose code mode namespace is
`mcp__<server>` (description from the config, else the server's instructions), re-installed whenever its tools
or config change, uninstalled when the server is disabled or removed; the core extension `mcp` holds the
`mcp_servers` section and the resource tools (`list_mcp_resources`, `list_mcp_resource_templates`,
`read_mcp_resource`, at the widest exposure of the servers with resources). Tools are `mcp__<server>__<tool>`,
and exposure maps onto Durable's own:

- `direct`: an ordinary tool, offered to the model.
- `codemode` (pi's default) and `deferred`: both `deferred: true`, as pi's `toToolExposure` maps them, so they
  stay out of the declared tools and of the codemode section's declarations (which lists only the `mcp__*`
  namespaces for them, so the prompt does not change as servers connect). Scripts call them and find them with
  `searchTools()`; `tool_search` loads them for the model. The two differ only in what they install while any
  server needs it: `codemode`, Durable's `codemode` extension (QuickJS in a worker, `models` off) unless
  `autoEnableCodemode` is false; `deferred`, Durable's `tool-search` extension. With neither installed, a warning
  says the tools cannot be reached.
- `hidden`: not registered. `toolExposure` overrides per tool, as in pi.

Results are pi's: text over 20 KB keeps its start and end and saves the whole to a temp file (on this machine,
also in a sandboxed session), and scripts get the whole `CallToolResult` as `structuredOutput` when Durable can
compile its schema (else its text); a `structuredContent` that breaks the server's own output schema is left
out rather than failing the call, since pi never checks it. Calls with `readOnlyHint` replay safely after a crash; others are reported
interrupted. Servers run on this machine, like the research tools, also when the session's tools are in a
sandbox. Which servers and tools a conversation gets is its profile's `mcp` (see Profiles), never its `tools`;
the read-only agents get only tools marked `readOnlyHint` (`mcp: readonly`).

**Startup.** Servers connect in the background as the session opens. pi's MCP runtime is loaded only once a server is
enabled, after the first frame. The first prompt waits up to 10 s for the first attempts of servers with tools
not hidden (pi waits only for `direct` ones; a Durable codemode script sees the tools registered when it
starts), saying so after a quarter second, then goes on; later servers join once connected. Config errors and servers that failed or
need a sign-in are one warning notice. Server log messages go to `<agent dir>/mcp.log`.

**`/mcp`.** Bare, pi's manager in place of the editor: servers by what needs attention, then per server its
transport, config file, how it authenticates and its state, with Sign in, Tools, Reconnect, Sign out, Exposure,
Disable (and Enable/Disable in this project for a global server). Changes are saved to the `mcp.json` that
defines (or overrides) the server. `/mcp login|logout|reconnect [server]` act directly once the startup
connections settled: only `login` and an ambiguous unnamed choice open the view; `logout` answers with a notice
and `reconnect` runs in the background and notices its outcome. `/mcp status` is one notice with every server's
state.

Tests (`tests/mcp.test.ts`) run a fake stdio server and a fake streamable-HTTP server that is also its own OAuth
authorization server: the exposure mapping, a Harness turn whose faux model calls a direct tool and a codemode
script that calls codemode-exposed tools (one breaking its own output schema), an `Authorization` header from the environment, a 401 server shown as
needing sign-in, `/mcp login` through registration, an approved authorization and the loopback callback to a
connected server with stored tokens, `/mcp logout`, enable/disable saved to `mcp.json`, and `/reload` dropping a
removed server.

## Sandboxes

pi-durable runs tools in `sbx` sandboxes (`docs/sandbox.md`): VMs made through the sbx library
and its provider interface, never a particular provider, with kinds and providers from
`$XDG_CONFIG_HOME/sbx/config.json` as for the `sbx` CLI. Code: `src/sandbox-env.ts` (the
environment), `src/sandbox.ts` (lifecycle), `src/sandbox-tools.ts` (tools).

**The environment.** `SandboxExecutionEnv` implements Durable's `ExecutionEnv` on
`Sandbox.exec`, `readFile` and `writeFile`, so read, write, edit, bash, spill files and
everything else built on the environment land in the VM:

- Every operation is one round trip: stat, listings, renames, appends and the like are one
  POSIX sh script (GNU or BSD tools) that classifies its own errors (`sbx-err:<code>` on stderr,
  mapped to Durable's `FileError` codes); a failed `readFile`/`writeFile` costs a second one to
  say why. Paths are resolved locally against the environment's cwd (POSIX, `~` is the sandbox's
  home), so scripts only see absolute paths.
- A binary reader's open returns files up to 1 MiB inline (one round trip for most `read`s);
  larger ones are hard-linked (else copied) to a snapshot, read in 4 MiB base64 chunks with a
  small cache, and the snapshot is removed on close, so the reader keeps reading the file it
  opened, as a descriptor would. Text line readers sit on the binary reader.
- `exec` runs strings through bash (sh where there is none) and argv without a shell, reports a
  missing cwd or program as `spawn_error` (a marker line the caller never sees), maps the
  context's abort to sbx's cancellation (which kills the remote process group), and tells a
  timeout (sbx's 124/137 with the clock past the limit) from the command's own exit code. Output
  streams to the caller; past the spill thresholds it is appended to a temp file on the sandbox
  in 1 MiB batches, returned to sbx as backpressure. The spill writes use their own bounded
  context, so an aborted or timed-out command's file is still complete; it holds decoded text
  (sbx streams strings), so invalid UTF-8 is U+FFFD there. `renameFile` behaves like rename(2):
  a symbolic link at the destination is replaced, never followed. A throwing output callback is a
  `callback_error` and stops the command.
- `watch` is `not_supported` (nothing here watches its environment; resources load from the
  local checkout) and the optional `listFiles` is absent. Durable's own `ExecutionEnv`
  conformance suite runs against it (watch cases aside) in the tests.

`ExecutionEnvs` picks the environment per call: a conversation's own sandbox (a
sandbox-isolated subagent), none for a worktree-isolated one, else the session's sandbox, else
the local directory. The agent's `cwd` stays local; the environment maps a directory below the
seeding repository to the same place in the sandbox's checkout (else the checkout, else its
home), so detaching needs no change to the conversation. Tools that run local programs (`watch`,
the research tools) use the local cwd. While a conversation works in a sandbox,
pi-durable records use (`touch`) at most hourly, since sbx's reaper does not count commands.

**Prompt.** A `sandbox` section tells such a conversation that its tools run on another machine,
the kind's network policy (`all`: internet; `integrations`: only the provider's services and
attached integrations), the checkout path, branch and seed commit (and that uncommitted local
changes did not travel), how ports are reachable (`Sandbox.url(port)` when the provider has the
`httpsUrl` capability, otherwise that they are not), that only committed work comes back, and
which tools still run locally.

**Sandbox-isolated subagents.** `isolation: "sandbox"` or `"sandbox:<kind>"` on `subagent`,
`parallel` tasks or an agent (`keepSandbox: true` to keep it; the shipped agents keep
`worktree` and say in a comment how to opt in) gives the child its own sandbox:

- Named `pd-<session hash, 10 hex>-<key>` from the session and the call (`t<task>`, `bg<task>`),
  made with sbx's `createSandbox` from the parent's repository (its committed HEAD; local commits
  travel as a bundle), on a new branch `pi-durable/<key>`, with the local git identity set in the
  checkout and a marker file (`~/.pi-durable/seeded`) written last. Outside a git repository it is
  refused (its work could not come back). Seeding warnings (uncommitted local changes that stay
  behind) are in the result.
- A rerun after a crash first looks for the child it already made and reuses it as it is; only
  before that does it look the name up, and only a sandbox of ours without the marker (a crash
  mid-seed) is replaced. A sandbox a saved reference (a child's identity, the session) points at
  is never replaced. Anything failing after a sandbox was created removes it, and a failed
  creating commit wraps up the workspace no child holds.
- Every ending wraps up the workspace: an answer, an ending without one (stopped, failed), and an
  abort of the call while it waits (the tool's `cancel`, so also an aborted `parallel`).
  Uncommitted changes are committed in the sandbox, and every branch of its checkout is pulled
  with `pullBranches` into the parent's repository as `sbx/<sandbox>/<branch>` (only commits after
  the seed travel): the subagent's own `pi-durable/<key>`, which the result names with a diff stat
  and how to merge it, and any other it made (listed); commits on a detached HEAD get a
  `pi-durable/detached-<sha>` branch first. Then the sandbox is removed unless kept. Leftover files
  over 10 MB are not committed; they are named, and the sandbox is kept for them. A rerun after the
  removal reports the branch already pulled. A failed pull keeps the sandbox and says how to
  inspect it (`sbx shell`), pull again (`sandbox_pull`) and remove it (`sbx rm`). Wrap-ups and
  worktree changes are serialized per sandbox, so concurrent ones never race on a checkout.
- A background subagent's branch is pulled again with each answer and its sandbox is kept, since
  it may get more messages; Esc in its conversation or a withdrawn message changes nothing. A stop
  for good (`conversations stop`, `/stop`) marks it stopped, and its work comes back and its sandbox goes
  at once (it takes no more work); so does its reporter task being aborted. When the session
  closes, idle background subagents' sandboxes go the same way, all at once within 60 s, skipping
  those already wrapped up (one still at work keeps it, as its run resumes on the next open); any
  that could not be removed are named on stderr.
- Isolation strings are checked before anything starts, for `subagent` and for each `parallel` task.
- The sandbox is also in `pi-durable.sandbox-binding`, a conversation document that forks keep
  (Identity does not), so a `/tree` branch of a sandbox subagent keeps working in its sandbox.

**In a sandboxed session**, isolated children stay in the parent's sandbox: `worktree` and
`sandbox[:kind]` isolation, and swarm members (whose sandbox agents join with a worktree), get a
git worktree of the sandbox's checkout at `~/.pi-durable/worktrees/<session hash>-<key>` on branch
`pi-durable/<session hash>-<key>`, started from the parent's HEAD (its own worktree's, when the
parent works in one). The start commit is recorded before the worktree is added, so a rerun after
a crash completes it. Their commits are commits of the repository the parent works in, so nothing
travels between VMs or through this machine (the alternative, bundling from the parent VM to a
child VM through the local repository, needs two transfers per child and a second VM for no
gain). When the child ends, its leftovers are committed and the worktree is removed; the branch
stays in the sandbox's checkout for the parent to merge there, and is deleted only when it surely
holds nothing new (an unknown start or a failed count keeps it). Sandbox isolation turned into
such a worktree is noted in the result as a warning, with the kind asked for: the session chose
its machine. Its prompt says it works in a worktree inside the sandbox the main agent works in,
and the swarm board, status and end report name members' branches there.

**Session sandbox.** `pi-durable --sandbox[=kind[:name]]` or `/sandbox` puts the whole session's
tools in a sandbox. `/sandbox <kind>` makes (or reattaches) the session's sandbox of that kind,
named `pd-<session hash>-session-<kind>` and seeded from the session directory's repository;
`<kind>:<name>` uses that name; any other word attaches an existing sandbox by name (`sbx ls`);
bare `/sandbox` shows it and `/sandbox off` detaches it (the sandbox is kept). Attaching one
seeded from another repository is refused, since paths map into its checkout and pulls land here.
The choice is the session document `pi-durable.sandbox`, so `--continue` and `/resume` reattach
by name. Every conversation without its own sandbox or worktree uses it: main, branches,
non-isolated subagents. The saved sandbox is never replaced, only reattached.

It fails closed. The argument is checked first (the kind exists, the sandbox to attach exists), so
a typo changes nothing. While a new sandbox is being made the document is `pending`: tools wait
for it (up to 15 minutes), never running on this machine meanwhile. If making it fails, the
session stays in its current sandbox when it had another; otherwise the failure is recorded as
`failed`, and tools return errors and prompts are not sent until `/sandbox <kind>` succeeds or
`/sandbox off`. `--sandbox` writes `pending` before interrupted work resumes, unless it names the
healthy current sandbox (`--continue --sandbox` with the same kind blocks nothing). A `pending`
left by a process that died becomes `failed` on the next open, so tools do not wait for nobody.

**Tools.** `sandbox_run` runs one command in a fresh sandbox (kind `job` by default), optionally
seeded with the repository, streams its output, downloads `artifacts` (relative paths inside the
checkout only; they land under `out`, default `$TMPDIR/sbx-artifacts/<sandbox>/`), and removes
the sandbox unless `keep`, also when the command fails. Its name derives from the call, so a rerun
after a crash reuses the sandbox and runs the command again. `sandbox_pull` fetches a sandbox's
branches (the conversation's own by default, or any by name) into the local repository as
`sbx/<sandbox>/<branch>`; a rerun after the sandbox is gone reports the branches an earlier pull
left. With `remove: true` it removes the sandbox afterwards. The session's own sandbox, one this
session did not make, or one marked to keep goes only when the user approves (through
`src/approvals.ts`); after the session's own goes, the session is `failed` (blocked), not quietly
back on this machine. A subagent's own goes when the subagent finishes. Both are offered
everywhere.

**Deadlines.** sbx enforces a command's timeout on the sandbox; locally, a command with a timeout
gives up 30 s past it (a sandbox that stopped answering is a timeout, said as such), and each file
script after 5 minutes. A bash call without a timeout has no local deadline, as on this machine:
Esc stops it (and sbx kills its remote process group). Closing the environment aborts running
commands and waits up to 5 s for those kills.

Tests (`tests/sandbox.test.ts`) run on sbx's fake provider: the conformance suite, cancellation
that stops the remote command, spill files on the sandbox (complete after an abort), rename over a
link and onto itself, the subagent lifecycle (made once, reused, pulled back, removed or kept,
failures kept, big leftovers keeping the sandbox, other branches and detached commits pulled), a
half-seeded sandbox replaced and an unmarked one not ours reused, removal after a failure past
creation, refusal outside a repository and of another repository's sandbox, artifact containment,
nested worktrees and an uncertain base, a pending session sandbox waited for and a stale one
failed, a failed or mistyped `/sandbox` keeping the current one, a fork keeping its sandbox,
`sandbox_run`, a session sandbox across a Harness reopen, and Harness runs with a scripted faux
model: a `sandbox:dev` subagent whose bash commits in the VM, one stopped before answering, an
aborted `parallel` whose child is cancelled, a background subagent kept through Esc and removed by
a stop, a worktree subagent in a sandboxed session, and `sandbox_run` plus `sandbox_pull` (an
unapproved removal refused, the session left blocked). What only exe.dev can show is in TASK.md.

## Rex

Inside a Rex terminal, pi-durable reports its state to Rex (working, blocked on an approval, done,
error; one child record per subagent at work) and its user-facing conversations get Rex's
session-start context as a `rex` prompt section (`src/rex.ts`). See `docs/rex.md`.

## How it is built

`package.nix` runs the source against the nixpkgs Pi package: Node 24 strips the
TypeScript, bare imports resolve through Pi's `node_modules`, `#pi/*` (package.json
`imports`) through Pi's `dist` and `#sbx/*` through the sbx package's `lib/sbx` (its vendored SDK
included), all by symlink. There is no npm build, and Durable is always
the copy shipped with `pi`. Besides `src/*.ts`, the install copies `src/*.html` (the trace page, read
next to `trace-server.ts`). The install check runs `--version` and imports every module,
which links each import against Pi's exports, then runs `tests/*.test.ts` with `node --test` beside
the installed modules (linked, so they resolve Pi the same way) on a throwaway agent dir. Tests are
not installed.

Durable's API still changes between releases, so `package.nix` records `verifiedPiVersion`.
When nixpkgs moves Pi past it, the package is marked broken, the feature leaves it out
with an evaluation warning, and the rest of the host still builds. To re-port, link a
scratch dir to the new Pi's `node_modules` and `dist` (as the build does), copy `src/`
there, and type-check with `tsc` (`module`/`moduleResolution` `nodenext`,
`allowImportingTsExtensions`, `noEmit`). Fix the errors, try the TUI, copy back, and bump
`verifiedPiVersion`. The agent tools are best re-checked without a real model: open a Harness
with pi-ai's faux provider (`@earendil-works/pi-ai/providers/faux`) and this registry, script
the model by the last message (a subagent's request carries its `instructions` section), and
run a subagent, a `parallel` fan-out, a background subagent with a reply, watchers, a
worktree worker, and a close and reopen while they work. For a swarm, script a coordinator that
adds two members and waits, members that hand off with mentions and `wait: true`, a `[done]` that
closes it, and a silent worktree member that the monitor reports
(`PI_DURABLE_SWARM_MONITOR_SECONDS=1`) across a reopen. A faux tool-call message needs
`stopReason: "toolUse"`. For accounts, give an `AccountPool` one `createModels()` with a faux
`anthropic` provider per account (and a fake clock), script a 429 error message before content, and
check the switch, a block expiring, all accounts limited, an error after content, two pools on one
`state.json`, and a Harness turn that ends with one assistant entry. Point `PI_CODING_AGENT_DIR` at a temp
dir so test sessions stay out of the real one.
