// Accounts: the overview /accounts shows, the shared add/remove helpers, the /accounts parser and completions, and an
// AccountPool that gains and loses accounts while open. No network and no real agent dir: package.nix runs this in
// the install check with PI_CODING_AGENT_DIR on a temp dir.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type Model,
	type Models,
} from "@earendil-works/pi-ai";
import { initTheme } from "#pi/index.js";
import {
	AccountPool,
	AccountState,
	accountState,
	accountsOverview,
	authPathOf,
	blockText,
	extraAccountNames,
	modelFamily,
	PROBE_MS,
	type PoolAccount,
	recordLogin,
	removeAccount,
} from "./accounts.ts";
import {
	accountsCompletions,
	accountsLines,
	loadAccounts,
	loginCompletions,
	loginMatches,
	parseAccountsCommand,
} from "./accounts-view.ts";
import { authFileEmails } from "./limits.ts";

initTheme();

function agentDir(): string {
	return mkdtempSync(join(tmpdir(), "pi-durable-accounts-"));
}

function writeAuth(path: string, value: unknown): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, JSON.stringify(value));
}

const OAUTH = { type: "oauth", access: "a", refresh: "r", expires: 0 };

test("the overview lists Claude first with its extra accounts, then every provider of the main auth.json", () => {
	const dir = agentDir();
	writeAuth(authPathOf("work", dir), { anthropic: OAUTH });
	writeAuth(authPathOf("spare", dir), { "openai-codex": OAUTH });
	recordLogin("work", dir);
	recordLogin("spare", dir);
	const now = Date.now();
	accountState(dir).block("work", { blockedUntil: now + 60_000, reason: "limit" });

	const groups = accountsOverview({
		agentDir: dir,
		credentials: [
			{ providerId: "openai-codex", type: "oauth" },
			{ providerId: "anthropic", type: "oauth" },
			{ providerId: "google-antigravity", type: "oauth" },
		],
		providerName: (id) => (id === "anthropic" ? "Anthropic" : undefined),
		active: "work",
		now,
	});
	assert.deepEqual(
		groups.map((group) => [group.id, group.name, group.accounts.map((row) => row.name)]),
		[
			["anthropic", "Anthropic", ["main", "work", "spare"]],
			["google-antigravity", "google-antigravity", ["main"]],
			["openai-codex", "openai-codex", ["main"]],
		],
	);
	const [main, work, spare] = groups[0]!.accounts;
	assert.equal(main!.signedIn, true);
	assert.equal(work!.active, true);
	assert.equal(work!.pooled, true);
	assert.deepEqual(work!.blocks, { "*": { blockedUntil: now + 60_000, reason: "limit" } });
	assert.equal(spare!.signedIn, false);
	assert.equal(groups[2]!.accounts[0]!.pooled, false);
	assert.equal(blockText(work!.blocks, now)?.startsWith("limited until"), true);
	assert.equal(blockText(work!.blocks, now + 120_000), undefined);
});

test("an account dir whose auth.json holds no credential is not an account", () => {
	const dir = agentDir();
	writeAuth(authPathOf("work", dir), { anthropic: OAUTH });
	// A first sign-in under way, or the empty file Pi recreates for a runtime still open on a removed account.
	writeAuth(authPathOf("pending", dir), {});
	assert.deepEqual(extraAccountNames(dir), ["work"]);
});

test("Claude is listed signed out when main has no login and no extra accounts exist", () => {
	const groups = accountsOverview({ agentDir: agentDir(), credentials: [] });
	assert.equal(groups.length, 1);
	assert.deepEqual(
		groups[0]!.accounts.map((row) => [row.name, row.signedIn, row.pooled, row.active]),
		[["main", false, false, false]],
	);
});

test("recordLogin appends to the order and clears the block; removeAccount undoes it and refuses main", () => {
	const dir = agentDir();
	for (const name of ["b", "a"]) {
		writeAuth(authPathOf(name, dir), { anthropic: OAUTH });
		recordLogin(name, dir);
	}
	accountState(dir).block("a", { blockedUntil: Date.now() + 60_000, reason: "auth" });
	recordLogin("a", dir);
	assert.deepEqual(extraAccountNames(dir), ["b", "a"]);
	assert.equal(accountState(dir).read().a, undefined);
	removeAccount("b", dir);
	assert.deepEqual(extraAccountNames(dir), ["a"]);
	assert.deepEqual(JSON.parse(readFileSync(join(dir, "accounts", "order.json"), "utf8")), ["a"]);
	assert.throws(() => removeAccount("main", dir));
});

test("/accounts arguments parse into commands", () => {
	assert.deepEqual(parseAccountsCommand(""), { kind: "list" });
	assert.deepEqual(parseAccountsCommand("add work"), { kind: "add", name: "work" });
	assert.deepEqual(parseAccountsCommand("login  openai-codex"), { kind: "login", provider: "openai-codex" });
	assert.deepEqual(parseAccountsCommand("remove work"), { kind: "remove", name: "work" });
	for (const bad of ["remove main", "add main", "remove", "login", "add a b", "frobnicate"]) {
		assert.equal(parseAccountsCommand(bad).kind, "usage", bad);
	}
});

test("/accounts completes subcommands, providers and account names", () => {
	const sources = {
		accounts: () => ["work", "spare"],
		providers: () => [
			{ id: "anthropic", name: "Anthropic" },
			{ id: "openai-codex", name: "ChatGPT" },
		],
	};
	assert.deepEqual(
		accountsCompletions("", sources).map((item) => item.value),
		["add ", "login ", "remove "],
	);
	assert.deepEqual(
		accountsCompletions("re", sources).map((item) => item.value),
		["remove "],
	);
	assert.deepEqual(
		accountsCompletions("login op", sources).map((item) => item.value),
		["login openai-codex"],
	);
	assert.deepEqual(
		accountsCompletions("remove ", sources).map((item) => item.value),
		["remove work", "remove spare"],
	);
	assert.deepEqual(accountsCompletions("nope x", sources), []);
});

test("/login matches a provider's sign-ins by exact id and completes each provider once", () => {
	const options = [
		{ id: "anthropic", name: "Anthropic", authType: "oauth" as const },
		{ id: "anthropic", name: "Anthropic", authType: "api_key" as const },
		{ id: "openai", name: "OpenAI", authType: "api_key" as const },
		{ id: "openai-codex", name: "ChatGPT", authType: "oauth" as const },
	];
	assert.deepEqual(
		loginMatches(options, " Anthropic ").map((option) => option.authType),
		["oauth", "api_key"],
	);
	// A prefix is not a match: the provider list opens with it as the search instead.
	assert.deepEqual(
		loginMatches(options, "openai").map((option) => option.id),
		["openai"],
	);
	assert.deepEqual(loginMatches(options, "open"), []);
	assert.deepEqual(loginCompletions("", options), [
		{ value: "anthropic", label: "anthropic", description: "Anthropic (account, API key)" },
		{ value: "openai", label: "openai", description: "OpenAI (API key)" },
		{ value: "openai-codex", label: "openai-codex", description: "ChatGPT (account)" },
	]);
	assert.deepEqual(
		loginCompletions("OPENAI-", options).map((item) => item.value),
		["openai-codex"],
	);
});

test("loadAccounts adds each signed-in login's email; the panel shows emails, the active account and blocks", async () => {
	const dir = agentDir();
	writeAuth(authPathOf("work", dir), { anthropic: OAUTH });
	recordLogin("work", dir);
	accountState(dir).block("main", { blockedUntil: Date.now() + 60_000, reason: "limit" });
	const asked: string[] = [];
	const groups = await loadAccounts(
		{
			agentDir: dir,
			credentials: [
				{ providerId: "anthropic", type: "oauth" },
				{ providerId: "openai-codex", type: "oauth" },
			],
			active: "work",
		},
		async (path): Promise<Record<string, string>> => {
			asked.push(path);
			return path === authPathOf("work", dir)
				? { anthropic: "work@example.com" }
				: { anthropic: "main@example.com", "openai-codex": "codex@example.com" };
		},
	);
	// One read per auth file, however many providers it holds.
	assert.equal(asked.length, 2);
	assert.deepEqual(
		groups.flatMap((group) => group.accounts.map((row) => `${row.provider}/${row.name}=${row.email}`)),
		["anthropic/main=main@example.com", "anthropic/work=work@example.com", "openai-codex/main=codex@example.com"],
	);
	const text = accountsLines(groups).join("\n");
	assert.match(text, /main@example\.com/u);
	assert.match(text, /limited until/u);
	assert.match(text, /▸.*work/u);
});

test("authFileEmails reads ChatGPT's email from its token and skips expired Claude tokens without a request", async () => {
	const dir = agentDir();
	const claims = { "https://api.openai.com/profile": { email: "codex@example.com" } };
	const jwt = `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;
	const path = join(dir, "auth.json");
	writeAuth(path, {
		"openai-codex": { type: "oauth", access: jwt, refresh: "r", expires: Date.now() + 60_000 },
		anthropic: { type: "oauth", access: "sk-ant-oat-expired", refresh: "r", expires: 1 },
		"google-antigravity": { type: "oauth", access: "g", refresh: "r", expires: 0, email: "g@example.com" },
	});
	assert.deepEqual(await authFileEmails(path), {
		"openai-codex": "codex@example.com",
		"google-antigravity": "g@example.com",
	});
	assert.deepEqual(await authFileEmails(join(dir, "missing.json")), {});
});

// --- AccountPool, with fake Models that answer or fail with a usage limit before any content.

const MODEL = { provider: "anthropic", id: "claude", api: "anthropic-messages" } as unknown as Model<"anthropic-messages">;

function message(text: string, error?: string): AssistantMessage {
	return {
		role: "assistant",
		content: error === undefined ? [{ type: "text", text }] : [],
		api: MODEL.api,
		provider: MODEL.provider,
		model: MODEL.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: error === undefined ? "stop" : "error",
		...(error === undefined ? {} : { errorMessage: error }),
		timestamp: 0,
	};
}

function fake(name: string, limited: () => boolean, calls: string[]): Models {
	const stream = (): AssistantMessageEventStream => {
		calls.push(name);
		const out = createAssistantMessageEventStream();
		queueMicrotask(() => {
			if (limited()) {
				const failed = message("", "429 rate_limit_error: usage limit reached");
				out.push({ type: "error", reason: "error", error: failed });
				out.end(failed);
			} else {
				const done = message(`from ${name}`);
				out.push({ type: "done", reason: "stop", message: done });
				out.end(done);
			}
		});
		return out;
	};
	return { streamSimple: stream, checkAuth: async () => ({ type: "oauth" }) } as unknown as Models;
}

const text = (answer: AssistantMessage) => answer.content.map((block) => (block.type === "text" ? block.text : "")).join("");

test("an AccountPool with one account passes through, and gains and loses accounts while open", async () => {
	const dir = agentDir();
	let now = 1_000_000;
	const calls: string[] = [];
	let mainLimited = true;
	const primary = fake("main", () => mainLimited, calls);
	let opens = 0;
	const work: PoolAccount = {
		name: "work",
		open: async () => {
			opens++;
			return fake("work", () => false, calls);
		},
	};
	const main: PoolAccount = { name: "main", open: async () => primary };
	const state = new AccountState(join(dir, "accounts", "state.json"), () => now);
	const pool = new AccountPool({ primary, accounts: [main], state, now: () => now });
	const notices: string[] = [];
	pool.onNotice = (_level, notice) => notices.push(notice);

	// One account: the limit error passes straight through and nothing is blocked.
	assert.equal(pool.size, 1);
	const alone = await pool.completeSimple(MODEL, { messages: [] });
	assert.equal(alone.stopReason, "error");
	assert.deepEqual(state.read(), {});

	// An account added while open takes the request that main is limited for.
	pool.setAccounts([main, work]);
	assert.equal(pool.size, 2);
	const answer = await pool.completeSimple(MODEL, { messages: [] });
	assert.equal(text(answer), "from work");
	// The answer resolves on its done event; the pool records the account it used just after.
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(pool.active, "work");
	assert.equal(state.read().main?.claude?.reason, "limit");
	assert.match(notices.join("\n"), /continuing on "work"/u);

	// Kept accounts keep their opened Models; a fresh one is reopened.
	pool.setAccounts([main, work]);
	await pool.completeSimple(MODEL, { messages: [] });
	assert.equal(opens, 1);
	pool.setAccounts([main, work], ["work"]);
	await pool.completeSimple(MODEL, { messages: [] });
	assert.equal(opens, 2);

	// Removing the active account moves back to main and its requests pass through again.
	mainLimited = false;
	now += 10 * 3_600_000;
	pool.setAccounts([main]);
	assert.equal(pool.active, "main");
	calls.length = 0;
	assert.equal(text(await pool.completeSimple(MODEL, { messages: [] })), "from main");
	assert.deepEqual(calls, ["main"]);
});

// --- Blocks by model family, re-checks, and the causes recorded with each block.

const OPUS = { ...MODEL, id: "claude-opus-5-5" } as Model<"anthropic-messages">;
const FABLE = { ...MODEL, id: "claude-fable-5-2" } as Model<"anthropic-messages">;
const DAY = 24 * 3_600_000;

/**
 * A Models that sends each request through the caller's fetch (as the provider does) and fails with a 429 before any
 * content when `limited(model id)` holds; the caller's fetch answers with the given rate-limit headers.
 */
function familyFake(name: string, limited: (id: string) => boolean, calls: string[]): Models {
	const stream = (model: Model<Api>, _context: unknown, options?: { fetch?: typeof globalThis.fetch }): AssistantMessageEventStream => {
		calls.push(`${name}:${model.id}`);
		const out = createAssistantMessageEventStream();
		void (async () => {
			if (limited(model.id)) {
				await options?.fetch?.(`https://fake.invalid/${name}`);
				const failed = { ...message("", "429 rate_limit_error: usage limit reached (key sk-ant-oat01-SECRET)"), model: model.id };
				out.push({ type: "error", reason: "error", error: failed });
				out.end(failed);
			} else {
				const done = { ...message(`from ${name}`), model: model.id };
				out.push({ type: "start", partial: done } as never);
				out.push({ type: "text_delta", contentIndex: 0, delta: `from ${name}`, partial: done } as never);
				out.push({ type: "done", reason: "stop", message: done });
				out.end(done);
			}
		})();
		return out;
	};
	return { streamSimple: stream, checkAuth: async () => ({ type: "oauth" }) } as unknown as Models;
}

function limitFetch(headers: Record<string, string>): typeof globalThis.fetch {
	return async () => new Response(null, { status: 429, headers });
}

function familyPool(limited: Record<string, (id: string) => boolean>) {
	const dir = agentDir();
	let now = 1_800_000_000_000;
	const calls: string[] = [];
	const models = Object.fromEntries(Object.entries(limited).map(([name, test]) => [name, familyFake(name, test, calls)]));
	const accounts: PoolAccount[] = Object.keys(limited).map((name) => ({ name, open: async () => models[name]! }));
	const state = new AccountState(join(dir, "accounts", "state.json"), () => now);
	const pool = new AccountPool({ primary: models.main!, accounts, state, now: () => now });
	const notices: string[] = [];
	pool.onNotice = (_level, notice) => notices.push(notice);
	return {
		dir,
		pool,
		state,
		calls,
		notices,
		get now() {
			return now;
		},
		advance(ms: number) {
			now += ms;
		},
	};
}

test("modelFamily scopes Claude ids by family", () => {
	assert.equal(modelFamily("claude-opus-5-5"), "opus");
	assert.equal(modelFamily("claude-fable-5-2"), "fable");
	assert.equal(modelFamily("claude-3-5-haiku-20241022"), "haiku");
	assert.equal(modelFamily("claude-sonnet-4-5-20250929"), "sonnet");
	assert.equal(modelFamily("claude-zephyr-1"), "zephyr");
	assert.equal(modelFamily("claude"), "claude");
});

test("a Fable limit on every account blocks Fable only; Opus still goes to the first account", async () => {
	const fableLimited = (id: string) => id.includes("fable");
	const run = familyPool({ main: fableLimited, work: fableLimited });
	const reset = String(Math.floor((run.now + 3 * DAY) / 1000));
	const fetch = limitFetch({ "anthropic-ratelimit-unified-reset": reset, "anthropic-ratelimit-unified-status": "rejected" });

	const failed = await run.pool.completeSimple(FABLE, { messages: [] }, { fetch });
	assert.equal(failed.stopReason, "error");
	assert.deepEqual(run.calls, ["main:claude-fable-5-2", "work:claude-fable-5-2"]);
	assert.match(run.notices.join("\n"), /no other account is left/u);
	assert.ok(run.state.read().main?.fable);
	assert.ok(run.state.read().work?.fable);
	assert.equal(run.state.read().main?.opus, undefined);
	assert.equal(run.state.read().main?.["*"], undefined);

	run.calls.length = 0;
	const opus = await run.pool.completeSimple(OPUS, { messages: [] }, { fetch });
	assert.equal(text(opus), "from main");
	assert.deepEqual(run.calls, ["main:claude-opus-5-5"]);
	assert.equal(run.pool.status()[0]!.blocks?.fable?.reason, "limit");
	assert.equal(run.pool.status()[0]!.blocks?.opus, undefined);
});

test("a multi-day reset is kept as resetAt but the account is re-checked after PROBE_MS, and success lifts the block", async () => {
	let mainLimited = true;
	const run = familyPool({ main: () => mainLimited, work: () => false });
	const reset = run.now + 3 * DAY;
	const fetch = limitFetch({ "anthropic-ratelimit-unified-reset": String(Math.floor(reset / 1000)) });

	assert.equal(text(await run.pool.completeSimple(FABLE, { messages: [] }, { fetch })), "from work");
	const block = run.state.read().main!.fable!;
	assert.equal(block.blockedUntil, run.now + PROBE_MS);
	assert.equal(block.resetAt, Math.floor(reset / 1000) * 1000);
	assert.match(blockText(run.state.live("main"), run.now)!, /fable limited until .*window resets/u);

	// Within the re-check interval main is skipped.
	run.calls.length = 0;
	await run.pool.completeSimple(FABLE, { messages: [] }, { fetch });
	assert.deepEqual(run.calls, ["work:claude-fable-5-2"]);

	// After it, main is tried again; it answers, so its block is gone.
	mainLimited = false;
	run.advance(PROBE_MS + 1);
	run.calls.length = 0;
	assert.equal(text(await run.pool.completeSimple(FABLE, { messages: [] }, { fetch })), "from main");
	assert.deepEqual(run.calls, ["main:claude-fable-5-2"]);
	assert.equal(run.state.read().main, undefined);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(run.pool.active, "main");
});

test("with every account marked limited, each is still tried, soonest block first, and a stale block is lifted", async () => {
	// The observed case: main carries a stale block while really free; work is really limited and frees up sooner.
	const run = familyPool({ main: () => false, work: (id) => id.includes("fable") });
	run.state.block("main", { blockedUntil: run.now + 3 * DAY, reason: "limit" }, "fable");
	run.state.block("work", { blockedUntil: run.now + 2 * DAY, reason: "limit" }, "fable");
	const fetch = limitFetch({ "retry-after": "60" });

	const answer = await run.pool.completeSimple(FABLE, { messages: [] }, { fetch });
	assert.equal(text(answer), "from main");
	assert.deepEqual(run.calls, ["work:claude-fable-5-2", "main:claude-fable-5-2"]);
	assert.match(run.notices.join("\n"), /trying "main" anyway/u);
	assert.equal(run.state.read().main, undefined);
	// work's block was refreshed from its own 429: a short retry-after, not the two days it carried.
	assert.equal(run.state.read().work?.fable?.blockedUntil, run.now + 60_000);
});

test("each block records its cause without secrets, in state.json and blocks.jsonl", async () => {
	const run = familyPool({ main: () => true, work: () => false });
	const fetch = limitFetch({
		"anthropic-ratelimit-unified-status": "rejected",
		"anthropic-ratelimit-unified-representative-claim": "seven_day",
		"anthropic-ratelimit-unified-reset": String(Math.floor((run.now + DAY) / 1000)),
		"retry-after": "120",
		"request-id": "req_123",
		"anthropic-organization-id": "org-should-not-be-kept",
		"set-cookie": "session=nope",
	});
	await run.pool.completeSimple(OPUS, { messages: [] }, { fetch });
	const why = run.state.read().main!.opus!.why!;
	assert.equal(why.at, run.now);
	assert.equal(why.model, "claude-opus-5-5");
	assert.equal(why.status, 429);
	assert.deepEqual(Object.keys(why.headers ?? {}), [
		"anthropic-ratelimit-unified-representative-claim",
		"anthropic-ratelimit-unified-reset",
		"anthropic-ratelimit-unified-status",
		"request-id",
		"retry-after",
	]);
	assert.match(why.error!, /usage limit reached/u);
	assert.doesNotMatch(why.error!, /SECRET/u);

	const onDisk = readFileSync(join(run.dir, "accounts", "state.json"), "utf8");
	assert.doesNotMatch(onDisk, /SECRET|org-should-not|session=/u);
	const log = join(run.dir, "accounts", "blocks.jsonl");
	assert.ok(existsSync(log));
	const lines = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(lines[0].event, "blocked");
	assert.equal(lines[0].account, "main");
	assert.equal(lines[0].scope, "opus");
	assert.equal(lines[0].why.status, 429);
});

test("state.json in the old flat form keeps auth blocks account-wide and drops its stale limit blocks", () => {
	const dir = agentDir();
	const path = join(dir, "accounts", "state.json");
	mkdirSync(join(dir, "accounts"), { recursive: true });
	const later = Date.now() + 3 * DAY;
	writeFileSync(path, JSON.stringify({ main: { blockedUntil: later, reason: "limit" }, work: { blockedUntil: later, reason: "auth" } }));
	const state = new AccountState(path);
	assert.equal(state.read().main, undefined);
	assert.equal(state.read().work?.["*"]?.reason, "auth");
	assert.equal(state.blockFor("work", "opus")?.reason, "auth");
	assert.match(blockText(state.live("work"))!, /^auth failed/u);
});
