// Schedules: the cron parser and next-fire computation (DST in America/New_York, also from inside the fall-back hour's
// second pass), times, durations and /schedule's arguments; then a Harness with the goals and schedules extensions, a
// faux model and a fake clock (each test moves it and calls resume(), as a host wakeup does): a one-shot `in` firing
// once, `every` up to maxRuns, a fire while busy waiting for the run to end, a skip while the previous fire waits, a
// waiting fire after Esc sent by the next one, a cron made in the repeated hour, cancel, a reopen past due firing
// exactly once (and one past its expiry not at all), the tool absent for subagents; and /schedule through openDurable,
// with a reopen's past-due fire waiting for the SessionStart hooks.
// No network: package.nix runs this in the install check with PI_CODING_AGENT_DIR on a temp dir.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, type FauxResponseStep, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import {
	type Conversation,
	createRegistry,
	defineExtension,
	defineTool,
	type EntryRecord,
	Harness,
	LiveDoc,
	type TaskId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";

// Before anything reads them: local time is New York (DST tests), and sessions stay in a dir of this file's own.
process.env.TZ = "America/New_York";
const AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-durable-schedule-agent-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;

const { createGoals, enqueue } = await import("./goals.ts");
const {
	formatInterval,
	MIN_INTERVAL_MS,
	nextAfter,
	nextCron,
	parseCron,
	parseDuration,
	parseScheduleCommand,
	parseTime,
	RECURRING_EXPIRY_MS,
	resolveSchedule,
} = await import("./schedule-spec.ts");
const { createSchedules, describeSchedules, MAX_ACTIVE, scheduleCompletions } = await import("./schedules.ts");
const { HOOK_KIND, Queue, SCHEDULE_KIND, Schedules } = await import("./state.ts");
const { Agents } = await import("./agents.ts");
const { allowsCommand, parseCapabilities, Profiles } = await import("./profiles.ts");
const { createOrchestration } = await import("./subagent.ts");
const { Sandboxes } = await import("./sandbox.ts");
const { openDurable } = await import("./runtime.ts");
type Host = import("./host.ts").Host;
type ScheduleNoteData = import("./state.ts").ScheduleNoteData;

const context = BACKGROUND_CONTEXT;
const WHOLE = { min: 1_000_000, max: 1_000_000 };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Local wall-clock time in New York. */
const local = (year: number, month: number, day: number, hour = 0, minute = 0) => new Date(year, month - 1, day, hour, minute).getTime();

// ─── Pure: durations, times, cron ────────────────────────────────────────────

test("durations and times: units, compounds, clock times (the next one), ISO, relative, refusals", () => {
	assert.equal(parseDuration("30m"), 30 * MINUTE);
	assert.equal(parseDuration("1h30m"), 90 * MINUTE);
	assert.equal(parseDuration("90 seconds"), 90_000);
	assert.equal(parseDuration("2d"), 48 * HOUR);
	assert.throws(() => parseDuration("30"), /Not a duration/u);
	assert.throws(() => parseDuration("5x"), /unknown unit "x"/u);
	assert.equal(formatInterval(90 * MINUTE), "1h30m");
	assert.equal(formatInterval(24 * HOUR), "1d");

	const morning = local(2026, 5, 4, 10, 0);
	assert.equal(parseTime("in 20m", morning), morning + 20 * MINUTE);
	assert.equal(parseTime("2h", morning), morning + 2 * HOUR);
	assert.equal(parseTime("18:00", morning), local(2026, 5, 4, 18, 0), "later today");
	assert.equal(parseTime("18:00", local(2026, 5, 4, 19, 0)), local(2026, 5, 5, 18, 0), "past today: tomorrow");
	assert.equal(parseTime("7pm", morning), local(2026, 5, 4, 19, 0));
	assert.equal(parseTime("12am", morning), local(2026, 5, 5, 0, 0));
	assert.equal(parseTime("2026-05-04T18:30", morning), local(2026, 5, 4, 18, 30), "ISO without a zone is local");
	assert.equal(parseTime("2026-05-06", morning), local(2026, 5, 6), "a date alone is local midnight");
	assert.equal(parseTime("2026-05-04T18:30:00Z", morning), Date.UTC(2026, 4, 4, 18, 30));
	assert.throws(() => parseTime("2026-05-01T09:00", morning), /in the past/u);
	assert.throws(() => parseTime("25:00", morning), /Not a clock time/u);
	assert.throws(() => parseTime("whenever", morning), /Not a time/u);
	// A clock time on a spring-forward day keeps to the wall clock (09:00 EDT, not 09:00 EST).
	assert.equal(new Date(parseTime("09:00", local(2026, 3, 7, 12, 0))).getHours(), 9);
});

test("cron: fields, names, lists, ranges, steps, macros, and refusals", () => {
	const cron = parseCron("*/15 9-17 * jan,jun mon-fri");
	assert.deepEqual(
		cron.minute.flatMap((on, minute) => (on ? [minute] : [])),
		[0, 15, 30, 45],
	);
	assert.deepEqual(
		cron.hour.flatMap((on, hour) => (on ? [hour] : [])),
		[9, 10, 11, 12, 13, 14, 15, 16, 17],
	);
	assert.ok(cron.month[1] && cron.month[6] && !cron.month[2]);
	assert.deepEqual(
		cron.weekday.slice(0, 7).flatMap((on, day) => (on ? [day] : [])),
		[1, 2, 3, 4, 5],
	);
	assert.ok(parseCron("0 0 * * 7").weekday[0], "7 is Sunday too");
	assert.deepEqual(
		parseCron("5/20 * * * *").minute.flatMap((on, minute) => (on ? [minute] : [])),
		[5, 25, 45],
		"a/n runs to the end of the range",
	);
	assert.deepEqual(parseCron("@daily"), parseCron("0 0 * * *"));
	assert.throws(() => parseCron("0 9 * *"), /expected 5 fields/u);
	assert.throws(() => parseCron("60 * * * *"), /minute "60" is not in 0-59/u);
	assert.throws(() => parseCron("0 0 * * fri-mon"), /runs backwards/u);
	assert.throws(() => parseCron("*/0 * * * *"), /step must be 1 or more/u);
	assert.throws(() => parseCron("0 0 * foo *"), /month "foo"/u);
});

test("cron next fire: weekdays, steps, day-of-month or day-of-week, never, and DST in local time", () => {
	// Friday 2026-05-08 10:00 → Monday 09:00.
	assert.equal(nextCron(parseCron("0 9 * * 1-5"), local(2026, 5, 8, 10, 0)), local(2026, 5, 11, 9, 0));
	assert.equal(nextCron(parseCron("*/15 * * * *"), local(2026, 5, 8, 10, 7)), local(2026, 5, 8, 10, 15));
	assert.equal(nextCron(parseCron("*/15 * * * *"), local(2026, 5, 8, 10, 15)), local(2026, 5, 8, 10, 30), "strictly after");
	assert.equal(nextCron(parseCron("@yearly"), local(2026, 5, 8)), local(2027, 1, 1));
	// Both day fields restricted: either matches (the 13th, or any Friday).
	assert.equal(nextCron(parseCron("0 0 13 * fri"), local(2026, 5, 9)), local(2026, 5, 13));
	assert.equal(nextCron(parseCron("0 0 13 * fri"), local(2026, 5, 13, 1)), local(2026, 5, 15));
	// A star day-of-month: the weekday alone decides.
	assert.equal(nextCron(parseCron("0 0 * * fri"), local(2026, 5, 9)), local(2026, 5, 15));
	assert.equal(nextCron(parseCron("0 0 30 2 *"), local(2026, 5, 9)), undefined, "February 30th never comes");
	assert.throws(() => resolveSchedule({ cron: "0 0 30 2 *" }, local(2026, 5, 9)), /never fires/u);

	// Spring forward (2026-03-08, 02:00 → 03:00): 02:30 does not exist that day and is skipped.
	const gap = nextCron(parseCron("30 2 * * *"), local(2026, 3, 7, 12, 0))!;
	assert.deepEqual([new Date(gap).getDate(), new Date(gap).getHours(), new Date(gap).getMinutes()], [9, 2, 30]);
	// A daily 09:00 stays at 09:00 on the wall clock across the change: 23 hours apart that day.
	const before = nextCron(parseCron("0 9 * * *"), local(2026, 3, 6, 10, 0))!;
	assert.equal(new Date(before).getHours(), 9);
	assert.equal(nextCron(parseCron("0 9 * * *"), before)! - before, 23 * HOUR);
	// Fall back (2026-11-01, 02:00 → 01:00): 01:30 happens twice and fires once.
	const first = nextCron(parseCron("30 1 * * *"), local(2026, 10, 31, 12, 0))!;
	assert.equal(new Date(first).getDate(), 1);
	const second = nextCron(parseCron("30 1 * * *"), first)!;
	assert.deepEqual([new Date(second).getDate(), new Date(second).getHours()], [2, 1]);
	assert.equal(second - first, 25 * HOUR, "the repeated 01:30 is not a second fire");
	// `every` is absolute time: a day is 24 hours, also across DST.
	assert.equal(nextAfter({ kind: "every", ms: 24 * HOUR, anchor: before }, before + 1)! - before, 24 * HOUR);
});

test("the fall-back hour's second pass: the next fire and clock time are always ahead; fixed times fire once, wildcards through it", () => {
	// 2026-11-01 in New York: 01:00-01:59 EDT (05:00-05:59Z), then 01:00-01:59 EST again (06:00-06:59Z).
	const est = (hour: number, minute: number, second = 0) => Date.UTC(2026, 10, 1, hour + 5, minute, second);
	const edt = (hour: number, minute: number) => Date.UTC(2026, 10, 1, hour + 4, minute);
	// A local start in the second pass read as the first, an hour back, made a schedule sleep into the past and refire.
	assert.equal(nextCron(parseCron("*/15 * * * *"), est(1, 20)), est(1, 30));
	assert.equal(nextCron(parseCron("* * * * *"), est(1, 20, 30)), est(1, 21));
	assert.equal(nextCron(parseCron("30 1 * * *"), est(1, 5)), Date.UTC(2026, 10, 2, 6, 30), "01:30 had its fire in the first pass");
	assert.equal(nextCron(parseCron("*/15 * * * *"), edt(1, 59)), est(1, 0), "a wildcard goes on through the repeated hour");
	assert.equal(nextCron(parseCron("0 * * * *"), edt(1, 0)), est(1, 0));
	assert.equal(nextCron(parseCron("0 1 * * *"), edt(1, 0)), Date.UTC(2026, 10, 2, 6, 0));
	// Fire after fire through the day, as a schedule does: always ahead, and counted per expression.
	const count = (expression: string): number => {
		const cron = parseCron(expression);
		let fires = 0;
		for (let at = local(2026, 10, 31, 23, 59); ; fires++) {
			const next = nextCron(cron, at)!;
			assert.ok(next > at, `${expression}: ${new Date(next).toISOString()} after ${new Date(at).toISOString()}`);
			if (next >= local(2026, 11, 2)) return fires;
			at = next;
		}
	};
	assert.equal(count("30 1 * * *"), 1, "a fixed time fires once");
	assert.equal(count("0 1 * * *"), 1);
	assert.equal(count("*/15 * * * *"), 100, "a 25-hour day of quarter hours");
	assert.equal(count("0 * * * *"), 25);
	assert.equal(count("*/15 1 * * *"), 8, "a wildcard minute in the repeated hour: both passes");
	// A clock time entered in the second pass: its own second pass when still ahead, else tomorrow's.
	assert.equal(parseTime("01:30", est(1, 5)), est(1, 30));
	assert.equal(parseTime("01:30", edt(0, 50)), edt(1, 30), "before the fold: the first pass");
	assert.equal(parseTime("01:30", edt(1, 40)), est(1, 30), "between the passes: the second");
	assert.equal(parseTime("01:30", est(1, 40)), Date.UTC(2026, 10, 2, 6, 30));
	assert.equal(parseTime("09:00", est(1, 40)), local(2026, 11, 1, 9, 0));
});

test("resolveSchedule: one spec, bounds, the 7-day expiry, every's slots from its anchor", () => {
	const now = local(2026, 5, 4, 10, 0);
	assert.throws(() => resolveSchedule({}, now), /needs one of at/u);
	assert.throws(() => resolveSchedule({ at: "in 1h", every: "30m" }, now), /not at and every/u);
	assert.throws(() => resolveSchedule({ every: "30s" }, now), /shortest interval is 1m/u);
	assert.throws(() => resolveSchedule({ every: "1h", maxRuns: 0 }, now), /maxRuns/u);
	assert.throws(() => resolveSchedule({ every: "1h", until: "in 30m" }, now), /before the first fire/u);
	assert.throws(() => resolveSchedule({ at: "in 1h", until: "in 2h" }, now), /until bounds recurring/u);
	const every = resolveSchedule({ every: "30m" }, now);
	assert.equal(every.first, now + 30 * MINUTE);
	assert.equal(every.expiresAt, now + RECURRING_EXPIRY_MS, "recurring ones expire after 7 days");
	assert.equal(every.text, "every 30m");
	const until = resolveSchedule({ cron: "0  9 * * 1-5", until: "in 30d", maxRuns: 5 }, now);
	assert.equal(until.text, "cron 0 9 * * 1-5");
	assert.equal(until.expiresAt, now + 30 * 24 * HOUR, "until says otherwise");
	assert.equal(until.maxRuns, 5);
	const once = resolveSchedule({ at: "18:00" }, now);
	assert.equal(once.expiresAt, undefined);
	assert.equal(once.text, "at 18:00");
	// Slots count from the anchor: a wake late by 5 minutes keeps the grid.
	assert.equal(nextAfter({ kind: "every", ms: 30 * MINUTE, anchor: 0 }, 65 * MINUTE), 90 * MINUTE);
	assert.equal(nextAfter({ kind: "every", ms: 30 * MINUTE, anchor: 0 }, 30 * MINUTE), 60 * MINUTE);
	assert.equal(nextAfter({ kind: "at", at: 5 }, 0), undefined);
	assert.equal(MIN_INTERVAL_MS, MINUTE);
});

test("/schedule parses its subcommands, specs, options and the prompt as typed", () => {
	assert.deepEqual(parseScheduleCommand(""), { kind: "list" });
	assert.deepEqual(parseScheduleCommand("list"), { kind: "list" });
	assert.deepEqual(parseScheduleCommand("clear"), { kind: "clear" });
	assert.deepEqual(parseScheduleCommand("cancel s2"), { kind: "cancel", target: "s2" });
	assert.deepEqual(parseScheduleCommand('cancel "nightly ci"'), { kind: "cancel", target: "nightly ci" });
	assert.deepEqual(parseScheduleCommand("every 30m check  CI, then report"), {
		kind: "create",
		prompt: "check  CI, then report",
		request: { every: "30m" },
	});
	assert.deepEqual(parseScheduleCommand("at 18:00 /skill:report today"), { kind: "create", prompt: "/skill:report today", request: { at: "18:00" } });
	assert.deepEqual(parseScheduleCommand('at "2026-06-01 18:00" ship'), { kind: "create", prompt: "ship", request: { at: "2026-06-01 18:00" } });
	assert.deepEqual(parseScheduleCommand("in 10m ping"), { kind: "create", prompt: "ping", request: { at: "in 10m" } });
	assert.deepEqual(parseScheduleCommand('cron "0 9 * * 1-5" standup notes'), { kind: "create", prompt: "standup notes", request: { cron: "0 9 * * 1-5" } });
	assert.deepEqual(parseScheduleCommand("cron 0 9 * * 1-5 standup notes"), { kind: "create", prompt: "standup notes", request: { cron: "0 9 * * 1-5" } });
	assert.deepEqual(parseScheduleCommand("cron @daily tidy up"), { kind: "create", prompt: "tidy up", request: { cron: "@daily" } });
	assert.deepEqual(parseScheduleCommand('every 1h --name ci --max 3 --until "2026-06-01" check ci'), {
		kind: "create",
		prompt: "check ci",
		name: "ci",
		request: { every: "1h", maxRuns: 3, until: "2026-06-01" },
	});
	assert.throws(() => parseScheduleCommand("every 30m"), /the prompt is missing/u);
	assert.throws(() => parseScheduleCommand("every"), /Usage: \/schedule/u);
	assert.throws(() => parseScheduleCommand("tomorrow do it"), /Usage: \/schedule/u);
	assert.throws(() => parseScheduleCommand("cancel"), /cancel <id\|name>/u);
	assert.throws(() => parseScheduleCommand("every 1h --max x go"), /whole number/u);
	assert.throws(() => parseScheduleCommand("every 1h --colour red go"), /Unknown option --colour/u);
	assert.throws(() => parseScheduleCommand("cron 0 9 * go"), /cron takes 5 fields/u);
	assert.ok(allowsCommand({ name: "p", layers: [parseCapabilities({ commands: ["btw"] })] }, "schedule"), "a session command");

	assert.deepEqual(
		scheduleCompletions("c", [])?.map((item) => item.label),
		["cron", "cancel", "clear"],
	);
	const records = [
		{ id: "s1", name: "ci", text: "every 30m", status: "active" },
		{ id: "s2", name: "old", text: "at 18:00", status: "done" },
	] as unknown as Parameters<typeof scheduleCompletions>[1];
	assert.deepEqual(
		scheduleCompletions("cancel ", records)?.map((item) => item.value),
		["cancel s1"],
		"only active ones",
	);
	assert.equal(scheduleCompletions("every 30m x", records), null);
});

// ─── Through a Harness ────────────────────────────────────────────────────────

type Step = FauxResponseStep;
const call = (name: string, args: Parameters<typeof fauxToolCall>[1] = {}) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

/** `hold` waits until the test releases it: a run that stays busy while a schedule fires. */
const hold = { holding: false, release: () => {} };
const Hold = defineExtension({
	name: "test-hold",
	tools: [
		defineTool({
			name: "hold",
			description: "Waits until released",
			parameters: obj({}),
			replay: "safe",
			execute: async (_args, _api, context) => {
				hold.holding = true;
				// Esc stops it too.
				await new Promise<void>((resolve) => {
					hold.release = resolve;
					context.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
				});
				hold.holding = false;
				return { output: [{ type: "text" as const, text: "held" }] };
			},
		}),
	],
});

const textOf = (message: Message | undefined): string =>
	message?.role === "user"
		? typeof message.content === "string"
			? message.content
			: message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
		: message?.role === "toolResult"
			? "<tool result>"
			: "";

/** A Harness with goals (the queue) and schedules on a fake clock; `work` holds the run until released. */
async function session(clock: { now: number }, directory = mkdtempSync(join(tmpdir(), "pi-durable-schedule-"))) {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const prompts: string[] = [];
	const route: Step = (input) => {
		const text = textOf(input.messages.at(-1));
		prompts.push(text);
		return text === "work" ? call("hold") : text === "<tool result>" ? fauxAssistantMessage("worked") : fauxAssistantMessage(`done: ${text}`);
	};
	faux.setResponses(Array.from({ length: 80 }, () => route));
	const registry = createRegistry();
	registry.install(Hold);
	registry.install(createGoals());
	let harness: Harness | undefined;
	// Expansion is the host's (skills, templates, references; the profile's checks); here it marks what was sent.
	const expand = async (_id: unknown, text: string) => {
		if (text.includes("[deny]")) throw new Error("/deny is not in profile focus");
		return `[expanded] ${text}`;
	};
	const service = createSchedules({ expand, harness: () => harness });
	registry.install(service.extension);
	harness = await Harness.open(await openNodeSqliteStorage(join(directory, "session.sqlite")), { models, registry, now: () => clock.now }, context);
	const root = await harness.root(context, { agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	const opened = harness;
	return {
		harness: opened,
		root,
		service,
		prompts,
		directory,
		/** Move the clock and wake due sleeps, as a host wakeup does. */
		advance: (ms: number) => {
			clock.now += ms;
			opened.resume();
		},
		schedule: (prompt: string, request: Parameters<typeof service.create>[3]["request"], name?: string) =>
			service.create(root, opened, root.id, { prompt, request, ...(name === undefined ? {} : { name }), by: "user" }, clock.now, context),
		records: async () => (await opened.snapshot(Schedules, root.id, context))?.schedules ?? {},
	};
}

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`timed out waiting for ${what}`);
}

/** Idle for good: no run, and none starting from a queued input. */
async function settled(harness: Harness, root: Conversation): Promise<void> {
	for (let round = 0; round < 3; round++) {
		await until(async () => (await harness.snapshot(LiveDoc, root.id, context))?.run === undefined, "the run to end");
		await harness.waitForIdle(context);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

async function entries(root: Conversation): Promise<EntryRecord[]> {
	const watch = await root.watch(context, WHOLE);
	await watch.stop();
	return [...watch.value.entries];
}

const fires = async (root: Conversation) => (await entries(root)).filter((entry) => entry.kind === SCHEDULE_KIND);
const taskStatus = async (harness: Harness, id: TaskId) => (await harness.getTask(id, context))?.state.status;
const START = local(2026, 5, 4, 10, 0);

test("a one-shot `in` schedule fires once, expanded at fire time, shown as its card", async () => {
	const clock = { now: START };
	const s = await session(clock);
	try {
		const { record, created } = await s.schedule("check the build", { at: "in 20m" });
		assert.ok(created);
		assert.equal(record.id, "s1");
		assert.equal(record.name, "check-the-build");
		assert.equal(record.next, START + 20 * MINUTE);
		s.advance(19 * MINUTE);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal((await fires(s.root)).length, 0, "not before its time");
		s.advance(2 * MINUTE);
		await until(async () => (await fires(s.root)).length === 1, "the fire");
		await settled(s.harness, s.root);
		const [fire] = await fires(s.root);
		assert.deepEqual(fire!.data, { title: "schedule check-the-build · run 1", text: "check the build", schedule: "s1" } satisfies ScheduleNoteData);
		assert.equal(textOf(fire!.model?.[0]), "[expanded] check the build", "the model gets the prompt expanded");
		assert.ok(s.prompts.includes("[expanded] check the build"));
		const done = (await s.records()).s1!;
		assert.equal(done.status, "done");
		assert.equal(done.runs, 1);
		assert.equal(done.next, undefined);
		assert.equal(await taskStatus(s.harness, record.taskId), "terminal");
		s.advance(2 * HOUR);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal((await fires(s.root)).length, 1, "once");
		assert.match(describeSchedules({ schedules: await s.records(), next: 2 }, clock.now), /Ended:\ns1 check-the-build · at 10:20 · done \(fired\)/u);
	} finally {
		await s.harness.close(context);
	}
});

test("every fires on its slots until maxRuns, each run its own prompt", async () => {
	const clock = { now: START };
	const s = await session(clock);
	try {
		const { record } = await s.schedule("poll the queue", { every: "30m", maxRuns: 3 }, "poll");
		// A background task: Esc (the conversation's abort) and idle waits leave it asleep.
		await until(async () => (await taskStatus(s.harness, record.taskId)) === "sleeping", "the first sleep");
		await s.root.abort(context);
		await s.root.waitForIdle(context);
		assert.equal(await taskStatus(s.harness, record.taskId), "sleeping");
		for (let run = 1; run <= 3; run++) {
			s.advance(30 * MINUTE);
			await until(async () => (await fires(s.root)).length === run, `fire ${run}`);
			await settled(s.harness, s.root);
		}
		const all = await fires(s.root);
		assert.deepEqual(
			all.map((entry) => (entry.data as ScheduleNoteData).title),
			["schedule poll · run 1", "schedule poll · run 2", "schedule poll · run 3"],
		);
		const done = (await s.records()).s1!;
		assert.equal(done.status, "done");
		assert.equal(done.ended, "ran 3 times (maxRuns)");
		assert.equal(await taskStatus(s.harness, record.taskId), "terminal");
		s.advance(HOUR);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal((await fires(s.root)).length, 3, "no fourth run");
	} finally {
		await s.harness.close(context);
	}
});

test("a fire while busy waits in the queue until the run ends; the next one is skipped while it waits", async () => {
	const clock = { now: START };
	const s = await session(clock);
	try {
		const { record } = await s.schedule("check ci", { every: "1m" }, "ci");
		const work = await s.root.submit({ type: "input", content: "work" }, context);
		await until(() => hold.holding, "the run to hold");
		s.advance(MINUTE + 1000);
		await until(async () => (await s.records()).s1!.runs === 1, "the first fire");
		const queued = (await s.harness.snapshot(Queue, s.root.id, context))?.items ?? [];
		assert.equal(queued.length, 1, "it waits for the run");
		assert.equal(queued[0]!.schedule, "s1");
		assert.equal((await fires(s.root)).length, 0);
		// The next slot finds it still waiting: skipped, not piled up.
		s.advance(MINUTE);
		await until(async () => (await s.records()).s1!.skipped === 1, "the skip");
		assert.equal((await s.harness.snapshot(Queue, s.root.id, context))?.items.length, 1);
		hold.release();
		await work.wait(context);
		await until(async () => (await fires(s.root)).length === 1, "the queued fire to run");
		await settled(s.harness, s.root);
		const all = await entries(s.root);
		const answer = all.findIndex((entry) => entry.kind === "pi.assistant" && JSON.stringify(entry.model).includes("worked"));
		const fire = all.findIndex((entry) => entry.kind === SCHEDULE_KIND);
		assert.ok(answer >= 0 && fire > answer, "after the run that was going");
		assert.equal((all[fire]!.data as ScheduleNoteData).title, "schedule ci · run 1", "the queued fire keeps its card");
		assert.equal((await s.harness.snapshot(Queue, s.root.id, context))?.items.length, 0);
		// Idle now: the next fire goes in at once.
		s.advance(MINUTE);
		await until(async () => (await fires(s.root)).length === 2, "the next fire, sent at once");
		await settled(s.harness, s.root);
		const after = (await s.records()).s1!;
		assert.deepEqual([after.fires, after.runs, after.skipped], [3, 2, 1]);
		assert.match(describeSchedules({ schedules: await s.records(), next: 2 }, clock.now), /s1 ci · every 1m · next \d\d:\d\d · 2 runs, 1 skipped/u);
		await s.service.cancel(s.root, s.root.id, "ci", clock.now, context);
		await until(async () => (await taskStatus(s.harness, record.taskId)) === "terminal", "the task to end");
	} finally {
		await s.harness.close(context);
	}
});

test("a fire waiting behind a run Esc stopped goes at the next fire; one waiting with the user's own queued prompt stays paused", async () => {
	const clock = { now: START };
	const s = await session(clock);
	const queue = async () => (await s.harness.snapshot(Queue, s.root.id, context))?.items ?? [];
	const stop = async () => {
		await s.root.abort(context);
		await until(async () => (await s.harness.snapshot(LiveDoc, s.root.id, context))?.runFailure?.reason === "aborted", "the stopped run");
	};
	try {
		const { record } = await s.schedule("check ci", { every: "1m" }, "ci");
		await s.root.submit({ type: "input", content: "work" }, context);
		await until(() => hold.holding, "the run to hold");
		s.advance(MINUTE + 1000);
		await until(async () => (await queue()).length === 1, "the fire to wait for the run");
		// Esc: a stopped run has no end that sends the queue, and the idle drain leaves it to the user's next prompt.
		await stop();
		assert.equal((await queue()).length, 1);
		s.advance(MINUTE);
		await until(async () => (await fires(s.root)).length === 1, "the next fire to send the waiting one");
		await settled(s.harness, s.root);
		const [fire] = await fires(s.root);
		assert.equal((fire!.data as ScheduleNoteData).title, "schedule ci · run 1", "the waiting fire, in this one's place");
		assert.equal(textOf(fire!.model?.[0]), "[expanded] check ci");
		assert.deepEqual(await queue(), []);
		const sent = (await s.records()).s1!;
		assert.deepEqual([sent.fires, sent.runs, sent.skipped], [2, 1, 1]);

		// With the user's own prompt queued as well, Esc pauses both until the user goes on.
		await s.root.submit({ type: "input", content: "work" }, context);
		await until(() => hold.holding, "the second run to hold");
		s.advance(MINUTE);
		await until(async () => (await queue()).length === 1, "the next fire to wait");
		assert.equal(await enqueue(s.root, s.harness, "my own", "my own", clock.now, context), false);
		await stop();
		s.advance(MINUTE);
		await until(async () => (await s.records()).s1!.skipped === 2, "the fire after");
		assert.deepEqual(
			(await queue()).map((item) => item.schedule ?? item.text),
			["s1", "my own"],
		);
		assert.equal((await fires(s.root)).length, 1, "nothing sent past the user's paused prompt");
		await s.service.cancel(s.root, s.root.id, "ci", clock.now, context);
		await until(async () => (await taskStatus(s.harness, record.taskId)) === "terminal", "the task to end");
	} finally {
		await s.harness.close(context);
	}
});

test("a cron made in the fall-back hour's second pass fires at its next slot ahead, once, then sleeps to the one after", async () => {
	// 01:20 EST on 2026-11-01, the second 01:20 that night.
	const clock = { now: Date.UTC(2026, 10, 1, 6, 20) };
	const s = await session(clock);
	try {
		const { record } = await s.schedule("quarter check", { cron: "*/15 * * * *" }, "quarter");
		assert.equal(record.next, Date.UTC(2026, 10, 1, 6, 30), "01:30 EST, not 01:30 EDT an hour back");
		await until(async () => (await taskStatus(s.harness, record.taskId)) === "sleeping", "the first sleep");
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal((await s.records()).s1!.fires, 0, "nothing before its time");
		s.advance(10 * MINUTE + 1000);
		await until(async () => (await fires(s.root)).length === 1, "the fire");
		await settled(s.harness, s.root);
		await new Promise((resolve) => setTimeout(resolve, 200));
		const after = (await s.records()).s1!;
		assert.deepEqual([after.fires, after.runs, after.next], [1, 1, Date.UTC(2026, 10, 1, 6, 45)]);
		assert.equal((await fires(s.root)).length, 1, "once, not again and again");
		assert.equal(await taskStatus(s.harness, record.taskId), "sleeping");
		await s.service.clear(s.root, s.root.id, clock.now, context);
	} finally {
		await s.harness.close(context);
	}
});

test("cancel ends the schedule and its task, and drops its fire waiting in the queue", async () => {
	const clock = { now: START };
	const s = await session(clock);
	try {
		const { record } = await s.schedule("summarize", { every: "30m" }, "digest");
		const second = await s.schedule("other", { cron: "0 * * * *" });
		assert.equal(second.record.id, "s2");
		const work = await s.root.submit({ type: "input", content: "work" }, context);
		await until(() => hold.holding, "the run to hold");
		s.advance(30 * MINUTE + 1000);
		await until(async () => ((await s.harness.snapshot(Queue, s.root.id, context))?.items.length ?? 0) === 1, "a queued fire");
		assert.match(await s.service.cancel(s.root, s.root.id, "digest", clock.now, context), /^Cancelled schedule s1 \(digest: every 30m\); its fire waiting in the queue was dropped/u);
		assert.equal((await s.harness.snapshot(Queue, s.root.id, context))?.items.length, 0);
		await until(async () => (await taskStatus(s.harness, record.taskId)) === "terminal", "the task to end");
		assert.equal(((await s.harness.getTask(record.taskId, context))?.state as { outcome?: { status: string } }).outcome?.status, "aborted");
		assert.match(await s.service.cancel(s.root, s.root.id, "s1", clock.now, context), /already been cancelled/u);
		assert.match(await s.service.cancel(s.root, s.root.id, "nope", clock.now, context), /No schedule "nope"/u);
		hold.release();
		await work.wait(context);
		await settled(s.harness, s.root);
		s.advance(2 * HOUR);
		await until(async () => (await s.records()).s2!.runs >= 1, "the other schedule to keep firing");
		await settled(s.harness, s.root);
		assert.ok((await fires(s.root)).every((entry) => (entry.data as ScheduleNoteData).schedule === "s2"), "nothing from the cancelled one");
		// Stopping its task directly (/stop, conversations stop) ends it the same way.
		await s.harness.abortTask(second.record.taskId, context);
		await until(async () => (await s.records()).s2!.status === "cancelled", "the abort handler");
		assert.equal(await s.service.clear(s.root, s.root.id, clock.now, context), "No active schedules");
	} finally {
		await s.harness.close(context);
	}
});

test("a reopen past due fires once and computes the next slot from now; one past its expiry ends without firing", async () => {
	const clock = { now: START };
	const first = await session(clock);
	const directory = first.directory;
	const { record } = await first.schedule("hourly check", { every: "1h" }, "hourly");
	await first.schedule("short", { every: "1h", until: "in 2h" }, "short");
	clock.now += 10 * MINUTE;
	await first.harness.close(context);

	// Closed for five hours: five slots of `hourly` passed, two of `short` and its expiry.
	clock.now = START + 5 * HOUR + 10 * MINUTE;
	const s = await session(clock, directory);
	try {
		await until(async () => (await s.records()).s1?.runs === 1, "the fire on reopen");
		await settled(s.harness, s.root);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal((await fires(s.root)).length, 1, "once, not once per missed slot");
		const hourly = (await s.records()).s1!;
		assert.equal(hourly.next, START + 6 * HOUR, "the next slot after now, on its grid");
		assert.equal(hourly.taskId, record.taskId);
		const short = (await s.records()).s2!;
		assert.equal(short.status, "expired");
		assert.equal(short.runs, 0, "past its expiry: it does not fire");
		assert.match(short.ended ?? "", /while the session was closed/u);
	} finally {
		await s.harness.close(context);
	}
});

test("a fire that cannot be expanded counts as failed: a recurring schedule goes on, a one-time one ends failed", async () => {
	const clock = { now: START };
	const s = await session(clock);
	try {
		await s.schedule("[deny] tidy", { every: "1h" }, "tidy");
		await s.schedule("[deny] once", { at: "in 30m" }, "once");
		s.advance(HOUR + 1000);
		await until(async () => (await s.records()).s1!.failed === 1 && (await s.records()).s2!.status === "failed", "both fires");
		const tidy = (await s.records()).s1!;
		assert.equal(tidy.status, "active");
		assert.equal(tidy.runs, 0);
		assert.equal(tidy.lastError, "/deny is not in profile focus");
		assert.equal(tidy.next, START + 2 * HOUR);
		assert.match((await s.records()).s2!.ended ?? "", /^not sent: \/deny is not in profile focus/u);
		assert.equal((await fires(s.root)).length, 0, "nothing sent");
		assert.match(describeSchedules({ schedules: await s.records(), next: 3 }, clock.now), /0 runs, 1 failed · ends .* · last error: \/deny/u);
		await s.service.clear(s.root, s.root.id, clock.now, context);
	} finally {
		await s.harness.close(context);
	}
});

test("a rerun of the call that made a schedule finds it; the session takes at most MAX_ACTIVE", async () => {
	const clock = { now: START };
	const s = await session(clock);
	try {
		const make = (call: number) =>
			s.service.create(s.root, s.harness, s.root.id, { prompt: "p", request: { every: "1h" }, by: "model", call: call as TaskId }, clock.now, context);
		const made = await make(1000);
		const again = await make(1000);
		assert.equal(again.created, false);
		assert.equal(again.record.id, made.record.id);
		for (let index = 1; index < MAX_ACTIVE; index++) await make(1000 + index);
		await assert.rejects(make(5000), /20 active schedules, the most it takes/u);
		assert.equal((await make(1001)).created, false, "a rerun is not refused by the cap");
		assert.equal(await s.service.clear(s.root, s.root.id, clock.now, context), `Cancelled ${MAX_ACTIVE} schedules`);
		assert.equal(new Set(Object.values(await s.records()).map((record) => record.name)).size, MAX_ACTIVE, "names kept apart");
	} finally {
		await s.harness.close(context);
	}
});

/** The tools a request offers: its system messages add and remove them. */
function offered(messages: readonly Message[]): string[] {
	const names = new Set<string>();
	for (const message of messages as unknown as { role: string; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] }[]) {
		if (message.role !== "system") continue;
		for (const tool of message.toolsAdded ?? []) names.add(tool.name);
		for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
	}
	return [...names].sort();
}

test("the schedule tool: main makes one, a subagent is not offered it and is refused", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-schedule-sub-"));
	const sources = { agentDir: directory, cwd: directory, trusted: false };
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	const host: Host = {
		sessionId: "1795802865031-schedule",
		sessionDir: directory,
		cwd: directory,
		agents: new Agents(sources, undefined as never),
		profiles: new Profiles(sources),
		registry,
		sandboxes: new Sandboxes(),
		harness: undefined,
	};
	const { orchestration, tasks } = createOrchestration(host);
	registry.install(tasks);
	registry.install(orchestration);
	registry.install(createGoals());
	const service = createSchedules({ harness: () => host.harness });
	registry.install(service.extension);
	const requests: { main: Message[][]; child: Message[][] } = { main: [], child: [] };
	const script = {
		main: [
			call("schedule", { action: "create", prompt: "look at the dashboards", every: "2h", maxRuns: 2, name: "dash" }),
			call("schedule", { action: "list" }),
			call("subagent", { agent: "general", task: "look around" }),
			fauxAssistantMessage("done"),
		] as Step[],
		child: [fauxAssistantMessage("looked")] as Step[],
	};
	const route: Step = (input, options, state, model) => {
		const who = JSON.stringify(input.messages).includes("You are the subagent") ? "child" : "main";
		requests[who].push(input.messages);
		const step = script[who].shift() ?? fauxAssistantMessage("(nothing more)");
		return typeof step === "function" ? step(input, options, state, model) : step;
	};
	faux.setResponses(Array.from({ length: 20 }, () => route));
	const harness = await Harness.open(await openNodeSqliteStorage(join(directory, "session.sqlite")), { models, registry }, context);
	host.harness = harness;
	try {
		const root = await harness.root(context, { agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } } });
		harness.resume();
		await (await root.submit({ type: "input", content: "set it up" }, context)).wait(context);
		assert.ok(offered(requests.main[0]!).includes("schedule"), "main has it");
		assert.ok(!offered(requests.child[0]!).includes("schedule"), "a subagent is not offered it");
		const results = (await root.entries({ order: "ascending" }, 200, undefined, context)).items
			.filter((entry) => entry.kind === "pi.tool-result")
			.map((entry) => JSON.stringify(entry.model));
		assert.match(results[0]!, /Scheduled s1 \\"dash\\": every 2h, first fire/u);
		assert.match(results[1]!, /1 active \(each fire is a full agent run\)/u);
		const record = (await harness.snapshot(Schedules, root.id, context))?.schedules.s1;
		assert.equal(record?.by, "model");
		assert.equal(record?.maxRuns, 2);
		assert.notEqual(record?.call, undefined, "the call that made it, for a rerun");
		// A subagent made before this build still has the tool: it is refused there too.
		const child = (await harness.commit((tx) => tx.scanConversations({}, 10), context)).items.find((c) => c.owner !== undefined)!;
		await assert.rejects(
			service.create(harness, harness, child.id, { prompt: "x", request: { every: "1h" }, by: "model" }, Date.now(), context),
			/A subagent cannot schedule prompts/u,
		);
		await service.clear(root, root.id, Date.now(), context);
	} finally {
		await harness.close(context);
	}
});

test("/schedule through openDurable: create, the agents panel, list, cancel, and usage errors", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-schedule-open-"));
	const opened = await openDurable({ cwd, target: { kind: "new" } });
	try {
		const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
		const notices = () => opened.view.current().notices.map((notice) => notice.message);
		await opened.controller.schedule("every 30m --name ci check the ci");
		assert.ok(notices().some((text) => /^Scheduled s1 "ci": every 30m, first fire .*\d\d:\d\d \(expires /u.test(text)), notices().join("\n"));
		await settle();
		const item = opened.view.current().activity.find((candidate) => candidate.kind === "schedule");
		assert.equal(item?.label, "schedule ci");
		assert.match(item?.status ?? "", /^every 30m · next .*\d\d:\d\d · 0 runs$/u);
		assert.deepEqual(
			(await opened.controller.schedules()).map((record) => record.id),
			["s1"],
		);
		await opened.controller.schedule("");
		assert.ok(notices().some((text) => text.startsWith("1 active (each fire is a full agent run):\ns1 ci · every 30m")));
		await opened.controller.schedule("sometime later");
		assert.ok(opened.view.current().notices.some((notice) => notice.level === "error" && notice.message.startsWith("Usage: /schedule")));
		await opened.controller.schedule("cancel ci");
		assert.ok(notices().some((text) => text.startsWith("Cancelled schedule s1 (ci: every 30m)")));
		await settle();
		assert.equal(opened.view.current().activity.find((candidate) => candidate.kind === "schedule"), undefined, "gone from the panel");
	} finally {
		await opened.close();
	}
});

test("openDurable: a fire past due at reopen waits for the SessionStart hooks' context, and a cancel stops one waiting there", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-schedule-start-"));
	const go = join(cwd, "go");
	mkdirSync(join(cwd, ".pi"));
	// The project's file (other tests open sessions on this file's agent dir); the hook holds until the test lets it go.
	const hook = `until [ -e "${go}" ]; do sleep 0.05; done; echo "start context"`;
	writeFileSync(join(cwd, ".pi", "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ matcher: "", hooks: [{ type: "command", command: hook }] }] } }));
	const first = await openDurable({ cwd, target: { kind: "new" } });
	let due = 0;
	try {
		await first.controller.trust();
		await first.controller.schedule("in 2s --name ping ping");
		await first.controller.schedule("in 2s --name later later");
		due = Date.now() + 2000;
	} finally {
		await first.close();
	}
	assert.ok(Date.now() < due, "closed before the fires were due");
	await new Promise((resolve) => setTimeout(resolve, due - Date.now() + 200));
	const second = await openDurable({ cwd, target: { kind: "continue" } });
	try {
		const kinds = () => second.view.current().conversation.entries.map((entry) => entry.kind);
		// Both woke past due at the open, and neither goes before the hook is done; a cancel joins its fire's run, which
		// stops waiting.
		await new Promise((resolve) => setTimeout(resolve, 300));
		const cancelled = second.controller.schedule("cancel later").then(() => "cancelled");
		const outcome = await Promise.race([cancelled, new Promise((resolve) => setTimeout(() => resolve("stuck"), 3000))]);
		assert.equal(outcome, "cancelled", "a cancel stops a fire waiting for the hooks");
		assert.deepEqual(
			(await second.controller.schedules()).map((record) => [record.name, record.status, record.runs]),
			[
				["ping", "active", 0],
				["later", "cancelled", 0],
			],
			"ping waits for the hook",
		);
		assert.ok(!kinds().includes(SCHEDULE_KIND));
		writeFileSync(go, "");
		await until(() => kinds().includes(SCHEDULE_KIND), "the fire once the hook is done");
		const order = kinds().filter((kind) => kind === HOOK_KIND || kind === SCHEDULE_KIND);
		assert.deepEqual(order, [HOOK_KIND, SCHEDULE_KIND], "the SessionStart context first");
	} finally {
		writeFileSync(go, "");
		await second.close();
	}
});
