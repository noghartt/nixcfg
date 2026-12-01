// The Rex board (`pi-durable rex`): reading Rex's panes and their pi-durable status, joining them with the sessions on
// disk, sorting by what needs the user, and the `rex` calls Enter makes. Rex itself is a stand-in: a function for most
// tests, a script on PI_DURABLE_REX for the real runner. No network.

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import lockfile from "proper-lockfile";
import { initTheme } from "#pi/index.js";
import { parseMainArgs } from "./cli-args.ts";
import {
	type BoardRow,
	boardReport,
	joinBoard,
	jumpCommands,
	jumpTo,
	loadBoard,
	noAutostart,
	parsePaneStatus,
	readRexPanes,
	reopenArgs,
	type RexPane,
	type RexRun,
	runRex,
	tabLabel,
	tally,
	where,
} from "./rex-board.ts";
import { actOn, boardItems } from "./rex-board-view.ts";
import type { LiveStatus, SessionListing } from "./sessions.ts";

function listing(id: string, extra: Partial<SessionListing> = {}): SessionListing {
	return {
		path: `/sessions/${id}`,
		id,
		cwd: "/work/project",
		created: new Date(0),
		modified: new Date("2026-01-01T00:00:00Z"),
		messageCount: 1,
		firstMessage: `task ${id}`,
		allMessagesText: `task ${id}`,
		...extra,
	};
}

function live(pid: number, busy = false): LiveStatus {
	return { pid, busy, running: busy ? 1 : 0, conversations: 1, watchers: 0, cost: 0.5, updated: "2026-01-01T00:00:00Z" };
}

function pane(block: string, status?: RexPane["status"]): RexPane {
	return {
		session: "session:a",
		sessionLabel: "work",
		window: `window:${block}`,
		windowLabel: `tab-${block}`,
		windowIndex: 1,
		block: `block:${block}`,
		...(status === undefined ? {} : { status }),
	};
}

function statusJson(records: object[]): string {
	return JSON.stringify({ records });
}

/** A stand-in `rex`: answers by the command, records every call. */
function fakeRex(answers: Record<string, string | Error>): { run: RexRun; calls: string[][] } {
	const calls: string[][] = [];
	const run: RexRun = async (args) => {
		calls.push([...args]);
		const key = args[0] === "block" ? `status ${args[5]}` : args[0] === "api" ? `view ${args[3]}` : args.join(" ");
		const answer = answers[key];
		if (answer === undefined) throw new Error(`unexpected rex ${args.join(" ")}`);
		if (answer instanceof Error) throw answer;
		return answer;
	};
	return { run, calls };
}

test("a pane's status keeps pi-durable's root record and counts its working agents", () => {
	const status = parsePaneStatus(
		statusJson([
			{ state: "blocked", app: "pi-durable", effective_app: "pi-durable", msg: "Approve bash?", owner: { pid: 42 }, updated_at: "t" },
			{ id: "agents/1", state: "working", effective_app: "pi-durable", msg: "reviewer" },
			{ id: "agents/2", state: "working", effective_app: "pi-durable" },
			{ state: "working", app: "claude", effective_app: "claude", owner: { pid: 7 } },
		]),
	);
	assert.deepEqual(status, { state: "blocked", msg: "Approve bash?", pid: 42, updated: "t", agents: 2 });
	assert.equal(parsePaneStatus(statusJson([{ state: "working", effective_app: "claude" }])), undefined);
	assert.equal(parsePaneStatus("not json"), undefined);
	assert.equal(parsePaneStatus(statusJson([])), undefined);
});

test("Rex's panes are read from every session, skipping what disappears or fails", async () => {
	const view = (windows: object[]) => JSON.stringify({ windows });
	const { run, calls } = fakeRex({
		"ls --json": JSON.stringify({ sessions: [{ session_id: "session:a", label: "work" }, { session_id: "session:b" }, { session_id: "session:gone" }] }),
		"view session:a": view([
			{
				window_id: "window:1",
				label: "api",
				layers: [
					{
						blocks: [
							{ block_id: "block:1", creator_name: "com.superlogical.terminal" },
							{ block_id: "block:web", creator_name: "com.example.browser" },
						],
					},
				],
			},
			{ window_id: "window:2", layers: [{ blocks: [{ block_id: "block:2", creator_name: "com.superlogical.terminal" }] }] },
		]),
		"view session:b": view([{ window_id: "window:3", label: "web", layers: [{ blocks: [{ block_id: "block:3" }] }] }]),
		"view session:gone": new Error("session not found"),
		"status block:1": statusJson([{ state: "working", effective_app: "pi-durable", msg: "Running bash", owner: { pid: 11 } }]),
		"status block:2": statusJson([]),
		"status block:3": new Error("block not found"),
	});
	const panes = await readRexPanes(run);
	const byBlock = new Map(panes.map((item) => [item.block, item]));
	assert.deepEqual([...byBlock.keys()].sort(), ["block:1", "block:2", "block:3"]);
	assert.deepEqual(byBlock.get("block:1"), {
		session: "session:a",
		sessionLabel: "work",
		window: "window:1",
		windowLabel: "api",
		windowIndex: 1,
		block: "block:1",
		status: { state: "working", msg: "Running bash", pid: 11, agents: 0 },
	});
	assert.equal(byBlock.get("block:2")?.windowIndex, 2);
	assert.equal(byBlock.get("block:2")?.status, undefined);
	assert.equal(byBlock.get("block:3")?.sessionLabel, undefined);
	assert.ok(calls.some((args) => args.join(" ") === "block call -s session:a -b block:1 program_status"));
	assert.ok(!calls.some((args) => args.includes("block:web")), "non-terminal blocks are not probed");
});

test("no Rex server means no panes, not an error", async () => {
	assert.deepEqual(await readRexPanes(fakeRex({ "ls --json": new Error("no server") }).run), []);
});

test("sessions join their panes by pid and sort by what they need from the user", () => {
	const rows = joinBoard(
		[
			{ session: listing("closed", { modified: new Date("2026-02-01T00:00:00Z") }), open: false },
			{ session: listing("idle", { live: live(1) }), open: true },
			{ session: listing("blocked", { live: live(2) }), open: true },
			{ session: listing("done-but-busy", { live: live(3, true) }), open: true },
			{ session: listing("done", { live: live(4) }), open: true },
			{ session: listing("outside", { live: live(5, true) }), open: true },
			{ session: listing("failed", { live: live(6) }), open: true },
			// A crashed process's stale live status must not match a pane now owned by that pid.
			{ session: listing("stale", { live: live(2) }), open: false },
		],
		[
			pane("b", { state: "blocked", pid: 2, agents: 0 }),
			pane("d1", { state: "done", pid: 3, agents: 1 }),
			pane("d2", { state: "done", pid: 4, agents: 0 }),
			pane("i", { state: "idle", pid: 1, agents: 0 }),
			pane("e", { state: "error", pid: 6, agents: 0 }),
		],
	);
	assert.deepEqual(
		rows.map((row) => [row.session.id, row.state, row.pane?.block]),
		[
			["blocked", "blocked", "block:b"],
			["failed", "error", "block:e"],
			["done", "done", "block:d2"],
			["done-but-busy", "working", "block:d1"],
			["outside", "working", undefined],
			["idle", "idle", "block:i"],
			["closed", "closed", undefined],
			["stale", "closed", undefined],
		],
	);
	assert.equal(where(rows[0]!), "work › tab-b");
	assert.equal(where(rows.find((row) => row.session.id === "outside")!), "outside Rex (pid 5)");
	assert.equal(where(rows.at(-1)!), "closed");
	assert.deepEqual(tally(rows), { blocked: 1, error: 1, done: 1, working: 2, idle: 1, closed: 2 });
});

test("the board's own Rex status says how many sessions wait", () => {
	const row = (state: BoardRow["state"]): BoardRow => ({ session: listing(state), open: state !== "closed", state });
	assert.deepEqual(boardReport([row("blocked"), row("error"), row("working"), row("done")]), {
		state: "blocked",
		msg: "2 need you · 1 done · 1 working",
	});
	assert.deepEqual(boardReport([row("working"), row("idle")]), { state: "working", msg: "1 working" });
	assert.deepEqual(boardReport([row("closed")]), { state: "idle", msg: "Nothing at work" });
});

test("a jump focuses the pane, then shows its session in the app", async () => {
	const target = pane("x", { state: "done", pid: 9, agents: 0 });
	assert.deepEqual(jumpCommands(target), [
		["focus", "-s", "session:a", "block:x"],
		["do", "session.select", "session_id=session:a", "window_id=window:x"],
	]);
	const ok = fakeRex({ "focus -s session:a block:x": "", "do session.select session_id=session:a window_id=window:x": "" });
	assert.equal(await jumpTo(target, ok.run), undefined);
	assert.equal(ok.calls.length, 2);

	const twoApps = fakeRex({
		"focus -s session:a block:x": "",
		"do session.select session_id=session:a window_id=window:x": Object.assign(new Error("exit 1"), { stderr: "several clients\n" }),
	});
	assert.equal(await jumpTo(target, twoApps.run), "Focused in Rex session work; the app did not switch to it: several clients");

	const gone = fakeRex({ "focus -s session:a block:x": new Error("block not found") });
	assert.equal(await jumpTo(target, gone.run), "Rex could not focus the pane: block not found");
	assert.equal(gone.calls.length, 1, "no app switch after a failed focus");
});

test("a closed session reopens in a new tab of the board's Rex session", (t) => {
	t.after(() => {
		delete process.env.REX_SESSION;
		delete process.env.PI_DURABLE_BIN;
	});
	process.env.REX_SESSION = "session:board";
	process.env.PI_DURABLE_BIN = "/bin/pi-durable";
	const session = listing("old", { name: "Fix: the Login redirect!!" });
	assert.equal(tabLabel(session), "fix-the-login-redirect");
	assert.equal(tabLabel(listing("x", { firstMessage: "???" })), "pi-durable");
	assert.deepEqual(reopenArgs(session), [
		"window",
		"new",
		"-s",
		"session:board",
		"fix-the-login-redirect",
		"-c",
		"/work/project",
		"--autostart=false",
		"--",
		"/bin/pi-durable",
		"--session",
		"/sessions/old",
	]);
});

test("--autostart=false goes before the command, never into it", () => {
	assert.deepEqual(noAutostart(["ls", "--json"]), ["ls", "--json", "--autostart=false"]);
	assert.deepEqual(noAutostart(["run", "--", "echo", "hi"]), ["run", "--autostart=false", "--", "echo", "hi"]);
	assert.deepEqual(noAutostart(["run", "--autostart=false", "--", "x"]), ["run", "--autostart=false", "--", "x"]);
});

test("the real runner calls PI_DURABLE_REX with --autostart=false", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-rex-"));
	const log = join(dir, "argv");
	const script = join(dir, "rex");
	writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\necho '{"sessions":[]}'\n`);
	chmodSync(script, 0o755);
	process.env.PI_DURABLE_REX = script;
	t.after(() => delete process.env.PI_DURABLE_REX);
	assert.equal((await runRex(["ls", "--json"])).trim(), '{"sessions":[]}');
	assert.deepEqual(readFileSync(log, "utf-8").trim().split("\n"), ["ls", "--json", "--autostart=false"]);
	assert.deepEqual(await readRexPanes(), []);
});

test("Enter jumps, explains, reopens in Rex, or hands the session back outside Rex", async (t) => {
	t.after(() => delete process.env.REX_SESSION);
	process.env.REX_SESSION = "session:board";
	const inPane: BoardRow = { session: listing("a", { live: live(1) }), open: true, state: "idle", pane: pane("a") };
	const jump = fakeRex({ "focus -s session:a block:a": "", "do session.select session_id=session:a window_id=window:a": "" });
	assert.equal(await actOn(inPane, { inRex: true, run: jump.run }), undefined);

	const outside: BoardRow = { session: listing("1234567890123-b", { live: live(5) }), open: true, state: "idle" };
	assert.match((await actOn(outside, { inRex: true, run: fakeRex({}).run }) as { notice: string }).notice, /pid 5.*@session:1234567890123/u);

	const closed: BoardRow = { session: listing("c"), open: false, state: "closed" };
	assert.deepEqual(await actOn(closed, { inRex: false, run: fakeRex({}).run }), { open: { kind: "open", directory: "/sessions/c" } });

	const calls: string[][] = [];
	const ok: RexRun = async (args) => (calls.push([...args]), "");
	assert.equal(await actOn(closed, { inRex: true, run: ok }), undefined);
	assert.deepEqual(calls[0]?.slice(0, 5), ["window", "new", "-s", "session:board", "task-c"]);
});

test("the list groups sections and hides old closed sessions until asked", () => {
	initTheme();
	const now = Date.parse("2026-03-10T00:00:00Z");
	const rows: BoardRow[] = [
		{ session: listing("w", { live: live(1, true) }), open: true, state: "working", pane: pane("w", { state: "working", pid: 1, msg: "Running bash", agents: 2 }) },
		{ session: listing("b", { live: live(2) }), open: true, state: "blocked", pane: pane("b", { state: "blocked", pid: 2, agents: 0 }) },
		{ session: listing("recent", { modified: new Date(now - 3_600_000) }), open: false, state: "closed" },
		{ session: listing("old", { modified: new Date(now - 10 * 86_400_000) }), open: false, state: "closed" },
	];
	const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/gu, "");
	const shown = boardItems(rows, false, now);
	assert.equal(shown.hidden, 1);
	assert.deepEqual(
		shown.items.map((item) => (item.value.startsWith("section:") ? plain(item.label) : item.value)),
		["Needs you (1)", "/sessions/b", "Working (1)", "/sessions/w", "Closed (1)", "/sessions/recent"],
	);
	const working = shown.items.find((item) => item.value === "/sessions/w")!;
	assert.match(working.description ?? "", /work › tab-w · \/work\/project · 2 agents · Running bash/u);
	const all = boardItems(rows, true, now);
	assert.equal(all.hidden, 0);
	assert.ok(all.items.some((item) => item.value === "/sessions/old"));
});

test("loadBoard reads the sessions on disk and their locks", async (t) => {
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	assert.ok(agentDir, "the tests run on a throwaway agent dir");
	const root = join(agentDir, "experimental", "durable-sessions", "0123456789abcdef01234567");
	const openDir = join(root, "1767225600000-00000000-0000-4000-8000-000000000001");
	const closedDir = join(root, "1767225600000-00000000-0000-4000-8000-000000000002");
	for (const [dir, meta] of [
		[openDir, { cwd: "/work/a", firstMessage: "open one", live: live(process.pid, true) }],
		[closedDir, { cwd: "/work/b", firstMessage: "closed one", live: live(999_999) }],
	] as const) {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
	}
	const release = await lockfile.lock(openDir, { realpath: false });
	t.after(() => release());
	const { run } = fakeRex({
		"ls --json": JSON.stringify({ sessions: [{ session_id: "session:a", label: "work" }] }),
		"view session:a": JSON.stringify({ windows: [{ window_id: "window:1", layers: [{ blocks: [{ block_id: "block:1" }] }] }] }),
		"status block:1": statusJson([{ state: "blocked", effective_app: "pi-durable", owner: { pid: process.pid } }]),
	});
	const rows = (await loadBoard(run)).filter((row) => row.session.path.startsWith(root));
	assert.deepEqual(
		rows.map((row) => [row.session.firstMessage, row.open, row.state, row.pane?.block]),
		[
			["open one", true, "blocked", "block:1"],
			["closed one", false, "closed", undefined],
		],
	);
});

test("pi-durable rex parses, with its help", () => {
	assert.deepEqual(parseMainArgs(["rex"]), { kind: "rex" });
	assert.deepEqual(parseMainArgs(["rex", "--help"]), { kind: "rex", help: true });
	assert.deepEqual(parseMainArgs(["rex", "extra"]), { kind: "error", message: "Unknown argument: extra" });
});
