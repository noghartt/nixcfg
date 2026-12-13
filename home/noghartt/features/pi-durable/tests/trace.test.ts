// The trace viewer: a session with main and a subagent, run through a Harness with a scripted faux model, traced in
// process (rows, the parent edge, the subagent call's span, entries) and served over HTTP (token, snapshot, entries,
// an SSE update when the session moves on), then read from the closed database as `pi-durable trace` does. No
// network: package.nix runs this in the install check with PI_CODING_AGENT_DIR on a temp dir.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, type FauxResponseStep, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Host } from "./host.ts";
import type { Agents } from "./agents.ts";
import { Profiles } from "./profiles.ts";
import { Sandboxes } from "./sandbox.ts";
import { createOrchestration } from "./subagent.ts";
import { TraceModel, type TraceSnapshot } from "./trace.ts";
import { formatArgs } from "./trace-entries.ts";
import { fileBackend, liveBackend, startTraceServer } from "./trace-server.ts";

const context = BACKGROUND_CONTEXT;

type Step = FauxResponseStep;
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

/** A session directory with a Harness on its `session.sqlite`, the subagent tools, and a faux model scripted per side. */
async function session(script: { main: Step[]; child: Step[] }) {
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-trace-"));
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const profile = { name: "general", description: "", narrowing: {}, isolation: "none", runner: "pi", instructions: "", source: "built-in" };
	const host: Host = {
		sessionId: "1795802865031-trace",
		sessionDir: directory,
		cwd: directory,
		agents: { get: () => profile, resolveModel: () => ({}), subagentModel: () => ({ thinkingLevel: "medium" }), describe: () => "", all: [profile] } as unknown as Agents,
		profiles: new Profiles({ agentDir: tmpdir(), cwd: tmpdir(), trusted: false }),
		sandboxes: new Sandboxes(),
		harness: undefined,
	};
	const registry = createRegistry();
	const { orchestration, tasks } = createOrchestration(host);
	registry.install(tasks);
	registry.install(orchestration);
	const route: Step = (input, options, state, model) => {
		const who = JSON.stringify(input.messages).includes("You are the subagent") ? "child" : "main";
		const step = script[who].shift() ?? fauxAssistantMessage("(nothing more)");
		return typeof step === "function" ? step(input, options, state, model) : step;
	};
	faux.setResponses(Array.from({ length: 40 }, () => route));
	const harness = await Harness.open(await openNodeSqliteStorage(join(directory, "session.sqlite")), { models, registry }, context);
	host.harness = harness;
	const root = await harness.root(context, { agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	const ask = async (content: string) => (await root.submit({ type: "input", content }, context)).wait(context);
	return { directory, harness, root, ask, script };
}

/** Server-Sent Events from `url`, one `{ event, data }` at a time. */
async function events(url: string) {
	const controller = new AbortController();
	const response = await fetch(url, { signal: controller.signal });
	assert.equal(response.status, 200);
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	const next = async (): Promise<{ event: string; data: unknown }> => {
		for (;;) {
			const end = buffer.indexOf("\n\n");
			if (end !== -1) {
				const block = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				if (block.startsWith(":")) continue;
				const event = /^event: (.*)$/mu.exec(block)?.[1] ?? "message";
				const data = /^data: (.*)$/mu.exec(block)?.[1];
				return { event, data: data === undefined ? undefined : JSON.parse(data) };
			}
			const { value, done } = await reader.read();
			if (done) throw new Error("event stream ended");
			buffer += decoder.decode(value, { stream: true });
		}
	};
	return { next, close: () => controller.abort() };
}

function checkSubagentTrace(snapshot: TraceSnapshot) {
	const main = snapshot.agents.find((agent) => agent.kind === "main");
	const child = snapshot.agents.find((agent) => agent.kind === "subagent");
	assert.ok(main, "main has a row");
	assert.ok(child, "the subagent has a row");
	assert.equal(child.parent, main.id, "the subagent hangs off main");
	assert.equal(child.status, "done", "a foreground subagent that answered is done");
	const callSpan = snapshot.spans.find((span) => span.label === "subagent");
	assert.ok(callSpan, "the subagent call is a span");
	assert.equal(callSpan.agent, main.id);
	assert.equal(callSpan.kind, "agent");
	assert.equal(callSpan.child, child.id, "the call points at the conversation it made");
	assert.equal(callSpan.status, "done");
	assert.ok(callSpan.end !== undefined && callSpan.end >= callSpan.start);
	assert.ok(callSpan.parent !== undefined, "the call belongs to the generation that asked for it");
	assert.ok(snapshot.spans.some((span) => span.kind === "model" && span.agent === child.id), "the child's model request is a span");
	assert.ok(snapshot.links.some((link) => link.kind === "spawn" && link.from === main.id && link.to === child.id));
	assert.ok(snapshot.links.some((link) => link.kind === "return" && link.from === child.id && link.to === main.id));
	assert.ok(snapshot.marks.some((mark) => mark.agent === main.id && mark.type === "user" && mark.label === "go"));
	return { main, child, callSpan };
}

test("a session with main and a subagent traces both rows, the edge, the call's span and the entries", async () => {
	const s = await session({
		main: [call("subagent", { task: "count the files" }), fauxAssistantMessage("all done")],
		child: [fauxAssistantMessage("there are 3")],
	});
	try {
		assert.equal((await s.ask("go")).status, "done");
		const model = new TraceModel({ id: "trace", directory: s.directory, inProcess: true });
		await model.refresh(s.harness);
		const snapshot = model.snapshot();
		const { main, child, callSpan } = checkSubagentTrace(snapshot);
		assert.equal(snapshot.status, "idle");
		const entries = model.entries(main.conversationId!);
		const types = entries.map((entry) => entry.type);
		assert.ok(types.includes("user") && types.includes("assistant") && types.includes("toolResult"), types.join(","));
		const asking = entries.find((entry) => entry.id === callSpan.entry);
		assert.equal(asking?.calls?.[0]?.name, "subagent");
		assert.match(asking?.calls?.[0]?.args ?? "", /task: count the files/u);
		assert.equal(entries.find((entry) => entry.id === callSpan.result)?.tool, "subagent");
		assert.ok(entries.every((entry) => entry.time !== undefined), "every entry has a time");
		assert.ok(model.entries(child.conversationId!).some((entry) => entry.type === "assistant" && entry.text === "there are 3"));
		// A refresh with nothing new reads nothing new.
		await model.refresh(s.harness);
		assert.equal(model.entries(main.conversationId!).length, entries.length);
		assert.equal(model.entries(main.conversationId!, entries.at(-2)!.id).length, 1);
	} finally {
		await s.harness.close(context);
	}
});

test("the server wants its token, serves the snapshot and entries, and pushes an update as the session moves", async () => {
	const s = await session({
		main: [call("subagent", { task: "count the files" }), fauxAssistantMessage("all done"), fauxAssistantMessage("second answer")],
		child: [fauxAssistantMessage("there are 3")],
	});
	const server = await startTraceServer({ directory: s.directory, backend: liveBackend(s.harness), pollMs: 50 });
	const stream: { close(): void }[] = [];
	try {
		assert.equal((await s.ask("go")).status, "done");
		const url = new URL(server.url);
		const token = url.searchParams.get("token")!;
		assert.ok(token.length >= 20);
		const base = `${url.origin}`;
		assert.equal((await fetch(`${base}/api/snapshot`)).status, 403, "no token");
		assert.equal((await fetch(`${base}/api/snapshot?token=wrong`)).status, 403, "a wrong token");
		assert.equal((await fetch(`${base}/?token=${token.slice(1)}`)).status, 403, "a token one character short");
		const page = await fetch(server.url);
		assert.equal(page.status, 200);
		assert.match(await page.text(), /<canvas id="timeline">/u);

		const snapshot = (await (await fetch(`${base}/api/snapshot?token=${token}`)).json()) as TraceSnapshot;
		const { main, callSpan } = checkSubagentTrace(snapshot);
		assert.equal(snapshot.session.inProcess, true);
		assert.equal(snapshot.session.held, true);
		const entries = (await (await fetch(`${base}/api/entries?conv=${main.conversationId}&token=${token}`)).json()) as { id: number }[];
		assert.ok(entries.length >= 4);
		const full = (await (await fetch(`${base}/api/entry?id=${callSpan.result}&token=${token}`)).json()) as { type: string; tool: string };
		assert.equal(full.type, "toolResult");
		assert.equal(full.tool, "subagent");
		assert.equal((await fetch(`${base}/api/entry?id=999999&token=${token}`)).status, 404);

		const sse = await events(`${base}/api/events?token=${token}`);
		stream.push(sse);
		const first = await sse.next();
		assert.equal(first.event, "snapshot");
		const known = new Set((first.data as TraceSnapshot).spans.map((span) => span.id));
		assert.equal((await s.ask("again")).status, "done");
		// Updates carry only the spans that changed; the new turn's generation is one of them.
		let update: TraceSnapshot | undefined;
		while (update === undefined) {
			const next = await sse.next();
			if (next.event !== "update") continue;
			const data = next.data as TraceSnapshot;
			if (data.spans.some((span) => !known.has(span.id) && span.kind === "model" && span.status === "done")) update = data;
		}
		assert.ok(update.spans.length < (first.data as TraceSnapshot).spans.length + 3, "an update is a delta");
		assert.ok(update.marks.some((mark) => mark.label === "again"));
	} finally {
		for (const each of stream) each.close();
		await server.close();
		await s.harness.close(context);
	}
});

test("a closed session is traced read-only from its database, with nothing running", async () => {
	const s = await session({
		main: [call("subagent", { task: "count the files" }), fauxAssistantMessage("all done")],
		child: [fauxAssistantMessage("there are 3")],
	});
	assert.equal((await s.ask("go")).status, "done");
	await s.harness.close(context);
	const server = await startTraceServer({ directory: s.directory, backend: fileBackend(s.directory) });
	try {
		const snapshot = (await (await fetch(server.url.replace("/?", "/api/snapshot?"))).json()) as TraceSnapshot;
		checkSubagentTrace(snapshot);
		assert.equal(snapshot.session.held, false, "no process holds it");
		assert.equal(snapshot.session.inProcess, false);
		assert.equal(snapshot.status, "closed");
	} finally {
		await server.close();
	}
});

test("tool arguments read as written", () => {
	assert.equal(formatArgs({ command: "ls\npwd", timeout: 5 }), "command:\nls\npwd\ntimeout: 5");
	assert.equal(formatArgs({ path: "a.txt" }), "path: a.txt");
	assert.equal(formatArgs([1, 2]), "[\n  1,\n  2\n]");
});
