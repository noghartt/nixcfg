// `pi-durable follow`: one conversation of a session another process holds, in its own terminal (a Rex split or tab
// opened from /tree). The transcript follows that process's commits through a read-only Harness; what the user types
// goes back through the session's inbox, so the holding process runs the branch and nothing here writes the database.

import { basename } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, type ConversationRecord, type ConversationView, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { setCapabilityOverrides } from "@earendil-works/pi-tui";
import { getAgentDir, initTheme, SettingsManager } from "#pi/index.js";
import { InteractiveThemeController } from "#pi/modes/interactive/theme/theme-controller.js";
import { readInboxFailures, sendToSession, withSession } from "./messaging.ts";
import { UNRESTRICTED } from "./profiles.ts";
import { parseShellInput } from "./shell.ts";
import type { DurableView, Notice } from "./runtime.ts";
import { takeHandoff } from "./rex.ts";
import { isSessionOpen, readMeta } from "./sessions.ts";
import { fingerprint } from "./trace-server.ts";
import { DurableTui } from "./tui.ts";

const USAGE = `Usage: pi-durable follow --session <dir> --conversation <n> [--draft <file>]

Show one conversation of a session another pi-durable process holds, live, and send it prompts: the holding
process runs them (it is the process /tree opened this from). --draft puts a file's text in the editor, then
deletes the file. Ctrl+C closes the pane; the branch keeps running.`;

/** Fast enough to follow a streaming answer; a poll whose database files did not change reads nothing. */
const POLL_MS = 200;
/** Whether a process still holds the session is checked this often. */
const HELD_CHECK_MS = 3_000;
const WHOLE_TRANSCRIPT = { min: 1_000_000, max: 1_000_000 };
/** The session's own commands: they act on the main pane's process, so here they are refused rather than sent. */
const MAIN_COMMANDS = new Set(
	"model thinking tree fork rewind clone switch agents stop profiles dashboard btw goal queue todo schedule hooks status trace artifacts accounts mcp swarm research sandbox label tasks compact new resume name session copy reload trust".split(" "),
);

export async function runFollow(argv: readonly string[]): Promise<number> {
	let directory: string | undefined;
	let id: number | undefined;
	let draft: string | undefined;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]!;
		if (arg === "--help" || arg === "-h") {
			console.log(USAGE);
			return 0;
		}
		if (arg === "--session" || arg === "-s") directory = argv[++index];
		else if (arg === "--conversation") id = Number(argv[++index]);
		else if (arg === "--draft") draft = argv[++index];
		else {
			console.error(`Unknown argument: ${arg}\n\n${USAGE}`);
			return 2;
		}
	}
	if (directory === undefined || id === undefined || !Number.isInteger(id)) {
		console.error(USAGE);
		return 2;
	}
	const conversationId = id as ConversationId;
	const sessionDir = directory;
	const meta = await readMeta(sessionDir);
	const cwd = meta.cwd ?? process.cwd();

	const settings = SettingsManager.create(cwd, getAgentDir());
	setCapabilityOverrides(settings.getTerminalCapabilityOverrides());
	initTheme();

	const notices: Notice[] = [];
	let noticeId = 0;
	let conversation: ConversationView | undefined;
	// Until the first read, an empty view, so notices (a missing conversation) still show.
	const empty: ConversationView = { conversation: { id: conversationId } as ConversationRecord, entries: [], docs: {} };
	let held = true;
	let view!: DurableTui;
	const render = (): void => {
		const main = conversationId === ROOT_CONVERSATION_ID;
		const label = main ? "main" : `branch ${conversationId}`;
		const shown: DurableView = {
			session: { id: basename(sessionDir), directory: sessionDir, cwd, ...(meta.name === undefined ? {} : { name: meta.name }) },
			conversation: conversation ?? empty,
			conversations: [{ id: conversationId, kind: main ? "main" : "branch", label }],
			models: [],
			notices,
			activity: [],
			// Profiles are the main pane's: this pane only forwards prompts, which the holding process checks.
			profile: { current: UNRESTRICTED },
		};
		view.apply(shown);
	};
	const notify = (level: Notice["level"], message: string): void => {
		notices.push({ id: ++noticeId, level, message });
		if (notices.length > 20) notices.shift();
		render();
	};
	const send = (text: string, whenBusy: "steer" | "followUp"): void => {
		if (!held) notify("warning", "No process holds the session: the prompt waits until it is opened again.");
		void sendToSession(sessionDir, { kind: "prompt", conversation: conversationId, text, whenBusy }).catch((error: unknown) =>
			notify("error", `Not sent: ${error instanceof Error ? error.message : String(error)}`),
		);
	};

	let exit = (): void => {};
	const exited = new Promise<void>((resolve) => {
		exit = resolve;
	});
	const elsewhere = (): void => notify("info", "Change the model and thinking level in the main pane (/switch shows this branch there).");
	view = new DurableTui(
		cwd,
		{
			submit: (text) => {
				const trimmed = text.trim();
				if (trimmed === "/quit") return exit();
				if (trimmed === "/notices clear") return view.notices("clear");
				const command = /^\/(\S+)/u.exec(trimmed)?.[1];
				if (command !== undefined && (MAIN_COMMANDS.has(command) || command === "notices")) {
					return notify("info", `/${command} runs in the main pane; here, prompts, skills and templates go to this branch, /quit closes.`);
				}
				// Output streams only in the process that runs a command, and an inbox file would run it again after a crash.
				if (parseShellInput(trimmed) !== undefined) {
					return notify("info", "! commands run in the main pane (/switch shows this branch there); here, prompts go to this branch.");
				}
				if (trimmed) send(trimmed, "steer");
			},
			followUp: (text) => send(text, "followUp"),
			abort: () =>
				void sendToSession(sessionDir, { kind: "abort", conversation: conversationId }).catch((error: unknown) =>
					notify("error", `Abort not sent: ${String(error)}`),
				),
			exit,
			selectModel: elsewhere,
			cycleThinking: elsewhere,
			editorCommand: () => settings.getExternalEditorCommand(),
			warn: (message) => notify("warning", message),
		},
		{ follower: true },
	);
	const themes = new InteractiveThemeController(view.ui, {
		getSettingsManager: () => settings,
		showError: (message) => console.error(message),
		onChanged: () => view.ui.requestRender(),
	});

	let last = "";
	let reading = false;
	let lastError: string | undefined;
	const read = async (): Promise<void> => {
		if (reading) return;
		reading = true;
		try {
			const now = await fingerprint(sessionDir);
			if (now === last) return;
			last = now;
			for (const error of await readInboxFailures(sessionDir, conversationId)) notify("error", error);
			conversation = await withSession(sessionDir, async (harness) => {
				const handle = await harness.conversation(conversationId, BACKGROUND_CONTEXT);
				if (handle === undefined) throw new Error(`Conversation ${conversationId} does not exist in this session`);
				const watch = await handle.watch(BACKGROUND_CONTEXT, WHOLE_TRANSCRIPT);
				const value = watch.value;
				await watch.stop();
				return value;
			});
			lastError = undefined;
			render();
		} catch (error) {
			// Read again at the next poll, whatever changed; the same failure is said once.
			last = "";
			const message = error instanceof Error ? error.message : String(error);
			if (message !== lastError) notify("error", message);
			lastError = message;
		} finally {
			reading = false;
		}
	};
	const checkHeld = async (): Promise<void> => {
		const now = await isSessionOpen(sessionDir);
		if (now === held) return;
		held = now;
		notify(now ? "info" : "warning", now ? "The session is open again." : "The session was closed: nothing runs this branch until it is opened again.");
	};

	view.start();
	themes.applyFromSettings();
	await read();
	await checkHeld();
	if (draft !== undefined) {
		try {
			const text = await takeHandoff(draft);
			if (text !== undefined) view.editor.setText(text);
		} catch (error) {
			notify("error", error instanceof Error ? error.message : String(error));
		}
	}
	const poll = setInterval(() => void read(), POLL_MS);
	const heldPoll = setInterval(() => void checkHeld(), HELD_CHECK_MS);
	await exited;
	clearInterval(poll);
	clearInterval(heldPoll);
	themes.dispose();
	view.stop();
	return 0;
}
