// `pi-durable follow`'s plumbing: prompts and Esc from a follower pane reach the holding process through the inbox, and
// a read-only Harness beside the writer sees a forked branch's new turn once the database files change. No network:
// package.nix runs this in the install check with PI_CODING_AGENT_DIR on a temp dir.

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { readInboxFailures, sendToSession, startInbox, withSession } from "./messaging.ts";
import { fingerprint } from "./trace-server.ts";

const context = BACKGROUND_CONTEXT;
const WHOLE = { min: 1_000_000, max: 1_000_000 };

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`timed out waiting for ${what}`);
}

test("inbox commands reach the holding process's handlers, once each", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-follow-"));
	const calls: string[] = [];
	await sendToSession(directory, { kind: "prompt", conversation: 3, text: "hello", whenBusy: "followUp" });
	await sendToSession(directory, { kind: "abort", conversation: 3 });
	const stop = startInbox(directory, {} as Harness, (error) => calls.push(`error ${String(error)}`), {
		prompt: async (id, text, whenBusy, requestId) => {
			assert.match(requestId, /^inbox:\d{13}-/u);
			calls.push(`prompt ${id} ${text} ${whenBusy}`);
		},
		abort: async (id) => {
			calls.push(`abort ${id}`);
		},
	});
	try {
		await until(() => calls.length === 2, "both commands");
		assert.deepEqual(calls, ["prompt 3 hello followUp", "abort 3"]);
		await until(() => readdirSync(join(directory, "inbox")).length === 0, "the inbox to empty");
	} finally {
		stop();
	}
});

test("a prompt the holding process cannot send comes back to its pane", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-follow-"));
	const reported: unknown[] = [];
	await sendToSession(directory, { kind: "prompt", conversation: 4, text: "hi", whenBusy: "steer" });
	const stop = startInbox(directory, {} as Harness, (error) => reported.push(error), {
		prompt: async () => {
			throw new Error("Not sent: /x is not in profile reader");
		},
		abort: async () => {},
	});
	try {
		await until(() => reported.length === 1, "the failure");
		assert.deepEqual(await readInboxFailures(directory, 5), []);
		assert.deepEqual(await readInboxFailures(directory, 4), ["Not sent: /x is not in profile reader"]);
		assert.deepEqual(await readInboxFailures(directory, 4), []);
	} finally {
		stop();
	}
});

test("a read-only reader follows a branch the writer runs", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-follow-"));
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("branch answer")]);
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(directory, "session.sqlite")),
		{ models, registry: createRegistry() },
		context,
	);
	try {
		const root = await harness.root(context, { agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } } });
		harness.resume();
		await (await root.submit({ type: "input", content: "start" }, context)).wait(context);
		const last = (await root.watch(context, WHOLE)).value.entries.at(-1)!;
		const branch = await root.fork(last.id, { ownership: { kind: "ownerless" } }, context);

		const read = () =>
			withSession(directory, async (reader) => {
				const watch = await (await reader.conversation(branch.id, context))!.watch(context, WHOLE);
				await watch.stop();
				return watch.value;
			});
		const before = await read();
		const seen = await fingerprint(directory);
		await (await branch.submit({ type: "input", content: "go on" }, context)).wait(context);
		await until(async () => (await fingerprint(directory)) !== seen, "the database to change");
		const after = await read();
		assert.equal(after.entries.length > before.entries.length, true);
		const texts = JSON.stringify(after.entries.map((entry) => entry.model));
		assert.match(texts, /first answer/u);
		assert.match(texts, /branch answer/u);
	} finally {
		await harness.close(context);
	}
});
