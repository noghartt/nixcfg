// File checkpoints and /rewind, after Claude Code's: every file the agent's `write` and `edit` change is recorded before
// and after the change, so the code can be put back as it was before any user message, with or without the
// conversation. Contents are blobs in the session directory; which content a file had when is a rewindable conversation
// document, so "as of that message" is a historical read and a fork inherits the file state of its fork point.
// Commands run through bash (and the user's `!` commands) change files this does not see.
//
// Two calls on one file at once (main and a subagent sharing its checkout) are serialized by Durable's file mutation
// queue, which the pre-image read is not inside (the queue is not exported, and a hook runs before the tool takes its
// slot): both can record the same pre-image, so the state between their two writes is in no history. A rewind to before
// both still restores the right content.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import type { UserMessage } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	type Conversation,
	type ConversationId,
	type Cursor,
	type DocumentReader,
	defineDoc,
	defineExtension,
	type EntryId,
	type Extension,
	type Harness,
	type HookApi,
	hook,
	LiveDoc,
	type TaskId,
	type ToolExecutionResult,
	type ToolHookCall,
	ToolTask,
} from "@earendil-works/pi-durable";
import { type ExecutionEnv, type FileError, getOrThrow } from "@earendil-works/pi-durable/env";
import type { SessionEntry, SessionTreeNode } from "#pi/index.js";
import type { Approvals } from "./approvals.ts";
import { isStopContinuation, PROMPT_CONTEXT } from "./hooks.ts";
import { oneLine } from "./host.ts";
import { sandboxTarget } from "./sandbox.ts";
import type { EnvBuilder } from "./spill.ts";
import { Identity } from "./state.ts";

/** Files larger than this are not checkpointed: a session would otherwise copy every version of a build artifact. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** How long a reopen waits for the environment of a restore a crash interrupted before reporting it instead. */
const RECOVER_ENV_MS = 10_000;
/** Names listed in a notice or a dialog before the rest are counted. */
const LISTED = 8;

/**
 * The tools whose calls are checkpointed, and the path each call changes. Durable's coding tools change files through
 * `write` and `edit` only; bash runs anything and is not tracked.
 */
const pathArgument = (args: Readonly<Record<string, unknown>>): string | undefined =>
	typeof args.path === "string" ? args.path : undefined;
// A Map: tool names come from anywhere (MCP servers), and `constructor` is not a tracked tool.
const TRACKED: ReadonlyMap<string, typeof pathArgument> = new Map([
	["write", pathArgument],
	["edit", pathArgument],
]);

// ─── Documents ───────────────────────────────────────────────────────────────

/**
 * One file a conversation's history changed. `env` and `path` say where it is (the execution environment's file
 * namespace, `ExecutionEnv.id`: this machine, or one sandbox; the canonical absolute path there), hashes name blobs in
 * the session's `file-history/`, and `null` means the file does not exist.
 */
export type TrackedFile = {
	env: string;
	path: string;
	/** As shown: relative to the working directory it was changed from when inside it. */
	name: string;
	/**
	 * Its content before each change this history made, oldest first: the first is what it held before the agent ever
	 * touched it. A pre-image is read right before the call, so it also holds what changed the file outside since the
	 * change before (the user's own edit, a formatter run through bash).
	 */
	before: (string | null)[];
	/**
	 * Its content after the latest change (or the latest restore). `UNKNOWN` after a change whose result nobody could
	 * read (a call a crash cut off, an environment gone since): no content equals it, so a restore asks first.
	 */
	current: string | null;
	/** Set when a version could not be kept (too large, unreadable): why. Such a file is never restored. */
	untracked?: string;
	/** Calls on it since it became untracked: what they changed could not be kept, only counted. */
	uncounted?: number;
};

/** In place of a hash: content nobody recorded. Never the name of a blob. */
export const UNKNOWN = "unknown";

/**
 * The files a conversation's history changed, by `env|path`. Rewindable, so the state as of any entry is
 * `snapshotAsOf()`, and `fork: "asOf"`, so a branch starts with the file state of its fork point. A non-isolated
 * subagent's changes are written into its ancestors' documents too (`sharers`), in commit order with theirs.
 *
 * Why a list of pre-images and not only the latest content: a rewind to entry E wants what each file held at E. The
 * post-image of the last change before E is that only if nothing outside the agent touched the file before E; the
 * pre-image of the first change after E (`now.before[k]`, with `k` the changes counted as of E) is what was really
 * there when the agent next wrote, so an edit the user made between two prompts survives a rewind to the second.
 */
export type FilesState = { files: Record<string, TrackedFile> };

export const Files = defineDoc<FilesState>({
	kind: "pi-durable.files",
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "asOf",
	initial: () => ({ files: {} }),
	// One small delta per change. Bases bound a historical read's replay but, being rewindable, are never reclaimed,
	// and each holds every file's whole list, so together they grow with the square of the number of changes: about 65
	// bytes a change in each base, so n changes store about n² / 16 bytes of bases (1 MB at 4,000 changes, 100 MB at
	// 40,000). Few of them, then: replaying 512 small deltas is nothing beside one file read.
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 512,
});

/** A tracked call's pre-image, recorded before the tool runs and consumed when its result is written. */
export type PendingCapture = { key: string; env: string; path: string; name: string; before: string | null; skip?: string };

/**
 * Pre-images of tool calls that have not written their result yet, by task ID. Apart from `Files`, so a call that
 * changes nothing leaves no history, and latest-only: a fork has no calls of its own under way.
 */
export type CapturesState = { pending: Record<string, PendingCapture> };

export const Captures = defineDoc<CapturesState>({
	kind: "pi-durable.file-captures",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ pending: {} }),
	// Two deltas per call; a base whenever no call is under way lets storage drop them.
	checkpointWhen: (value) => Object.keys(value.pending).length === 0,
});

export type RewindMode = "code" | "both";

/** One file of a restore: what it should hold, and what it held when the restore was planned. */
export type RestoreItem = { key: string; env: string; path: string; name: string; want: string | null; was: string | null };

/**
 * A restore under way. Written before the first file is touched and removed in the commit that records the outcome, so
 * a crash in between is finished on reopen (`Checkpoints.recover`).
 */
export type RestorePlan = {
	id: string;
	mode: RewindMode;
	/** The conversation whose history defines the target state, and the user message rewound to. */
	source: ConversationId;
	at: EntryId;
	/** The conversation that continues: `source` itself (code only), or the branch made just before the message. */
	conversation: ConversationId;
	/** The message's first line, for notices. */
	label: string;
	items: RestoreItem[];
	/** Files left as they are, each with why. */
	kept: string[];
	/**
	 * The item (its key) whose write is under way. A write replaces the file in place, so a crash in the middle leaves it
	 * cut short: neither as planned nor as wanted, which otherwise reads as an edit made meanwhile. A rerun writes that
	 * one again whatever it holds.
	 */
	writing?: string;
};

/** The session's restore under way, if any: restoring changes the checkout, which every conversation shares. */
export type RestoreState = { pending?: RestorePlan };

export const Restore = defineDoc<RestoreState>({
	kind: "pi-durable.restore",
	version: 1,
	scope: "session",
	initial: () => ({}),
	checkpointWhen: () => true,
});

/** The passive entry a code-only rewind writes: the model reads which files changed under it. */
export const REWIND_KIND = "pi-durable.rewind";
export type RewindNoteData = { title: string; text: string };

// ─── Blobs ───────────────────────────────────────────────────────────────────

/**
 * File contents by SHA-256 in `<session dir>/file-history/`, on this machine whatever environment the file is in.
 * Content-addressed, so a version is stored once however often it recurs, and writing one twice is harmless.
 */
export class FileHistory {
	readonly directory: string;

	constructor(sessionDirectory: string) {
		this.directory = join(sessionDirectory, "file-history");
	}

	/**
	 * Store a content and return its hash. It is on disk when this returns: the commit that names a blob must not
	 * survive a power loss the blob does not.
	 */
	async put(bytes: Uint8Array): Promise<string> {
		const hash = sha256(bytes);
		const target = join(this.directory, hash);
		// A blob already there is kept at its full size only; a shorter one was torn (a full disk, a power loss before
		// blobs were flushed) and is written again now that its content is at hand. `get` checks the content itself.
		if ((await sizeOf(target)) === bytes.byteLength) return hash;
		// Files the agent edits can hold secrets: readable by the user only, like the session's drafts.
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const temporary = join(this.directory, `${hash}.${randomUUID()}.tmp`);
		try {
			const file = await open(temporary, "wx", 0o600);
			try {
				await file.writeFile(bytes);
				await file.sync();
			} finally {
				await file.close();
			}
			await rename(temporary, target);
		} catch (error) {
			await rm(temporary, { force: true }).catch(() => {});
			throw error;
		}
		await syncDirectory(this.directory);
		return hash;
	}

	/** A stored content, checked against its name: a blob that no longer hashes to it is refused, never written back. */
	async get(hash: string): Promise<Uint8Array> {
		let bytes: Uint8Array;
		try {
			bytes = await readFile(join(this.directory, hash));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			throw new Error(`its checkpointed content is missing from the file history (${hash.slice(0, 12)})`);
		}
		if (sha256(bytes) !== hash) throw new Error(`its checkpointed content is damaged in the file history (${hash.slice(0, 12)})`);
		return bytes;
	}

	async has(hash: string): Promise<boolean> {
		return (await sizeOf(join(this.directory, hash))) !== undefined;
	}
}

function sha256(bytes: Uint8Array | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

async function sizeOf(path: string): Promise<number | undefined> {
	try {
		return (await stat(path)).size;
	} catch {
		return undefined;
	}
}

/** Flush a directory's entries, so a rename in it survives a power loss. Not every file system can; the rename stands. */
async function syncDirectory(path: string): Promise<void> {
	try {
		const directory = await open(path, "r");
		try {
			await directory.sync();
		} finally {
			await directory.close();
		}
	} catch {
		// Nothing to do about it, and the blob is readable all the same.
	}
}

// ─── Paths and images ────────────────────────────────────────────────────────

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu;

/**
 * The canonical path; for a file that does not exist yet, its canonical parent joined with its name. As Durable's file
 * mutation queue keys files, so one file reached through a symlinked directory has one history.
 */
async function canonical(env: ExecutionEnv, absolutePath: string, context: Context): Promise<string> {
	const result = await env.canonicalPath(absolutePath, context);
	if (result.ok) return result.value;
	if (result.error.code === "not_supported") return absolutePath;
	if (result.error.code !== "not_found") throw result.error;
	const parent = getOrThrow(await env.joinPath([absolutePath, ".."], context));
	if (parent === absolutePath || !absolutePath.startsWith(parent)) return absolutePath;
	const name = absolutePath.slice(parent.length + (/[/\\]$/u.test(parent) ? 0 : 1));
	return getOrThrow(await env.joinPath([await canonical(env, parent, context), name], context));
}

/** Where a tool's `path` argument points, resolved as the coding tools resolve it, then made canonical. */
export async function trackedPath(env: ExecutionEnv, path: string, context: Context): Promise<string> {
	const normalized = path.replace(UNICODE_SPACES, " ");
	const absolute = getOrThrow(await env.absolutePath(normalized.startsWith("@") ? normalized.slice(1) : normalized, context));
	return canonical(env, absolute, context);
}

const fileKey = (env: string, path: string): string => `${env}|${path}`;

/** A file's content as a stored blob (`null`: no such file), or why it cannot be kept. */
type Image = { hash: string | null } | { skip: string };

function megabytes(bytes: number): string {
	const size = bytes / (1024 * 1024);
	return `${size >= 1 ? Math.round(size) : size.toFixed(2)} MB`;
}

function listed(names: readonly string[]): string {
	const shown = names.slice(0, LISTED).join(", ");
	return names.length > LISTED ? `${shown} and ${names.length - LISTED} more` : shown;
}

const plural = (count: number, word = "file"): string => `${count} ${word}${count === 1 ? "" : "s"}`;

function userText(content: UserMessage["content"]): string {
	if (typeof content === "string") return content;
	return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

/** A prompt as the user typed it: without the context a UserPromptSubmit hook attached to it (`src/hooks.ts`). */
const typed = (text: string): string => text.replace(PROMPT_CONTEXT, "");

// ─── History ─────────────────────────────────────────────────────────────────

/**
 * The conversations whose checkout a conversation's edits change: itself, then each parent up to the first one it does
 * not share a checkout with. A subagent without isolation works in its parent's directory, so its edits belong to the
 * parent's history as well; one in its own worktree or sandbox does not (its work comes back as a git branch).
 */
export async function sharers(read: DocumentReader, id: ConversationId, context: Context): Promise<ConversationId[]> {
	const chain = [id];
	let at = id;
	while (chain.length < 16) {
		const identity = await read.snapshot(Identity, at, context);
		if (identity?.parent === undefined || identity.worktree !== undefined || identity.sandbox !== undefined) break;
		at = identity.parent as ConversationId;
		if (chain.includes(at)) break;
		chain.push(at);
	}
	return chain;
}

/** Where a conversation's tools change files: this machine or a sandbox, and the directory there. */
async function checkoutOf(read: DocumentReader, id: ConversationId, context: Context): Promise<{ where: string; cwd: string | undefined }> {
	const target = await sandboxTarget(read, id, context);
	return {
		where: target.kind === "sandbox" ? `sbx:${target.ref.provider}:${target.ref.name}` : target.kind,
		cwd: (await read.snapshot(AgentDoc, id, context))?.cwd,
	};
}

/**
 * Who is at work on the files a restore for `source` would write, if anyone: a conversation with a run whose tools
 * work in the same place, whoever started it. That is more than `source` and its subagents: main while a branch is
 * rewound, a sibling branch, a swarm member sharing the checkout, a background subagent's child. One in its own
 * worktree or sandbox works elsewhere and does not count.
 */
export async function workingInCheckout(harness: Harness, source: ConversationId, context: Context): Promise<string | undefined> {
	const ours = await checkoutOf(harness, source, context);
	let cursor: Cursor | undefined;
	do {
		const page = await harness.commit((tx) => tx.scanConversations({}, 256, cursor), context);
		for (const record of page.items) {
			if ((await harness.snapshot(LiveDoc, record.id, context))?.run === undefined) continue;
			if (record.id === source) return "this conversation's turn is still running (Esc stops it)";
			const theirs = await checkoutOf(harness, record.id, context);
			// One without a directory of its own works in the session's, which is anybody's.
			const together = theirs.cwd === undefined || ours.cwd === undefined || theirs.cwd === ours.cwd;
			if (theirs.where === ours.where && together) return `conversation #${record.id} is working in the same checkout (/stop it or wait)`;
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return undefined;
}

/** One file whose content now differs from what it was at an earlier point of the history. */
type Change = { key: string; file: TrackedFile; want: string | null };

/**
 * What a rewind to `then` would change, from the documents alone: a file changed since `then` gets the pre-image of
 * its first change after it. Files that could not be kept and were touched since `then` are listed apart.
 */
export function changesSince(now: FilesState | undefined, then: FilesState | undefined): { changes: Change[]; untracked: TrackedFile[] } {
	const changes: Change[] = [];
	const untracked: TrackedFile[] = [];
	for (const [key, file] of Object.entries(now?.files ?? {})) {
		if (file.untracked !== undefined) {
			// Named only when something happened to it since `then`: a rewind does not list every file ever given up on.
			const was = then?.files[key];
			const same = was?.untracked !== undefined && was.before.length === file.before.length && (was.uncounted ?? 0) === (file.uncounted ?? 0);
			if (!same) untracked.push(file);
			continue;
		}
		// Changes (restores included) counted as of `then`; none since means the file is as it was.
		const counted = then?.files[key]?.before.length ?? 0;
		if (counted >= file.before.length) continue;
		const want = file.before[counted]!;
		if (want !== file.current) changes.push({ key, file, want });
	}
	return { changes, untracked };
}

/** A user message of a conversation, and the tracked files changed after it. */
export type RewindPoint = {
	entry: EntryId;
	text: string;
	timestamp: number;
	/** Display names of the files a rewind to just before this message would restore. */
	changed: string[];
	message: UserMessage;
};

/** What /rewind's selector shows: the messages as a chain for pi's tree selector, each labelled with its file count. */
export type RewindTree = {
	tree: SessionTreeNode[];
	leafId: string | null;
	points: Record<string, { text: string; changed: readonly string[] }>;
};

export function pointsTree(points: readonly RewindPoint[]): RewindTree {
	const roots: SessionTreeNode[] = [];
	const described: RewindTree["points"] = {};
	let parent: SessionTreeNode | undefined;
	for (const point of points) {
		const id = String(point.entry);
		const entry = {
			id,
			parentId: parent?.entry.id ?? null,
			timestamp: new Date(point.timestamp).toISOString(),
			type: "message",
			message: point.message,
		} as SessionEntry;
		const node: SessionTreeNode = {
			entry,
			children: [],
			...(point.changed.length === 0 ? {} : { label: `${plural(point.changed.length)} changed` }),
		};
		if (parent === undefined) roots.push(node);
		else parent.children.push(node);
		parent = node;
		described[id] = { text: oneLine(point.text, 80), changed: point.changed };
	}
	return { tree: roots, leafId: parent?.entry.id ?? null, points: described };
}

// ─── Capture and rewind ──────────────────────────────────────────────────────

export interface CheckpointOptions {
	/** The session directory; blobs go to its `file-history/`. */
	readonly directory: string;
	/** The conversations' execution environments (`ExecutionEnvs.env`): local, a worktree, or a sandbox. */
	readonly env: EnvBuilder;
	/** The open Harness; hooks have no commit of their own, so the capture commits through it. */
	readonly harness: () => Harness;
	/** Asked before a restore overwrites a file changed outside the conversation; without it such a restore is refused. */
	readonly approvals?: Approvals;
	/**
	 * Who is changing the files a restore for this conversation would write, if anyone (`workingInCheckout`, and the
	 * host's `!` commands): asked before a restore is planned and again right before it writes, since the dialog in
	 * between waits for the user while prompts queue, schedules fire and subagents report.
	 */
	readonly working?: (source: ConversationId, context: Context) => Promise<string | undefined>;
	readonly maxBytes?: number;
}

export interface RewindRequest {
	readonly conversation: Conversation;
	/** The user message to rewind to: files become what they were just before it. */
	readonly at: EntryId;
	readonly mode: RewindMode;
	/** `both`: make (or find) the branch that ends just before the message; called once the restore goes ahead. */
	readonly branch?: () => Promise<{ next: Conversation; text?: string }>;
}

export type RewindResult =
	| { readonly status: "refused" | "cancelled" | "nothing"; readonly message: string }
	| {
			readonly status: "done";
			readonly message: string;
			readonly restored: readonly string[];
			readonly kept: readonly string[];
			/** `both`: the branch to show, and the message's text for the editor. */
			readonly next?: Conversation;
			readonly text?: string;
	  };

/** What a restore did: names for the notice, and the items whose file now holds what was wanted. */
type Outcome = { restored: string[]; failed: string[]; settled: RestoreItem[] };

/** Result codes of a call the Harness ended before the tool ran: nothing was written. */
const NOT_RUN: ReadonlySet<string | undefined> = new Set(["blocked", "tool_unavailable", "invalid_arguments", "abandoned"]);
/** Result codes of a call a crash cut off: it may have written, and the file was not read until the next open. */
const CUT_OFF: ReadonlySet<string | undefined> = new Set(["interrupted", "restart_limit"]);

/** How a tracked call ended, as far as its record goes. */
type Ending = {
	failed: boolean;
	/** Cut off by a crash: what the file holds was read at the next open, after whatever happened to it meanwhile. */
	cut: boolean;
	/** The content the call was to write, when its arguments say (`write`): a cut-off call that left exactly it is known. */
	wrote?: string;
};

async function dropCapture(harness: Harness, id: ConversationId, task: string, context: Context): Promise<void> {
	await harness.commit(async (tx) => {
		delete (await tx.doc(Captures, id)).pending[task];
	}, context);
}

/**
 * Every pass of a tracked call starts without a capture: `beforeTool` reruns after a crash before the call's intent,
 * and the attempt that crashed may have recorded a pre-image already. If this pass then ends before the checkpoints'
 * own hook (an earlier hook refuses or parks the call, the hook itself fails), that pre-image would be settled as a
 * change of a call that never ran. Install it before every extension whose `beforeTool` can refuse a call.
 */
export function captureReset(harness: () => Harness | undefined): Extension {
	return defineExtension({
		name: "pi-durable-checkpoints-reset",
		hooks: [
			hook(ToolTask, {
				beforeTool: async (call, api, context) => {
					if (!TRACKED.has(call.name)) return undefined;
					const task = String(api.taskId);
					try {
						const opened = harness();
						const stale = (await api.snapshot(Captures, api.conversationId, context))?.pending[task];
						if (stale !== undefined && opened !== undefined) await dropCapture(opened, api.conversationId, task, context);
					} catch (error) {
						// A throw would refuse the call; what is left is dropped by the checkpoints' own hooks.
						if (aborted(context)) throw error;
					}
					return undefined;
				},
			}),
		],
	});
}

export class Checkpoints {
	readonly history: FileHistory;
	readonly extension: Extension;
	/** Where warnings go (a file too large to keep, a capture that failed); the host sets it once its notices are up. */
	notice: (level: "info" | "warning", message: string) => void = () => {};
	readonly #env: EnvBuilder;
	readonly #harness: () => Harness;
	readonly #approvals: Approvals | undefined;
	readonly #working: CheckpointOptions["working"];
	readonly #maxBytes: number;

	constructor(options: CheckpointOptions) {
		this.history = new FileHistory(options.directory);
		this.#env = options.env;
		this.#harness = options.harness;
		this.#approvals = options.approvals;
		this.#working = options.working;
		this.#maxBytes = options.maxBytes ?? MAX_FILE_BYTES;
		// Install it after every extension that may rewrite a call's arguments (the profile's hook, user hooks): the last
		// `beforeTool` sees the arguments the tool runs with.
		this.extension = defineExtension({
			name: "pi-durable-checkpoints",
			hooks: [
				hook(ToolTask, {
					beforeTool: (call, api, context) => this.#before(call, api, context),
					afterTool: (call, result, api, context) => this.#after(call, result, api, context),
				}),
			],
		});
	}

	async #envOf(read: DocumentReader, id: ConversationId, context: Context): Promise<ExecutionEnv | undefined> {
		const cwd = (await read.snapshot(AgentDoc, id, context))?.cwd;
		return this.#env({ conversationId: id, ...(cwd === undefined ? {} : { cwd }), read }, context);
	}

	async #image(env: ExecutionEnv, path: string, context: Context): Promise<Image> {
		const unreadable = (error: FileError): Image => {
			if (error.code === "aborted") throw error;
			if (error.code === "not_found" || error.code === "not_directory") return { hash: null };
			// What `fileInfo` has no kind for (a FIFO, a socket, a device) is never opened: a read of one can wait forever.
			if (error.code === "invalid") return { skip: "not a regular file" };
			return { skip: `unreadable (${error.code})` };
		};
		let info = await env.fileInfo(path, context);
		if (info.ok && info.value.kind === "symlink") {
			// `fileInfo` does not follow a link and a read does: what it leads to is looked at before it is opened. Tracked
			// paths are canonical, so a link here dangles or was put there since.
			const target = await env.canonicalPath(path, context);
			if (target.ok) info = await env.fileInfo(target.value, context);
			else if (target.error.code !== "not_supported") return unreadable(target.error);
		}
		if (!info.ok) return unreadable(info.error);
		if (info.value.kind === "directory") return { skip: "a directory" };
		const tooLarge = { skip: `larger than ${megabytes(this.#maxBytes)}` };
		if (info.value.kind === "file" && info.value.size > this.#maxBytes) return tooLarge;
		const bytes = await env.readBinaryFile(path, context);
		if (!bytes.ok) return unreadable(bytes.error);
		if (bytes.value.byteLength > this.#maxBytes) return tooLarge;
		return { hash: await this.history.put(bytes.value) };
	}

	/**
	 * Before a tracked call: keep the file's content and record it against the call's task. Reruns with the phase (a
	 * crash before intent), each time recording what is there then (`captureReset` dropped the attempt before); it never
	 * runs once the tool may have written.
	 */
	async #before(call: ToolHookCall, api: HookApi, context: Context): Promise<undefined> {
		const path = TRACKED.get(call.name)?.(call.arguments);
		if (path === undefined) return undefined;
		try {
			const env = await this.#envOf(api, api.conversationId, context);
			if (env === undefined) return undefined;
			const file = await trackedPath(env, path, context);
			const root = await canonical(env, env.cwd, context).catch(() => env.cwd);
			const before = await this.#image(env, file, context);
			const capture: PendingCapture = {
				key: fileKey(env.id, file),
				env: env.id,
				path: file,
				name: file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file,
				...("skip" in before ? { before: null, skip: before.skip } : { before: before.hash }),
			};
			await this.#harness().commit(async (tx) => {
				(await tx.doc(Captures, api.conversationId)).pending[String(api.taskId)] = capture;
			}, context);
		} catch (error) {
			if (aborted(context)) throw error;
			// The call goes on without a pre-image of this pass, so none of an earlier pass may stand in for it.
			await dropCapture(this.#harness(), api.conversationId, String(api.taskId), context).catch(() => {});
			// An edit is not refused because its checkpoint failed; the user is told that this one cannot be rewound.
			this.notice("warning", `Checkpoint: ${path} was not recorded before ${call.name} (${message(error)}); /rewind will not restore this change.`);
		}
		return undefined;
	}

	/** After the call, on every result it writes (also an abort's or an interruption's): record what the file holds now. */
	async #after(call: ToolHookCall, result: ToolExecutionResult, api: HookApi, context: Context): Promise<undefined> {
		if (!TRACKED.has(call.name)) return undefined;
		const task = String(api.taskId);
		const capture = (await api.snapshot(Captures, api.conversationId, context))?.pending[task];
		if (capture === undefined) return undefined;
		const codes = (result.diagnostics ?? []).map((diagnostic) => diagnostic.code);
		try {
			// Refused, or abandoned before it started: the tool never ran, so whatever the file holds now is not its doing.
			if (codes.some((code) => NOT_RUN.has(code))) return void (await dropCapture(this.#harness(), api.conversationId, task, context));
			const cut = codes.some((code) => CUT_OFF.has(code));
			const content = cut && call.name === "write" ? call.arguments.content : undefined;
			const ending: Ending = { failed: result.isError === true, cut, ...(typeof content === "string" ? { wrote: sha256(content) } : {}) };
			await this.#settle(api, api.conversationId, task, capture, ending, context);
		} catch (error) {
			if (aborted(context)) throw error;
			// The capture stays pending; the next open settles it as a call that was cut off.
			this.notice("warning", `Checkpoint: ${capture.name} was not recorded after ${call.name} (${message(error)}).`);
		}
		return undefined;
	}

	/**
	 * Turn a call's pre-image and the file's content now into history, in one commit with the capture's removal, so a
	 * rerun records nothing twice. Written to every conversation that shares the checkout (`sharers`).
	 */
	async #settle(
		read: DocumentReader,
		conversationId: ConversationId,
		task: string,
		capture: PendingCapture,
		ending: Ending,
		context: Context,
	): Promise<void> {
		// An environment that cannot be had any more (a sandbox that is gone) leaves this one change unread, not the file
		// untracked: its history before it still restores.
		const env = await this.#envOf(read, conversationId, context).catch((error: unknown) => {
			if (aborted(context)) throw error;
			return undefined;
		});
		const after = env === undefined || env.id !== capture.env ? undefined : await this.#image(env, capture.path, context);
		const targets = await sharers(read, conversationId, context);
		let skipped: string | undefined;
		await this.#harness().commit(async (tx) => {
			const captures = await tx.doc(Captures, conversationId);
			if (captures.pending[task] === undefined) return;
			delete captures.pending[task];
			for (const target of targets) {
				const reason = record((await tx.doc(Files, target)).files, capture, after, ending);
				if (target === conversationId) skipped = reason;
			}
		}, context);
		if (skipped !== undefined) {
			this.notice("warning", `Checkpoint: ${capture.name} is not checkpointed (${skipped}); /rewind will not restore it.`);
		}
	}

	/** The shown conversation's user messages, oldest first, each with the tracked files changed after it. */
	async points(conversation: Conversation, context: Context): Promise<RewindPoint[]> {
		const harness = this.#harness();
		const now = await harness.snapshot(Files, conversation.id, context);
		const points: RewindPoint[] = [];
		let cursor: Cursor | undefined;
		do {
			const page = await conversation.entries({ order: "ascending" }, 256, cursor, context);
			for (const entry of page.items) {
				const user = entry.model?.[0];
				// A Stop hook's continuation is a `pi.user` entry nobody typed: not a point to go back to.
				if (entry.kind !== "pi.user" || user?.role !== "user" || isStopContinuation(entry)) continue;
				const then = now === undefined ? undefined : await harness.snapshotAsOf(Files, conversation.id, entry.id, context);
				const raw = userText(user.content);
				const text = typed(raw);
				points.push({
					entry: entry.id,
					text,
					timestamp: user.timestamp,
					changed: changesSince(now, then).changes.map((change) => change.file.name),
					// The selector shows the message: what a hook attached to it is not the user's.
					message: text === raw ? user : { ...user, content: text },
				});
			}
			cursor = page.next;
		} while (cursor !== undefined);
		return points;
	}

	/**
	 * Put the tracked files back as they were just before a user message. A file whose content is not what this history
	 * last recorded was changed outside it (by the user, bash, another conversation): those are listed and the user
	 * decides (overwrite, keep, cancel); without a dialog the restore is refused and nothing is touched. Refused, too,
	 * while anyone works on the same files (`CheckpointOptions.working`). The plan is committed before the first write
	 * and removed with the outcome, so a crash in between is finished on reopen.
	 */
	async rewind(request: RewindRequest, context: Context): Promise<RewindResult> {
		const harness = this.#harness();
		const source = request.conversation;
		if (request.mode === "both" && request.branch === undefined) throw new Error("A rewind of code and conversation needs its branch");
		const working = async (): Promise<string | undefined> => this.#working?.(source.id, context);
		const refused = (who: string, branch?: Conversation): RewindResult => ({
			status: "refused",
			message:
				`Not rewound: ${who}. Files are not restored under a working agent; nothing was changed.` +
				(branch === undefined ? "" : ` The branch made for it is conversation #${branch.id} (/switch).`),
		});
		// One restore at a time: an interrupted one is finished before another is planned over it.
		if ((await harness.snapshot(Restore, context))?.pending !== undefined) {
			const busy = await working();
			if (busy !== undefined) return refused(busy);
			const finished = await this.recover(context);
			if (finished !== undefined) this.notice("warning", finished);
		}
		const entry = (await source.entries({ minEntryId: request.at, maxEntryId: request.at }, 1, undefined, context)).items[0];
		const user = entry?.model?.[0];
		if (entry === undefined || entry.kind !== "pi.user" || user?.role !== "user") {
			throw new Error(`Entry ${request.at} is not a user message of this conversation`);
		}
		const label = oneLine(typed(userText(user.content)), 60);
		// The draft for the editor is the message as typed, whatever the host read from the entry.
		const draft = (text: string | undefined): { text?: string } => (text === undefined ? {} : { text: typed(text) });
		const now = await harness.snapshot(Files, source.id, context);
		const then = now === undefined ? undefined : await harness.snapshotAsOf(Files, source.id, request.at, context);
		const { changes, untracked } = changesSince(now, then);
		const kept = untracked.map((file) => `${file.name} (not checkpointed: ${file.untracked})`);
		if (changes.length === 0) {
			const note = kept.length === 0 ? "" : ` Not checkpointed: ${listed(kept)}.`;
			if (request.mode === "code") {
				return { status: "nothing", message: `No tracked file changed after “${label}”; nothing to restore.${note}` };
			}
			const branched = await request.branch?.();
			return {
				status: "done",
				message: `Rewound the conversation to before “${label}”; no tracked file had changed after it.${note}`,
				restored: [],
				kept,
				...(branched === undefined ? {} : { next: branched.next }),
				...draft(branched?.text),
			};
		}

		const busy = await working();
		if (busy !== undefined) return refused(busy);
		const env = await this.#envOf(harness, source.id, context);
		const items: RestoreItem[] = [];
		const conflicts: RestoreItem[] = [];
		for (const { key, file, want } of changes) {
			if (env === undefined || env.id !== file.env) {
				kept.push(`${file.name} (changed in another environment, ${file.env})`);
				continue;
			}
			// What it holds now decides whether to ask; the write reads it again (`#apply`).
			const disk = await this.#image(env, file.path, context);
			if ("skip" in disk) {
				kept.push(`${file.name} (${disk.skip} now)`);
				continue;
			}
			const item: RestoreItem = { key, env: file.env, path: file.path, name: file.name, want, was: disk.hash };
			if (disk.hash === want || disk.hash === file.current) items.push(item);
			else conflicts.push(item);
		}
		if (conflicts.length > 0) {
			const names = conflicts.map((item) => item.name);
			if (this.#approvals?.canChoose !== true) {
				return {
					status: "refused",
					message: `Not rewound: ${listed(names)} changed outside this conversation since the last checkpoint, and there is no dialog to ask whether to overwrite. Nothing was changed.`,
				};
			}
			const choice = await this.#approvals.choose(
				{
					title: `Rewind: ${plural(conflicts.length)} changed outside this conversation`,
					message: `Changed since the last checkpoint (by you, a shell command, another conversation, or a call a crash cut off): ${listed(names)}`,
					choices: [
						{ value: "overwrite", label: "Overwrite them", description: "Restore them too; what they hold now is kept in the session's file history" },
						{ value: "skip", label: "Keep them", description: `Leave them as they are and restore the other ${plural(items.length)}` },
						{ value: "cancel", label: "Cancel", description: "Restore nothing" },
					],
				},
				context.abortSignal,
			);
			// Dismissing the dialog is the cautious answer.
			if (choice === undefined || choice === "cancel") return { status: "cancelled", message: "Rewind cancelled; nothing was changed." };
			if (choice === "overwrite") items.push(...conflicts);
			else kept.push(...names.map((name) => `${name} (changed outside, kept)`));
		}

		// The dialog waited for as long as the user took, and making the branch takes a while too: whoever started working
		// meanwhile (a queued prompt, a schedule, a subagent's report, a `!` command) is found right before the writes.
		let started = await working();
		if (started !== undefined) return refused(started);
		const branched = request.mode === "both" ? await request.branch?.() : undefined;
		if (branched !== undefined && (started = await working()) !== undefined) return refused(started, branched.next);
		const plan: RestorePlan = {
			id: randomUUID(),
			mode: request.mode,
			source: source.id,
			at: request.at,
			conversation: branched?.next.id ?? source.id,
			label,
			items,
			kept,
		};
		await harness.commit(async (tx) => {
			(await tx.doc(Restore)).pending = plan;
		}, context);
		const outcome = await this.#apply(plan, env, context);
		const message = await this.#finish(plan, outcome, context);
		return {
			status: "done",
			message,
			restored: outcome.restored,
			kept: [...plan.kept, ...outcome.failed],
			...(branched === undefined ? {} : { next: branched.next }),
			...draft(branched?.text),
		};
	}

	/**
	 * Write the plan's files. Each is read again right before its write, however long ago the plan was made (the dialog
	 * may have been open for minutes, a rerun comes after a reopen): the read stores what is there, so nothing a restore
	 * replaces is only on the disk it overwrites, and a file that is neither as planned nor as wanted changed since and
	 * is kept. Idempotent: an item already as wanted is left alone, so a rerun finishes what a crash cut short, and the
	 * one file whose write the crash cut (`RestorePlan.writing`) is written again. A failed file does not stop the
	 * rest; an abort does, leaving the plan for `recover`.
	 */
	async #apply(plan: RestorePlan, env: ExecutionEnv | undefined, context: Context): Promise<Outcome> {
		const harness = this.#harness();
		const outcome: Outcome = { restored: [], failed: [], settled: [] };
		let writing = plan.writing;
		const mark = async (key: string | undefined): Promise<void> => {
			await harness.commit(async (tx) => {
				const pending = (await tx.doc(Restore)).pending;
				if (pending?.id !== plan.id) return;
				if (key === undefined) delete pending.writing;
				else pending.writing = key;
			}, context);
			writing = key;
		};
		for (const item of plan.items) {
			if (aborted(context)) throw context.abortSignal?.reason ?? new Error("aborted");
			if (env === undefined || env.id !== item.env) {
				outcome.failed.push(`${item.name} (its environment, ${item.env}, is not available)`);
				continue;
			}
			try {
				const disk = await this.#image(env, item.path, context);
				if ("skip" in disk) {
					outcome.failed.push(`${item.name} (${disk.skip} now, kept)`);
					continue;
				}
				const name = item.want === null ? `${item.name} (removed)` : item.name;
				if (disk.hash === item.want) {
					// A file as wanted that was not so when planned is one a cut-off attempt wrote (or somebody put right).
					if (item.was !== item.want) outcome.restored.push(name);
					outcome.settled.push(item);
					continue;
				}
				if (disk.hash !== item.was && writing !== item.key) {
					outcome.failed.push(`${item.name} (changed since the restore was planned, kept)`);
					continue;
				}
				// Read and checked before the file is touched: a damaged blob fails this item and leaves the file whole.
				const bytes = item.want === null ? undefined : await this.history.get(item.want);
				if (writing !== item.key) await mark(item.key);
				const result = bytes === undefined ? await env.remove(item.path, { force: true }, context) : await env.writeFile(item.path, bytes, context);
				if (!result.ok) throw result.error;
				if (bytes !== undefined) {
					// On disk before the plan may go; an environment that cannot flush has written all the same.
					const flushed = await env.flushFile(item.path, context);
					if (!flushed.ok && flushed.error.code === "aborted") throw flushed.error;
				}
				outcome.restored.push(name);
				outcome.settled.push(item);
				// Whole now: from here a different content is somebody's edit again. Left set, it only makes a rerun write
				// this file once more.
				await mark(undefined).catch(() => {});
			} catch (error) {
				if (aborted(context)) throw error;
				outcome.failed.push(`${item.name} (${message(error)})`);
			}
		}
		return outcome;
	}

	/**
	 * Record a restore's outcome and drop its plan, in one commit: the files' new contents in the history of the
	 * conversation that continues, and for a code-only rewind the entry that tells the model. Returns the notice.
	 */
	async #finish(plan: RestorePlan, outcome: Outcome, context: Context): Promise<string> {
		const harness = this.#harness();
		const kept = [...plan.kept, ...outcome.failed];
		const summary =
			(outcome.restored.length === 0
				? `No file needed restoring to before “${plan.label}”.`
				: `Restored ${plural(outcome.restored.length)} to before “${plan.label}”: ${listed(outcome.restored)}.`) +
			(kept.length === 0 ? "" : ` Not restored: ${listed(kept)}.`);
		const target = await harness.conversation(plan.conversation, context);
		// A branch starts with the files as of its fork point, the entry before the message; the restore goes to the
		// message itself, which also holds what was recorded in between (a background subagent's edits).
		const then = plan.mode === "both" ? await harness.snapshotAsOf(Files, plan.source, plan.at, context) : undefined;
		const targets = plan.mode === "code" ? await sharers(harness, plan.conversation, context) : [plan.conversation];
		const now = Date.now();
		await harness.commit(async (tx) => {
			const restore = await tx.doc(Restore);
			if (restore.pending?.id !== plan.id) return;
			if (plan.mode === "code" && target !== undefined && outcome.restored.length > 0) {
				const text =
					`[files restored] The user rewound the code, not the conversation, to how it was before their message ` +
					`“${plan.label}”. ${summary} What this conversation shows of those files after that message no longer ` +
					"matches the disk: read a file again before you rely on or edit it.";
				const data: RewindNoteData = { title: "files restored", text: summary };
				await target.submit(tx, {
					type: "write",
					entry: { kind: REWIND_KIND, data, model: [{ role: "user", content: text, timestamp: now }] },
				});
			}
			for (const id of targets) {
				const files = (await tx.doc(Files, id)).files;
				for (const [key, file] of Object.entries(then?.files ?? {})) {
					if (JSON.stringify(files[key]) !== JSON.stringify(file)) files[key] = { ...file, before: [...file.before] };
				}
				for (const item of outcome.settled) {
					const file = files[item.key];
					if (file === undefined) continue;
					// In place, a restore is one more change of the history, so a later rewind to a point between the
					// message and now finds what the file held there. A branch starts at the restored state instead.
					if (plan.mode === "code" && item.was !== item.want) file.before.push(item.was);
					if (file.current !== item.want) file.current = item.want;
				}
			}
			delete restore.pending;
		}, context);
		return `${summary} Changes made through bash or ! commands are not tracked.`;
	}

	/**
	 * On reopen: settle captures whose call ended without recording its result (past Durable's restart limit, or a
	 * failed read) as calls that were cut off, then finish a restore a crash interrupted. Returns what to tell the user,
	 * if anything.
	 */
	async recover(context: Context): Promise<string | undefined> {
		const harness = this.#harness();
		// A session sandbox still being made would hold the reopen for minutes: environments get a bounded wait.
		const bounded = (): Context => withAbortSignal(AbortSignal.timeout(RECOVER_ENV_MS), context);
		await this.#settleLeftovers(bounded).catch((error) => this.notice("warning", `Checkpoint: ${message(error)}`));
		const plan = (await harness.snapshot(Restore, context))?.pending;
		if (plan === undefined) return undefined;
		let env: ExecutionEnv | undefined;
		let unavailable = "";
		try {
			env = await this.#envOf(harness, plan.source, bounded());
		} catch (error) {
			unavailable = ` (${message(error)})`;
		}
		const outcome =
			env === undefined
				? { restored: [], settled: [], failed: plan.items.map((item) => `${item.name} (no environment${unavailable})`) }
				: await this.#apply(plan, env, context);
		const summary = await this.#finish(plan, outcome, context);
		const where = plan.conversation === plan.source ? "" : ` Its branch is conversation #${plan.conversation} (/switch).`;
		return `A file restore was interrupted and has been finished. ${summary}${where}`;
	}

	async #settleLeftovers(bounded: () => Context): Promise<void> {
		const harness = this.#harness();
		let cursor: Cursor | undefined;
		do {
			const context = bounded();
			const page = await harness.commit((tx) => tx.scanConversations({}, 256, cursor), context);
			for (const conversation of page.items) {
				const pending = (await harness.snapshot(Captures, conversation.id, context))?.pending ?? {};
				for (const [task, capture] of Object.entries(pending)) {
					// A call still to be recovered records its own result when it resumes.
					const record = await harness.getTask(Number(task) as TaskId, context);
					if (record !== undefined && record.state.status !== "terminal") continue;
					await this.#settle(harness, conversation.id, task, capture, { failed: false, cut: true }, bounded());
				}
			}
			cursor = page.next;
		} while (cursor !== undefined);
	}
}

/**
 * One call's effect on one conversation's history: a call that left the file holding something else adds its
 * pre-image and moves `current`, whether it succeeded or failed (a failed call can have written); one that left the
 * content it found (refused, failed before writing, or writing the same) leaves nothing, so `current` still tells a
 * restore that the file was changed outside. `after` is what the file holds now, undefined when it could not be
 * looked at (its environment is gone): then, and after a call a crash cut off, the change is recorded with `current`
 * unknown. Returns why the file became untracked, when it just did.
 */
function record(files: Record<string, TrackedFile>, capture: PendingCapture, after: Image | undefined, ending: Ending): string | undefined {
	const known = files[capture.key];
	const skip = capture.skip ?? (after !== undefined && "skip" in after ? after.skip : undefined);
	if (skip !== undefined) {
		// A call that failed on a file that could not be read changed nothing worth a warning.
		if (known === undefined && capture.skip !== undefined && ending.failed) return undefined;
		if (known?.untracked !== undefined) {
			if (!ending.failed) known.uncounted = (known.uncounted ?? 0) + 1;
			return undefined;
		}
		if (known === undefined) {
			const { env, path, name, before } = capture;
			files[capture.key] = { env, path, name, before: [before], current: before, untracked: skip };
		} else known.untracked = skip;
		return skip;
	}
	let current = UNKNOWN as string | null;
	if (after !== undefined) {
		current = (after as { hash: string | null }).hash;
		if (current === capture.before) return undefined;
		// Read at the next open, the file holds the call's write and whatever was done to it while the session was down.
		if (ending.cut && current !== ending.wrote) current = UNKNOWN;
	}
	if (known === undefined) {
		const { env, path, name, before } = capture;
		files[capture.key] = { env, path, name, before: [before], current };
	} else {
		known.before.push(capture.before);
		known.current = current;
	}
	return undefined;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A function, so a check after an await is not narrowed away by one before it. */
function aborted(context: Context): boolean {
	return context.abortSignal?.aborted === true;
}
