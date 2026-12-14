// The shared todo list: one plan per root conversation (main, or a /tree branch), edited by it and by every subagent
// and swarm member working under it. Each tool call is one Durable commit on the root's document, so concurrent edits
// never overwrite each other, and the document rewinds, so a fork starts with the list as of its fork point.

import type { Context } from "@earendil-works/chord/context";
import {
	type ConversationId,
	defineDoc,
	defineExtension,
	defineTool,
	type DocumentReader,
	type Extension,
	section,
	type Tx,
} from "@earendil-works/pi-durable";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { oneLine } from "./host.ts";
import { Identity } from "./state.ts";

export const TODO_STATUSES = ["pending", "in_progress", "done", "blocked", "cancelled"] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];

export type TodoItem = {
	/** Stable within the list: a per-list sequence, never reused (also after removals and clears). */
	id: number;
	text: string;
	status: TodoStatus;
	/** Who works on it: `main` (the list's own conversation), a subagent's or swarm member's name. */
	owner?: string;
	/**
	 * The conversation that took it, when not the list's own: names repeat (two foreground `general` subagents, the
	 * `parallel` children of two calls, background ones of different parents), so ownership is checked by this; the name
	 * is for display. Absent for the list's own conversation, whose `main` is unique in its list, and for an item assigned
	 * by name, which the first conversation of that name to start it binds.
	 */
	ownerId?: number;
	/** Why it is blocked, how it was verified. */
	note?: string;
	createdBy: string;
	created: number;
	updated: number;
	updatedBy?: string;
	/** The tool call that added it, so a rerun after a crash finds it instead of adding it again. */
	by?: number;
};

export type TodoState = { items: TodoItem[]; next: number };

/**
 * A root conversation's todo list. Rewindable and copied as of the fork point, like `pi-durable.capability-profile`: a
 * /tree branch starts with the list as it was at the entry it forks from, and a rewind reads it as of any entry
 * (`snapshotAsOf`). Subagents and swarm members write their root's document from their own tool calls; Durable ties a
 * conversation document's history to commits, not to who made them, so the root's history holds their edits too.
 */
export const TodoDoc = defineDoc<TodoState>({
	kind: "pi-durable.todo",
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "asOf",
	initial: () => ({ items: [], next: 1 }),
	// Every edit is a small delta; a base now and then keeps replay (and as-of reads) short.
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

/** The owner name of a list's own conversation, also in a branch, which carries main's items on from its fork point. */
export const ROOT_OWNER = "main";
/** Who `/todo` commands act as. */
export const USER = "user";
/** Most items one list holds; finished ones can be removed or cleared. */
export const MAX_ITEMS = 200;
/** Items an action's result lists at most (open ones first); `list` shows them all. */
export const RESULT_ITEMS = 30;
const MAX_TEXT = 300;
const MAX_NOTE = 300;
const MAX_OWNER = 40;

const OPEN: ReadonlySet<TodoStatus> = new Set(["pending", "in_progress", "blocked"]);
export const isOpen = (item: Pick<TodoItem, "status">): boolean => OPEN.has(item.status);

/**
 * The conversation whose list `id` uses: follow `pi-durable.identity` parents up to one that is not a subagent. Main and
 * branches have no Identity (forks start without it, so a branch of a subagent is a root of its own); every subagent,
 * `parallel` child, isolated or not, and every swarm member (whose parent is the coordinator) has its parent there.
 */
export async function rootOf(read: DocumentReader, id: ConversationId, context: Context): Promise<ConversationId> {
	let current = id;
	const seen = new Set<ConversationId>();
	while (!seen.has(current)) {
		seen.add(current);
		const parent = (await read.snapshot(Identity, current, context))?.parent;
		if (parent === undefined) return current;
		current = parent as ConversationId;
	}
	return current;
}

/** How a conversation shows in the list of `root`: `main` for the root itself, else its subagent or member name. */
export async function ownerName(read: DocumentReader, id: ConversationId, root: ConversationId, context: Context): Promise<string> {
	if (id === root) return ROOT_OWNER;
	return (await read.snapshot(Identity, id, context))?.name ?? `#${id}`;
}

// ─── Actions ─────────────────────────────────────────────────────────────────

export type TodoAction =
	| { readonly kind: "add"; readonly items: readonly { text: string; owner?: string; note?: string }[] }
	| {
			readonly kind: "update";
			readonly ids: readonly number[];
			readonly status?: TodoStatus;
			readonly text?: string;
			/** `""` unassigns. */
			readonly owner?: string;
			/** `""` clears it. */
			readonly note?: string;
	  }
	| { readonly kind: "remove"; readonly ids: readonly number[] }
	/** Closed items (done, cancelled), or with `all` every item. */
	| { readonly kind: "clear"; readonly all: boolean };

/**
 * Who acts and when: its name in the list, `by` the tool call (for a rerun after a crash), `id` its conversation when that
 * is not the list's own.
 */
export type TodoActor = { readonly name: string; readonly now: number; readonly by?: number; readonly id?: number };

/** Whether `actor` owns `item`: by the conversation that took it when that is known, else by name. */
function ownedBy(item: Readonly<TodoItem>, actor: TodoActor): boolean {
	return item.owner !== undefined && (item.ownerId !== undefined ? item.ownerId === actor.id : item.owner === actor.name);
}

/** An item's owner fields for `owner`, given by `actor`: bound to the actor's conversation when it names itself. */
function ownerFields(owner: string, actor: TodoActor): Pick<TodoItem, "owner" | "ownerId"> {
	return { owner, ...(owner === actor.name && actor.id !== undefined ? { ownerId: actor.id } : {}) };
}

/** A refused action: nothing was changed. */
export class TodoError extends Error {}

const clean = (text: string, max: number): string => oneLine(text, max);
/** `#3`, a run as `#3–#5`, anything else as `#3, #7`. */
function range(ids: readonly number[]): string {
	if (ids.length === 1) return `#${ids[0]}`;
	const run = ids.every((id, index) => index === 0 || id === ids[index - 1]! + 1);
	return run ? `#${ids[0]}–#${ids.at(-1)}` : ids.map((id) => `#${id}`).join(", ");
}

/**
 * Apply one action to a list, inside the commit that writes it: one action, one transaction, so two agents editing at
 * once never lose an edit. Returns what it did; throws a TodoError (aborting the commit) when it refuses.
 */
export function applyTodo(doc: TodoState, action: TodoAction, actor: TodoActor): string {
	const find = (id: number): TodoItem => {
		const item = doc.items.find((candidate) => candidate.id === id);
		if (item === undefined) throw new TodoError(`No item #${id} in the list.`);
		return item;
	};
	switch (action.kind) {
		case "add": {
			// A rerun after a crash finds what its first run added.
			if (actor.by !== undefined) {
				const done = doc.items.filter((item) => item.by === actor.by).map((item) => item.id);
				if (done.length > 0) return `Added ${range(done)}.`;
			}
			const items = action.items.map((item) => ({ ...item, text: clean(item.text, MAX_TEXT) })).filter((item) => item.text);
			if (items.length === 0) throw new TodoError("add needs at least one item with text.");
			if (doc.items.length + items.length > MAX_ITEMS) {
				throw new TodoError(`The list holds at most ${MAX_ITEMS} items (${doc.items.length} now); remove finished ones first.`);
			}
			const ids: number[] = [];
			for (const item of items) {
				const owner = item.owner === undefined ? "" : clean(item.owner, MAX_OWNER);
				const note = item.note === undefined ? "" : clean(item.note, MAX_NOTE);
				const id = doc.next++;
				ids.push(id);
				doc.items.push({
					id,
					text: item.text,
					status: "pending",
					...(owner ? ownerFields(owner, actor) : {}),
					...(note ? { note } : {}),
					createdBy: actor.name,
					created: actor.now,
					updated: actor.now,
					...(actor.by === undefined ? {} : { by: actor.by }),
				});
			}
			return `Added ${range(ids)}.`;
		}
		case "update": {
			if (action.ids.length === 0) throw new TodoError("update needs an id (or ids).");
			if (action.status === undefined && action.text === undefined && action.owner === undefined && action.note === undefined) {
				throw new TodoError("update needs a status, text, owner or note to change.");
			}
			if (action.text !== undefined && action.ids.length > 1) throw new TodoError("text changes one item at a time.");
			const items = action.ids.map(find);
			const owner = action.owner === undefined ? undefined : clean(action.owner, MAX_OWNER);
			const notes: string[] = [];
			// Starting an item claims it: an unowned one becomes the caller's; one someone else owns needs an explicit owner,
			// so two agents starting the same item at once cannot both take it (the second sees the first's claim).
			if (action.status === "in_progress" && owner === undefined) {
				const held = items.find((item) => item.owner !== undefined && !ownedBy(item, actor));
				if (held !== undefined) {
					// Another conversation of the caller's own name: say which, or the refusal reads as nonsense.
					const who = held.owner === actor.name && held.ownerId !== undefined ? `${held.owner} (conversation #${held.ownerId})` : held.owner;
					throw new TodoError(
						`#${held.id} is ${held.status === "in_progress" ? "in progress by" : "assigned to"} ${who}; leave it, or pass owner to take it over.`,
					);
				}
			}
			for (const item of items) {
				// A claim binds the item to the caller's conversation, also one it held by name only (assigned to it).
				if (action.status === "in_progress" && owner === undefined) Object.assign(item, ownerFields(item.owner ?? actor.name, actor));
				if (owner !== undefined) {
					delete item.owner;
					delete item.ownerId;
					if (owner) Object.assign(item, ownerFields(owner, actor));
				}
				if (action.status !== undefined) item.status = action.status;
				if (action.text !== undefined) {
					const text = clean(action.text, MAX_TEXT);
					if (!text) throw new TodoError("An item's text cannot be empty.");
					item.text = text;
				}
				if (action.note !== undefined) {
					const note = clean(action.note, MAX_NOTE);
					if (note) item.note = note;
					else delete item.note;
				}
				item.updated = actor.now;
				item.updatedBy = actor.name;
			}
			if (action.status === "in_progress") {
				const ids = new Set(action.ids);
				const others = doc.items.filter(
					(item) => !ids.has(item.id) && item.status === "in_progress" && (owner ? item.owner === owner : ownedBy(item, actor)),
				);
				if (others.length > 0) notes.push(`${owner || actor.name} also has ${range(others.map((item) => item.id))} in progress.`);
			}
			const what = [
				action.status === undefined ? undefined : action.status,
				action.text === undefined ? undefined : "text",
				owner === undefined ? undefined : owner ? `owner ${owner}` : "unassigned",
				action.note === undefined ? undefined : action.note.trim() ? "note" : "note cleared",
			].filter(Boolean);
			const claimed = action.status === "in_progress" && owner === undefined ? ` (${actor.name})` : "";
			return [`Updated ${range(items.map((item) => item.id))}: ${what.join(", ")}${claimed}.`, ...notes].join(" ");
		}
		case "remove": {
			if (action.ids.length === 0) throw new TodoError("remove needs an id (or ids).");
			const present = action.ids.filter((id) => doc.items.some((item) => item.id === id));
			const gone = action.ids.filter((id) => !present.includes(id));
			// A rerun after a crash finds its items gone; that is not an error.
			dropWhere(doc, (item) => present.includes(item.id));
			return [
				present.length > 0 ? `Removed ${range(present)}.` : undefined,
				gone.length > 0 ? `No ${range(gone)} in the list (already removed?).` : undefined,
			]
				.filter(Boolean)
				.join(" ");
		}
		case "clear": {
			const removed = dropWhere(doc, (item) => action.all || !isOpen(item));
			if (removed === 0) return action.all ? "The todo list is empty." : "No done or cancelled items to clear.";
			return `Cleared ${removed} ${action.all ? "" : "finished "}item${removed === 1 ? "" : "s"}.`.replace("  ", " ");
		}
	}
}

/** Remove matching items in place (a draft keeps its other items untouched); how many went. */
function dropWhere(doc: TodoState, drop: (item: TodoItem) => boolean): number {
	let removed = 0;
	for (let index = doc.items.length - 1; index >= 0; index--) {
		if (!drop(doc.items[index]!)) continue;
		doc.items.splice(index, 1);
		removed++;
	}
	return removed;
}

/** Apply an action to `root`'s list in one commit; the outcome and the list as it is after it. */
export async function commitTodo(
	committer: { commit<T>(operation: (tx: Tx) => Promise<T>, context: Context): Promise<T> },
	root: ConversationId,
	action: TodoAction,
	actor: TodoActor,
	context: Context,
): Promise<{ message: string; list: string; ok: boolean }> {
	try {
		return await committer.commit(async (tx) => {
			const doc = await tx.doc(TodoDoc, root);
			const message = applyTodo(doc, action, actor);
			return { message, list: formatList(doc), ok: true };
		}, context);
	} catch (error) {
		if (!(error instanceof TodoError)) throw error;
		return { message: error.message, list: "", ok: false };
	}
}

// ─── Text ────────────────────────────────────────────────────────────────────

const MARK: Record<TodoStatus, string> = { pending: "[ ]", in_progress: "[>]", done: "[x]", blocked: "[!]", cancelled: "[-]" };

export type TodoCounts = { total: number; done: number; inProgress: number; blocked: number; pending: number; cancelled: number };

export function countTodo(items: readonly TodoItem[]): TodoCounts {
	const count = (status: TodoStatus) => items.filter((item) => item.status === status).length;
	const cancelled = count("cancelled");
	return {
		total: items.length - cancelled,
		done: count("done"),
		inProgress: count("in_progress"),
		blocked: count("blocked"),
		pending: count("pending"),
		cancelled,
	};
}

export function itemLine(item: Readonly<TodoItem>): string {
	const owner = item.owner === undefined ? "" : ` (${item.owner})`;
	return `#${item.id} ${MARK[item.status]} ${item.text}${owner}${item.note === undefined ? "" : ` — ${item.note}`}`;
}

function countsLine(items: readonly TodoItem[]): string {
	const counts = countTodo(items);
	return [
		`${counts.done}/${counts.total} done`,
		counts.inProgress > 0 ? `${counts.inProgress} in progress` : undefined,
		counts.blocked > 0 ? `${counts.blocked} blocked` : undefined,
		counts.pending > 0 ? `${counts.pending} pending` : undefined,
		counts.cancelled > 0 ? `${counts.cancelled} cancelled` : undefined,
	]
		.filter(Boolean)
		.join(", ");
}

/**
 * The list as the model reads it, in plan order: every open item first in priority (up to `limit`), the newest closed
 * ones in what room is left, and how many were left out.
 */
export function formatList(state: Readonly<TodoState> | undefined, limit = RESULT_ITEMS): string {
	const items = state?.items ?? [];
	if (items.length === 0) return "The todo list is empty.";
	const open = items.filter(isOpen).slice(0, limit);
	const closed = items
		.filter((item) => !isOpen(item))
		.sort((left, right) => right.updated - left.updated || right.id - left.id)
		.slice(0, Math.max(0, limit - open.length));
	const shown = new Set([...open, ...closed].map((item) => item.id));
	const lines = items.filter((item) => shown.has(item.id)).map(itemLine);
	const hidden = items.length - shown.size;
	return [
		`Todo list: ${countsLine(items)}.`,
		...lines,
		...(hidden > 0 ? [`… ${hidden} more not shown (todo list shows them all)`] : []),
	].join("\n");
}

/** Items of each kind the goal evaluator is shown at most. */
const EVALUATOR_ITEMS = 60;

/**
 * What the goal evaluator is shown: open and done items apart; undefined for an empty list. Within `maxChars` (a share
 * of the evaluator's window: a full list is ~80 KB): done items go first, the oldest of them first, then open ones from
 * the end of the plan, so what is open next stays; each kind says how many it left out.
 */
export function evaluatorTodo(state: Readonly<TodoState> | undefined, maxChars = Number.POSITIVE_INFINITY): string | undefined {
	const items = state?.items ?? [];
	if (items.length === 0) return undefined;
	const allOpen = items.filter(isOpen);
	const allClosed = items.filter((item) => !isOpen(item));
	const open = allOpen.slice(0, EVALUATOR_ITEMS).map(itemLine);
	const closed = allClosed.slice(-EVALUATOR_ITEMS).map(itemLine);
	const more = (count: number) => (count > 0 ? [`… ${count} more not shown`] : []);
	const render = () =>
		[
			`${countsLine(items)}.`,
			...(allOpen.length > 0 ? ["Open:", ...open, ...more(allOpen.length - open.length)] : ["Open: none"]),
			...(allClosed.length > 0 ? ["Done or cancelled:", ...closed, ...more(allClosed.length - closed.length)] : []),
		].join("\n");
	let text = render();
	while (text.length > maxChars && open.length + closed.length > 0) {
		// Roughly what is over, in whole lines, so a long list is cut in a few passes.
		let over = text.length - maxChars;
		while (over > 0 && closed.length > 0) over -= closed.shift()!.length + 1;
		while (over > 0 && open.length > 0) over -= open.pop()!.length + 1;
		text = render();
	}
	return text;
}

/** The open items, one per line, for a goal continuation; undefined when none are open. */
export function openTodoLines(state: Readonly<TodoState> | undefined, limit = 20): string | undefined {
	const open = (state?.items ?? []).filter(isOpen);
	if (open.length === 0) return undefined;
	const lines = open.slice(0, limit).map(itemLine);
	if (open.length > limit) lines.push(`… ${open.length - limit} more (todo list shows them)`);
	return lines.join("\n");
}

/** The dashboard's short count while the list has open items: `☐ 3/7`. */
export function todoBadge(items: readonly TodoItem[] | undefined): string | undefined {
	if (items === undefined || !items.some(isOpen)) return undefined;
	const counts = countTodo(items);
	return `☐ ${counts.done}/${counts.total}`;
}

/** A count for status lines (`swarm status`); undefined for an empty list. */
export function todoSummary(items: readonly TodoItem[] | undefined): string | undefined {
	if (items === undefined || items.length === 0) return undefined;
	const counts = countTodo(items);
	const open = counts.pending + counts.inProgress + counts.blocked;
	const progress = counts.inProgress > 0 ? ` (${counts.inProgress} in progress)` : "";
	return `todo ${counts.done}/${counts.total} done, ${open} open${progress}${counts.blocked > 0 ? `, ${counts.blocked} blocked` : ""}`;
}

// ─── The tool and its prompt section ─────────────────────────────────────────

const TODO_GUIDE = `The todo tool holds the plan of this line of work as a list shared with every subagent and swarm member working under it: all of them read and edit the same items. Each call changes the list on its own, so agents editing at once never overwrite each other, and every result shows the list as it is now.
- Use it for work of about three or more steps, or when the user asks for a plan or a list. Skip it for a single trivial step or a quick question.
- Plan up front: add the items before you start, in order, each a concrete outcome. Add steps you discover as you go.
- Keep one item in_progress per owner. Setting an item in_progress claims it for you; mark it done right after finishing it, with a note on how you verified it (the test or command you ran and what it showed). Mark an item blocked with a note saying what it waits on, and cancelled when it is no longer needed.
- Change the items you work on. Leave items another agent has in progress alone unless the user or the coordinator asks.`;

const TodoParameters = obj({
	action: oneOf(["list", "add", "update", "remove"], {
		description:
			"list: the whole list; add: new items (pending); update: change items by id; remove: delete items by id",
	}),
	items: opt(
		arr(
			obj({
				text: str({ description: "A concrete step or outcome, one line" }),
				owner: opt(str({ description: "Who will do it: main, or a subagent's or swarm member's name" })),
				note: opt(str()),
			}),
			{ description: "add: the items, in plan order" },
		),
	),
	text: opt(str({ description: "add: one item's text (instead of items); update: the item's new text" })),
	id: opt(int({ description: "update/remove: the item's id (#n)" })),
	ids: opt(arr(int(), { description: "update/remove: several items at once (update: not with text)" })),
	status: opt(
		oneOf(TODO_STATUSES, {
			description: "update: pending | in_progress (claims an unowned item for you) | done | blocked | cancelled",
		}),
	),
	owner: opt(str({ description: 'add/update: who works on it; "" unassigns. Needed to take over an item someone else owns' })),
	note: opt(str({ description: 'add/update: why it is blocked, how it was verified; "" clears it' })),
});

const text = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError: true } : {}),
});

/** The todo tool and its prompt section; profiles always keep the tool, and the section goes wherever it is offered. */
export function createTodo(): Extension {
	const tool = defineTool({
		name: "todo",
		description:
			"A shared todo list for planning and tracking multi-step work: one list for this conversation and every subagent " +
			"and swarm member under it, all editing the same items. list shows it; add adds pending items (items, or text " +
			"for one); update changes items by id (or ids): status pending | in_progress | done | blocked | cancelled, text, " +
			"owner, note (setting in_progress claims an unowned item for you); remove deletes items. Each call is applied on " +
			"its own and returns the current list.",
		parameters: TodoParameters,
		// A rerun after a crash finds the items its add made (by the call's task ID); updates set the same values again.
		replay: "safe",
		execute: async (args, api, context) => {
			const root = await rootOf(api, api.conversationId, context);
			if (args.action === "list") return text(formatList(await api.snapshot(TodoDoc, root, context), MAX_ITEMS));
			const name = await ownerName(api, api.conversationId, root, context);
			const ids = args.ids ?? (args.id === undefined ? [] : [args.id]);
			const action: TodoAction =
				args.action === "add"
					? {
							kind: "add",
							items:
								args.items ??
								(args.text === undefined
									? []
									: [
											{
												text: args.text,
												...(args.owner === undefined ? {} : { owner: args.owner }),
												...(args.note === undefined ? {} : { note: args.note }),
											},
										]),
						}
					: args.action === "update"
						? {
								kind: "update",
								ids,
								...(args.status === undefined ? {} : { status: args.status }),
								...(args.text === undefined ? {} : { text: args.text }),
								...(args.owner === undefined ? {} : { owner: args.owner }),
								...(args.note === undefined ? {} : { note: args.note }),
							}
						: { kind: "remove", ids };
			const outcome = await commitTodo(api, root, action, { name, now: api.now(), by: api.taskId, ...(api.conversationId === root ? {} : { id: api.conversationId }) }, context);
			const list = outcome.ok ? outcome.list : formatList(await api.snapshot(TodoDoc, root, context));
			return text(`${outcome.ok ? "" : "Nothing changed: "}${outcome.message}\n\n${list}`, !outcome.ok);
		},
	});
	return defineExtension({
		name: "pi-durable-todo",
		tools: [tool],
		sections: [
			// Static but for two lines that change rarely: who the conversation is in the list (fixed for its life), and
			// whether the list has open items (only when it goes from none to some and back). The items themselves never go
			// into the prompt: a section that changed on every edit would cost a system delta, and on providers that fold
			// the system prompt into one message the prompt cache, each time. Every tool result carries the list instead.
			// Only where the tool is offered (profiles keep it, but a request may still go out without it).
			section("todo", async (input, context) => {
				if (!input.agent.tools.some((offered) => offered.name === "todo")) return undefined;
				const root = await rootOf(input.read, input.conversationId, context);
				const name = await ownerName(input.read, input.conversationId, root, context);
				const list = await input.read.snapshot(TodoDoc, root, context);
				return [
					TODO_GUIDE,
					root === input.conversationId
						? `- In the list you are "${ROOT_OWNER}".`
						: `- In the list you are "${name}": it belongs to the conversation that started you (or your swarm's coordinator). Claim the items you take on and keep them up to date.`,
					(list?.items ?? []).some(isOpen)
						? "- The list has open items now; todo list shows them if they are not in your context (after a compaction, or as a new subagent)."
						: undefined,
				]
					.filter(Boolean)
					.join("\n");
			}),
		],
	});
}

// ─── Host side: /todo, the panel ─────────────────────────────────────────────

/** The list the TUI shows: the shown conversation's root's. */
export type TodoView = { readonly root: ConversationId; readonly items: readonly TodoItem[] };

export type TodoCommand =
	| { readonly kind: "list" }
	| { readonly kind: "add"; readonly text: string }
	| { readonly kind: "done"; readonly ids: number[] }
	| { readonly kind: "remove"; readonly ids: number[] }
	| { readonly kind: "clear"; readonly all: boolean }
	| { readonly kind: "usage"; readonly message: string };

export const TODO_USAGE = "Usage: /todo, /todo add <text>, /todo done <id>…, /todo rm <id>…, /todo clear [all]";

function parseIds(words: readonly string[]): number[] | undefined {
	const ids = words.flatMap((word) => word.split(",")).filter(Boolean).map((word) => /^#?(\d+)$/u.exec(word)?.[1]);
	if (ids.length === 0 || ids.some((id) => id === undefined)) return undefined;
	return [...new Set(ids.map(Number))];
}

export function parseTodoCommand(args: string): TodoCommand {
	const trimmed = args.trim();
	const [verb = "", ...rest] = trimmed.split(/\s+/u);
	const word = verb.toLowerCase();
	if (word === "" || word === "list") return rest.length === 0 ? { kind: "list" } : { kind: "usage", message: TODO_USAGE };
	if (word === "add") {
		const text = trimmed.slice(verb.length).trim();
		return text ? { kind: "add", text } : { kind: "usage", message: "Usage: /todo add <text>" };
	}
	if (word === "done" || word === "rm" || word === "remove") {
		const ids = parseIds(rest);
		if (ids === undefined) return { kind: "usage", message: `Usage: /todo ${word} <id>… (ids as /todo lists them)` };
		return { kind: word === "done" ? "done" : "remove", ids };
	}
	if (word === "clear") {
		if (rest.length === 0) return { kind: "clear", all: false };
		if (rest.length === 1 && rest[0]!.toLowerCase() === "all") return { kind: "clear", all: true };
	}
	return { kind: "usage", message: TODO_USAGE };
}

/** Run a `/todo` subcommand on the list of `shown`'s root, as the user. Returns what to say. */
export async function todoCommand(
	harness: DocumentReader & { commit<T>(operation: (tx: Tx) => Promise<T>, context: Context): Promise<T> },
	shown: ConversationId,
	args: string,
	now: number,
	context: Context,
): Promise<string> {
	const command = parseTodoCommand(args);
	if (command.kind === "usage") return command.message;
	const root = await rootOf(harness, shown, context);
	if (command.kind === "list") return formatList(await harness.snapshot(TodoDoc, root, context), MAX_ITEMS);
	const action: TodoAction =
		command.kind === "add"
			? { kind: "add", items: [{ text: command.text }] }
			: command.kind === "done"
				? { kind: "update", ids: command.ids, status: "done" }
				: command.kind === "remove"
					? { kind: "remove", ids: command.ids }
					: { kind: "clear", all: command.all };
	return (await commitTodo(harness, root, action, { name: USER, now }, context)).message;
}

/** `/todo` completions: the subcommands, then item ids (open ones for done, any for rm), then `all` after clear. */
export function todoCompletions(prefix: string, items: () => readonly TodoItem[]): AutocompleteItem[] | null {
	const verbs = [
		{ value: "add ", label: "add", description: "Add an item to the list" },
		{ value: "done ", label: "done", description: "Mark items done (by id)" },
		{ value: "rm ", label: "rm", description: "Remove items (by id)" },
		{ value: "clear", label: "clear", description: "Remove done and cancelled items (clear all: every item)" },
	];
	const space = prefix.indexOf(" ");
	if (space === -1) {
		const found = verbs.filter((verb) => verb.label.startsWith(prefix.toLowerCase()));
		return found.length === 0 ? null : found;
	}
	const verb = prefix.slice(0, space).toLowerCase();
	const rest = prefix.slice(space + 1);
	if (verb === "clear") {
		const offer = "all".startsWith(rest.toLowerCase()) && rest !== "all";
		return offer ? [{ value: "clear all", label: "all", description: "Remove every item" }] : null;
	}
	if (verb !== "done" && verb !== "rm" && verb !== "remove") return null;
	// Earlier ids stay as typed; the last word is the one being completed.
	const cut = rest.lastIndexOf(" ");
	const before = cut === -1 ? "" : rest.slice(0, cut + 1);
	const partial = rest.slice(cut + 1).replace(/^#/u, "");
	const taken = new Set((parseIds(before.trim().split(/\s+/u)) ?? []).map(Number));
	const found = items()
		.filter((item) => (verb === "done" ? isOpen(item) : true) && !taken.has(item.id) && String(item.id).startsWith(partial))
		.slice(0, 40)
		.map((item) => ({
			value: `${verb} ${before}${item.id}`,
			label: `#${item.id}`,
			description: `${MARK[item.status]} ${oneLine(item.text, 80)}${item.owner === undefined ? "" : ` (${item.owner})`}`,
		}));
	return found.length === 0 ? null : found;
}

const GLYPH: Record<TodoStatus, string> = { pending: "☐", in_progress: "▸", done: "✓", blocked: "⊘", cancelled: "✗" };

/** One line of an item for the TUI. */
export function itemRow(item: Readonly<TodoItem>, width = 120): string {
	const owner = item.owner === undefined ? "" : ` (${item.owner})`;
	return `${GLYPH[item.status]} #${item.id} ${oneLine(item.text, width)}${owner}${item.note === undefined ? "" : ` — ${oneLine(item.note, 80)}`}`;
}

/**
 * The panel above the editor while the list has open items: `☐ 3/7 · ▸ #4 <text> (owner)`, then the other items in
 * progress (bounded), so it stays a few lines however long the list is.
 */
export function todoPanel(items: readonly TodoItem[] | undefined, rows = 3): { head: string; rows: string[] } | undefined {
	if (items === undefined || !items.some(isOpen)) return undefined;
	const counts = countTodo(items);
	const active = items.filter((item) => item.status === "in_progress");
	const first = active[0] ?? items.find((item) => item.status === "pending");
	const head = [
		`☐ ${counts.done}/${counts.total}`,
		counts.blocked > 0 ? `⊘ ${counts.blocked} blocked` : undefined,
		first === undefined
			? undefined
			: `${first.status === "in_progress" ? "▸" : "next"} #${first.id} ${oneLine(first.text, 100)}${first.owner === undefined ? "" : ` (${first.owner})`}`,
	]
		.filter(Boolean)
		.join(" · ");
	const more = active.slice(1);
	const shown = more.slice(0, rows).map((item) => `  ${itemRow(item, 100)}`);
	if (more.length > rows) shown.push(`  … ${more.length - rows} more in progress`);
	return { head, rows: shown };
}

/** Bare `/todo`: the whole list, one item per line. */
export function todoReport(items: readonly TodoItem[] | undefined): string[] {
	if (items === undefined || items.length === 0) {
		return ["The todo list is empty. /todo add <text> adds an item; agents add theirs with the todo tool."];
	}
	return [`${countsLine(items)}`, "", ...items.map((item) => itemRow(item, 200))];
}

/**
 * Keeps the TUI's copy of the shown conversation's root list current: `request()` after anything that may change it
 * (the shown conversation's view, the task graph, which every tool call moves, a /todo command); reads coalesce, and
 * `apply` hears only real changes.
 */
export function followTodo(
	read: DocumentReader,
	shown: () => ConversationId,
	apply: (view: TodoView | undefined) => void,
	report: (error: unknown) => void,
	context: Context,
): { request(): void; stop(): Promise<void> } {
	let last = "";
	let running: Promise<void> | undefined;
	let again = false;
	let stopped = false;
	const refresh = async (): Promise<void> => {
		const id = shown();
		const root = await rootOf(read, id, context);
		const items = (await read.snapshot(TodoDoc, root, context))?.items ?? [];
		if (stopped || id !== shown()) return;
		const view: TodoView | undefined = items.length === 0 ? undefined : { root, items };
		const key = JSON.stringify(view ?? null);
		if (key === last) return;
		last = key;
		apply(view);
	};
	const request = (): void => {
		if (stopped) return;
		if (running !== undefined) {
			again = true;
			return;
		}
		running = refresh()
			.catch(report)
			.finally(() => {
				running = undefined;
				if (again) {
					again = false;
					request();
				}
			});
	};
	return {
		request,
		stop: async () => {
			stopped = true;
			await running;
		},
	};
}

