// When a schedule fires (src/schedules.ts): one time (`at`), an interval (`every`), or a cron expression (`cron`),
// all in the local time zone, and the /schedule command's arguments. Pure functions of a clock value, so they are
// tested without a Harness and a replay computes what the first run did.

/** Recurring schedules end this long after they were made unless `until` says otherwise, as Claude Code's session cron. */
export const RECURRING_EXPIRY_MS = 7 * 24 * 3_600_000;
/** The shortest `every`: each fire is a full agent run. */
export const MIN_INTERVAL_MS = 60_000;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const UNITS: Record<string, number> = {
	s: 1000,
	m: 60_000,
	h: 3_600_000,
	d: DAY_MS,
	w: 7 * DAY_MS,
};
const UNIT_WORDS: Record<string, string> = {
	sec: "s",
	secs: "s",
	second: "s",
	seconds: "s",
	min: "m",
	mins: "m",
	minute: "m",
	minutes: "m",
	hr: "h",
	hrs: "h",
	hour: "h",
	hours: "h",
	day: "d",
	days: "d",
	week: "w",
	weeks: "w",
};
const DURATION_PART = /(\d+(?:\.\d+)?)\s*([a-z]+)/gu;
const DURATION = /^(?:\d+(?:\.\d+)?\s*[a-z]+\s*)+$/u;

/** `30m`, `2h`, `1h30m`, `90 seconds`, `1d`: milliseconds. A bare number has no unit and is refused. */
export function parseDuration(text: string): number {
	const value = text.trim().toLowerCase();
	if (!DURATION.test(value)) throw new Error(`Not a duration: "${text}" (write it like 30m, 2h, 1h30m or 1d)`);
	let total = 0;
	for (const [, amount, word] of value.matchAll(DURATION_PART)) {
		const unit = UNITS[word!] ?? UNITS[UNIT_WORDS[word!] ?? ""];
		if (unit === undefined) throw new Error(`Not a duration: "${text}" (unknown unit "${word}"; use s, m, h, d or w)`);
		total += Number(amount) * unit;
	}
	if (!(total > 0)) throw new Error(`Not a duration: "${text}" (it must be longer than zero)`);
	return Math.round(total);
}

/** A duration as it is written back: `1h30m`, `45s`, `2d`. */
export function formatInterval(ms: number): string {
	let rest = Math.round(ms / 1000);
	const parts: string[] = [];
	for (const [unit, seconds] of [
		["d", 86_400],
		["h", 3600],
		["m", 60],
		["s", 1],
	] as const) {
		if (rest >= seconds) {
			parts.push(`${Math.floor(rest / seconds)}${unit}`);
			rest %= seconds;
		}
	}
	return parts.join("") || "0s";
}

const CLOCK = /^(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(am|pm)?$/iu;

/**
 * The second pass of a local time a fall-back fold repeats, `instant` being its first (the one `Date` picks for a local
 * time); undefined when that time occurs once.
 */
function repeatOf(instant: number): number | undefined {
	const fold = (new Date(instant + 3 * HOUR_MS).getTimezoneOffset() - new Date(instant).getTimezoneOffset()) * 60_000;
	if (fold <= 0) return undefined;
	const first = new Date(instant);
	const second = new Date(instant + fold);
	const same = first.getDate() === second.getDate() && first.getHours() === second.getHours() && first.getMinutes() === second.getMinutes();
	return same ? second.getTime() : undefined;
}

/**
 * The next local wall-clock time `hour:minute:second` after `now`, in absolute time: today when it is still ahead (also
 * its second pass in a fall-back hour), else tomorrow. Set through the local date fields, so a day with a DST change
 * still lands on that clock time (one that does not exist that day, in a spring-forward gap, moves forward by the gap,
 * as `Date` does).
 */
function nextClock(hour: number, minute: number, second: number, now: number): number {
	const date = new Date(now);
	date.setHours(hour, minute, second, 0);
	if (date.getTime() > now) return date.getTime();
	// Entered during a fall-back hour's second pass: the time's first pass is behind, its second may still be ahead.
	const repeat = repeatOf(date.getTime());
	if (repeat !== undefined && repeat > now) return repeat;
	date.setDate(date.getDate() + 1);
	date.setHours(hour, minute, second, 0);
	return date.getTime();
}

/**
 * A time for `at` or `until`: `in 20m` or `2h` (from now), a local clock time (`18:00`, `9:30pm`, `7am`: the next one),
 * or an ISO date-time (`2026-05-01T18:00`, local unless it names a zone; a date alone is local midnight). It must be
 * after `now`.
 */
export function parseTime(text: string, now: number): number {
	const value = text.trim();
	const relative = /^in\s+(.+)$/iu.exec(value);
	if (relative !== null) return now + parseDuration(relative[1]!);
	const clock = CLOCK.exec(value);
	if (clock !== null && (clock[2] !== undefined || clock[4] !== undefined)) {
		let hour = Number(clock[1]);
		const minute = Number(clock[2] ?? 0);
		const second = Number(clock[3] ?? 0);
		const meridiem = clock[4]?.toLowerCase();
		if (meridiem !== undefined) {
			if (hour < 1 || hour > 12) throw new Error(`Not a clock time: "${text}"`);
			hour = (hour % 12) + (meridiem === "pm" ? 12 : 0);
		}
		if (hour > 23 || minute > 59 || second > 59) throw new Error(`Not a clock time: "${text}"`);
		return nextClock(hour, minute, second, now);
	}
	if (DURATION.test(value.toLowerCase())) return now + parseDuration(value);
	const date = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
	// Date.parse reads a bare date as UTC midnight; everything else here is local.
	const parsed = date !== null ? new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3])).getTime() : Date.parse(value);
	if (!Number.isFinite(parsed)) {
		throw new Error(`Not a time: "${text}" (write an ISO time like 2026-05-01T18:00, a clock time like 18:00, or in 20m)`);
	}
	if (parsed <= now) throw new Error(`${text} is in the past`);
	return parsed;
}

// ─── cron ─────────────────────────────────────────────────────────────────────

/** A parsed cron expression: which minutes, hours, days, months and weekdays match (Sunday is 0). */
export type Cron = {
	minute: boolean[];
	hour: boolean[];
	day: boolean[];
	month: boolean[];
	weekday: boolean[];
	/** The day-of-month or day-of-week field starts with `*`: days must match both fields, else either (Vixie cron). */
	dayStar: boolean;
	weekdayStar: boolean;
	/**
	 * The minute or hour field starts with `*`: it fires through both passes of a fall-back hour, where a fixed time
	 * fires in the first only, as Vixie cron runs wildcard and fixed-time jobs across a DST change.
	 */
	wild: boolean;
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MACROS: Record<string, string> = {
	"@yearly": "0 0 1 1 *",
	"@annually": "0 0 1 1 *",
	"@monthly": "0 0 1 * *",
	"@weekly": "0 0 * * 0",
	"@daily": "0 0 * * *",
	"@midnight": "0 0 * * *",
	"@hourly": "0 * * * *",
};
type Field = { name: string; min: number; max: number; names?: readonly string[]; offset?: number };
const FIELDS: readonly Field[] = [
	{ name: "minute", min: 0, max: 59 },
	{ name: "hour", min: 0, max: 23 },
	{ name: "day of month", min: 1, max: 31 },
	{ name: "month", min: 1, max: 12, names: MONTHS, offset: 1 },
	// 7 is Sunday too.
	{ name: "day of week", min: 0, max: 7, names: WEEKDAYS, offset: 0 },
];

function fieldValue(text: string, field: Field, expression: string): number {
	const named = field.names?.indexOf(text.toLowerCase()) ?? -1;
	const value = named >= 0 ? named + (field.offset ?? 0) : /^\d+$/u.test(text) ? Number(text) : Number.NaN;
	if (!Number.isInteger(value) || value < field.min || value > field.max) {
		throw new Error(`cron "${expression}": ${field.name} "${text}" is not in ${field.min}-${field.max}`);
	}
	return value;
}

function parseField(text: string, field: Field, expression: string): boolean[] {
	const allowed = Array.from({ length: field.max + 1 }, () => false);
	for (const part of text.split(",")) {
		const match = /^(\*|[a-z0-9]+(?:-[a-z0-9]+)?)(?:\/(\d+))?$/iu.exec(part);
		if (match === null) throw new Error(`cron "${expression}": cannot read ${field.name} "${part}"`);
		const step = match[2] === undefined ? 1 : Number(match[2]);
		if (!(step >= 1)) throw new Error(`cron "${expression}": ${field.name} step must be 1 or more`);
		let low = field.min;
		let high = field.max;
		if (match[1] !== "*") {
			const [from, to] = match[1]!.split("-");
			low = fieldValue(from!, field, expression);
			// `a/n` runs from a to the end of the range.
			high = to !== undefined ? fieldValue(to, field, expression) : match[2] !== undefined ? field.max : low;
		}
		if (low > high) throw new Error(`cron "${expression}": ${field.name} range ${match[1]} runs backwards`);
		for (let value = low; value <= high; value += step) allowed[value] = true;
	}
	return allowed;
}

/**
 * Five fields, `minute hour day-of-month month day-of-week`, in the local time zone: `*`, lists (`1,15`), ranges
 * (`1-5`), steps (`*\/15`, `0-30/10`, `5/15`), month and weekday names (`jan`, `mon-fri`), and the macros `@hourly`,
 * `@daily` (`@midnight`), `@weekly`, `@monthly`, `@yearly` (`@annually`).
 */
export function parseCron(expression: string): Cron {
	const source = expression.trim();
	const text = MACROS[source.toLowerCase()] ?? source;
	const fields = text.split(/\s+/u);
	if (fields.length !== 5) {
		throw new Error(`cron "${expression}": expected 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`);
	}
	const [minute, hour, day, month, weekday] = fields.map((field, index) => parseField(field, FIELDS[index]!, source));
	if (weekday![7]) weekday![0] = true;
	return {
		minute: minute!,
		hour: hour!,
		day: day!,
		month: month!,
		weekday: weekday!,
		dayStar: fields[2]!.startsWith("*"),
		weekdayStar: fields[4]!.startsWith("*"),
		wild: fields[0]!.startsWith("*") || fields[1]!.startsWith("*"),
	};
}

function dayMatches(cron: Cron, date: Date): boolean {
	const day = cron.day[date.getDate()] === true;
	const weekday = cron.weekday[date.getDay()] === true;
	return cron.dayStar || cron.weekdayStar ? day && weekday : day || weekday;
}

/** How far ahead `nextCron` looks before it calls an expression one that never fires (`0 0 30 2 *`). */
const CRON_HORIZON_MS = 5 * 366 * DAY_MS;

/** Whether `date` is in a fall-back hour's second pass: its local time first came an hour (the fold) earlier. */
const secondPass = (date: Date): boolean =>
	new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), date.getMinutes()).getTime() < date.getTime();

/**
 * The first minute strictly after `after` that the expression matches, in local time; undefined when none comes within
 * five years. It walks absolute time, matching each instant's local fields and skipping days and hours that cannot
 * match, so DST follows the wall clock: a time a spring-forward gap skips does not fire that day, a fixed time a
 * fall-back hour repeats fires once (its first pass), and a wildcard minute or hour fires through both passes. The
 * walk never steps back: a local time read in the second pass resolves to the first, an hour before `after`, and a
 * schedule sleeping until that would wake at once and fire again.
 */
export function nextCron(cron: Cron, after: number): number | undefined {
	let time = Math.floor(after / 60_000) * 60_000 + 60_000;
	const limit = after + CRON_HORIZON_MS;
	for (let steps = 0; steps < 200_000 && time <= limit; steps++) {
		const date = new Date(time);
		let next: number;
		if (!cron.month[date.getMonth() + 1]) next = new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime();
		else if (!dayMatches(cron, date)) next = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
		else if (!cron.hour[date.getHours()]) next = time + (60 - date.getMinutes()) * 60_000;
		else if (!cron.minute[date.getMinutes()] || (!cron.wild && secondPass(date))) next = time + 60_000;
		else return time;
		// A local midnight a fold maps back onto an earlier instant never holds the search in place.
		time = next > time ? next : time + 60_000;
	}
	return undefined;
}

// ─── schedules ────────────────────────────────────────────────────────────────

/** When a schedule fires, as stored: `every` counts its slots from `anchor` (its creation), so they never drift. */
export type ScheduleSpec =
	| { kind: "at"; at: number }
	| { kind: "every"; ms: number; anchor: number }
	| { kind: "cron"; expr: string };

/** What the tool and /schedule take: exactly one of `at`, `every`, `cron`; `until` and `maxRuns` bound recurring ones. */
export type ScheduleRequest = { at?: string; every?: string; cron?: string; until?: string; maxRuns?: number };

export type ResolvedSchedule = {
	spec: ScheduleSpec;
	/** How it is shown: `at 18:00`, `every 30m`, `cron 0 9 * * 1-5`. */
	text: string;
	first: number;
	/** Recurring: `until`, else {@link RECURRING_EXPIRY_MS} after `now`. */
	expiresAt?: number;
	until?: number;
	maxRuns?: number;
};

export function resolveSchedule(request: ScheduleRequest, now: number): ResolvedSchedule {
	const given = (["at", "every", "cron"] as const).filter((key) => request[key] !== undefined && request[key]!.trim() !== "");
	if (given.length !== 1) {
		throw new Error(
			given.length === 0
				? "A schedule needs one of at (a time), every (an interval) or cron (5 fields)"
				: `A schedule takes one of at, every or cron, not ${given.join(" and ")}`,
		);
	}
	if (request.maxRuns !== undefined && !(Number.isInteger(request.maxRuns) && request.maxRuns >= 1)) {
		throw new Error("maxRuns must be a whole number, 1 or more");
	}
	let resolved: ResolvedSchedule;
	if (request.at !== undefined && request.at.trim() !== "") {
		if (request.until !== undefined) throw new Error("until bounds recurring schedules (every, cron); at fires once");
		const at = parseTime(request.at, now);
		return { spec: { kind: "at", at }, text: `at ${formatWhen(at, now)}`, first: at };
	}
	if (request.every !== undefined && request.every.trim() !== "") {
		const ms = parseDuration(request.every);
		if (ms < MIN_INTERVAL_MS) throw new Error(`every ${request.every}: the shortest interval is 1m (each fire is a full agent run)`);
		resolved = { spec: { kind: "every", ms, anchor: now }, text: `every ${formatInterval(ms)}`, first: now + ms };
	} else {
		const expr = request.cron!.trim().replace(/\s+/gu, " ");
		const first = nextCron(parseCron(expr), now);
		if (first === undefined) throw new Error(`cron "${expr}" never fires`);
		resolved = { spec: { kind: "cron", expr }, text: `cron ${expr}`, first };
	}
	if (request.until !== undefined) {
		const until = parseTime(request.until, now);
		if (until < resolved.first) throw new Error(`until ${request.until} is before the first fire (${formatWhen(resolved.first, now)})`);
		resolved.until = until;
	}
	resolved.expiresAt = resolved.until ?? now + RECURRING_EXPIRY_MS;
	if (request.maxRuns !== undefined) resolved.maxRuns = request.maxRuns;
	return resolved;
}

/** The next fire strictly after `after`; undefined for a one-time schedule (it has fired) or a cron that never matches again. */
export function nextAfter(spec: ScheduleSpec, after: number): number | undefined {
	if (spec.kind === "at") return undefined;
	if (spec.kind === "every") return spec.anchor + Math.max(1, Math.floor((after - spec.anchor) / spec.ms) + 1) * spec.ms;
	return nextCron(parseCron(spec.expr), after);
}

const pad = (value: number) => String(value).padStart(2, "0");
const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A local time for notices and lists: `18:00` today, `tomorrow 09:00`, else `Mon 4 May 09:00` (with the year when not this one). */
export function formatWhen(ms: number, now: number): string {
	const date = new Date(ms);
	const today = new Date(now);
	const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
	if (date.toDateString() === today.toDateString()) return clock;
	const tomorrow = new Date(now);
	tomorrow.setDate(tomorrow.getDate() + 1);
	if (date.toDateString() === tomorrow.toDateString()) return `tomorrow ${clock}`;
	const year = date.getFullYear() === today.getFullYear() ? "" : ` ${date.getFullYear()}`;
	return `${WEEKDAY_NAMES[date.getDay()]} ${date.getDate()} ${MONTH_NAMES[date.getMonth()]}${year} ${clock}`;
}

// ─── /schedule ────────────────────────────────────────────────────────────────

export type ScheduleCommand =
	| { kind: "list" }
	| { kind: "clear" }
	| { kind: "cancel"; target: string }
	| { kind: "create"; prompt: string; name?: string; request: ScheduleRequest };

export const SCHEDULE_USAGE =
	'Usage: /schedule every <interval> | at <time> | in <delay> | cron "<m h dom mon dow>" [--name <n>] [--max <runs>] ' +
	"[--until <time>] <prompt> · /schedule cancel <id|name> · /schedule clear · /schedule (list)";

/** The first token of `text` (a double-quoted one may hold spaces) and what follows it. */
function take(text: string): { token: string; rest: string } {
	const value = text.trimStart();
	if (value.startsWith('"')) {
		const end = value.indexOf('"', 1);
		if (end < 0) throw new Error(`Unclosed quote in: ${value}`);
		return { token: value.slice(1, end), rest: value.slice(end + 1).trimStart() };
	}
	const space = value.search(/\s/u);
	return space < 0 ? { token: value, rest: "" } : { token: value.slice(0, space), rest: value.slice(space).trimStart() };
}

/**
 * /schedule's arguments: bare or `list` lists, `clear`, `cancel <id|name>`, or a spec (`every 30m`, `at 18:00`,
 * `in 10m`, `cron "0 9 * * 1-5"`, also `cron @daily` or five unquoted fields), options, then the prompt as typed.
 */
export function parseScheduleCommand(argument: string): ScheduleCommand {
	const text = argument.trim();
	if (text === "" || text.toLowerCase() === "list") return { kind: "list" };
	const head = take(text);
	const word = head.token.toLowerCase();
	let rest = head.rest;
	if (word === "clear") {
		if (rest !== "") throw new Error(SCHEDULE_USAGE);
		return { kind: "clear" };
	}
	if (word === "cancel") {
		if (rest === "") throw new Error("Usage: /schedule cancel <id|name> (/schedule lists them)");
		return { kind: "cancel", target: take(rest).token };
	}
	const request: ScheduleRequest = {};
	if (word === "every" || word === "at" || word === "in") {
		const value = take(rest);
		if (value.token === "") throw new Error(SCHEDULE_USAGE);
		if (word === "every") request.every = value.token;
		else request.at = word === "in" ? `in ${value.token}` : value.token;
		rest = value.rest;
	} else if (word === "cron") {
		if (rest.startsWith('"') || rest.startsWith("@")) {
			const value = take(rest);
			request.cron = value.token;
			rest = value.rest;
		} else {
			const fields: string[] = [];
			for (let index = 0; index < 5; index++) {
				const value = take(rest);
				if (value.token === "") throw new Error(`${SCHEDULE_USAGE} (cron takes 5 fields, quoted or not)`);
				fields.push(value.token);
				rest = value.rest;
			}
			request.cron = fields.join(" ");
		}
	} else throw new Error(SCHEDULE_USAGE);
	let name: string | undefined;
	while (rest.startsWith("--")) {
		const flag = take(rest);
		const value = take(flag.rest);
		if (value.token === "") throw new Error(`${flag.token} needs a value`);
		if (flag.token === "--name") name = value.token;
		else if (flag.token === "--max" || flag.token === "--max-runs") {
			if (!/^\d+$/u.test(value.token)) throw new Error(`${flag.token} takes a whole number`);
			request.maxRuns = Number(value.token);
		} else if (flag.token === "--until") request.until = value.token;
		else throw new Error(`Unknown option ${flag.token} (--name, --max, --until)`);
		rest = value.rest;
	}
	if (rest.trim() === "") throw new Error(`${SCHEDULE_USAGE} (the prompt is missing)`);
	return { kind: "create", prompt: rest.trim(), ...(name === undefined ? {} : { name }), request };
}
