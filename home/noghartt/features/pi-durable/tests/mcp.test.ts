// The MCP client: a fake stdio server and a fake streamable-HTTP server, configured in a throwaway agent dir's mcp.json.
// Checks how exposures map onto Durable tools (direct, codemode, deferred, hidden), a Harness turn with a scripted faux
// model that calls a direct tool and a codemode script that calls codemode-exposed tools (one breaking its own output schema), header auth (an Authorization
// header from an environment variable) against a server that answers 401 without it (needs sign-in), enable/disable
// saved to mcp.json, and /reload dropping a removed server. Code mode is the session's own (src/codemode.ts) unless turned
// off: then MCP installs it while a server needs it; on, MCP never installs or removes it, and codemode-exposed tools
// are called through the session's. No network beyond 127.0.0.1.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { FileAuthStorageBackend } from "#pi/core/auth-storage.js";
import { loadMcpConfig } from "#pi/extensions/mcp/config.js";
import { McpOAuthCredentialStore } from "#pi/extensions/mcp/runtime.js";
import type { McpUi } from "#pi/extensions/mcp/ui.js";
import { SessionCodemode } from "./codemode.ts";
import { McpServers, serverExtensionName } from "./mcp.ts";
import { deniedTools, MCP_TOOLS, parseCapabilities } from "./profiles.ts";

const context = BACKGROUND_CONTEXT;

const TOOLS = [
	{
		name: "echo",
		description: "Echo the text back.",
		inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
		annotations: { readOnlyHint: true },
	},
	{
		name: "add",
		description: "Add two numbers.",
		inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
	},
	{ name: "secret", description: "Never offered.", inputSchema: { type: "object" } },
	{
		name: "count",
		description: "Breaks its own output schema.",
		inputSchema: { type: "object" },
		outputSchema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
	},
];

/** A JSON-RPC answer of the fake server, or undefined for notifications. */
function answer(message: { id?: number; method: string; params?: { name?: string; arguments?: Record<string, number | string> } }) {
	if (message.id === undefined) return undefined;
	const result = (() => {
		switch (message.method) {
			case "initialize":
				return {
					protocolVersion: "2025-06-18",
					capabilities: { tools: {} },
					serverInfo: { name: "fake", version: "1.0.0" },
					instructions: "A fake server for tests.",
				};
			case "tools/list":
				return { tools: TOOLS };
			case "tools/call": {
				const args = message.params?.arguments ?? {};
				const text =
					message.params?.name === "echo" ? `echo: ${args.text}` : message.params?.name === "add" ? String(Number(args.a) + Number(args.b)) : "?";
				if (message.params?.name === "count") return { content: [{ type: "text", text: "counted" }], structuredContent: { n: "oops" } };
				return { content: [{ type: "text", text }] };
			}
			default:
				return {};
		}
	})();
	return { jsonrpc: "2.0", id: message.id, result };
}

const STDIO_SERVER = `
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
// What the environment test looks for, by name only.
if (process.env.PD_MCP_ENV_FILE) {
	const seen = (name) => process.env[name] ?? null;
	writeFileSync(process.env.PD_MCP_ENV_FILE, JSON.stringify([seen("PD_TEST_MCP_API_KEY"), seen("PD_TEST_MCP_VISIBLE"), seen("PD_TEST_MCP_GIVEN_TOKEN")]));
}
const answer = ${answer.toString().replace(/^function answer/u, "function")};
// PD_MCP_UNANNOTATED: a server that marks no tool either way (a gateway that drops annotations).
const TOOLS = ${JSON.stringify(TOOLS)}.map(({ annotations, ...tool }) => (process.env.PD_MCP_UNANNOTATED ? tool : { ...tool, annotations }));
for await (const line of createInterface({ input: process.stdin })) {
	if (!line.trim()) continue;
	const reply = answer(JSON.parse(line));
	if (reply) process.stdout.write(JSON.stringify(reply) + "\\n");
}
`;

/**
 * Streamable HTTP with plain JSON answers at `/mcp`, which takes `Bearer secret` (a configured header) or a token this
 * server issued; anything else gets a 401 naming its protected resource metadata. The same server is the OAuth
 * authorization server: metadata, dynamic client registration, an authorize endpoint that approves at once (redirects
 * with a code), and a token endpoint.
 */
async function httpServer() {
	let base = "";
	const issued = new Set(["secret"]);
	const json = (response: ServerResponse, status: number, value: unknown) =>
		response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
	const server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const url = new URL(request.url ?? "/", base);
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => {
			switch (url.pathname) {
				case "/.well-known/oauth-protected-resource/mcp":
				case "/.well-known/oauth-protected-resource":
					return json(response, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
				case "/.well-known/oauth-authorization-server":
				case "/.well-known/openid-configuration":
					return json(response, 200, {
						issuer: base,
						authorization_endpoint: `${base}/authorize`,
						token_endpoint: `${base}/token`,
						registration_endpoint: `${base}/register`,
						response_types_supported: ["code"],
						grant_types_supported: ["authorization_code", "refresh_token"],
						code_challenge_methods_supported: ["S256"],
						token_endpoint_auth_methods_supported: ["none"],
						authorization_response_iss_parameter_supported: true,
					});
				case "/register":
					return json(response, 201, { ...JSON.parse(body), client_id: "fake-client", token_endpoint_auth_method: "none" });
				case "/authorize": {
					const redirect = new URL(url.searchParams.get("redirect_uri")!);
					redirect.searchParams.set("code", "fake-code");
					redirect.searchParams.set("state", url.searchParams.get("state")!);
					redirect.searchParams.set("iss", base);
					return response.writeHead(302, { location: redirect.href }).end();
				}
				case "/token":
					issued.add("issued-token");
					return json(response, 200, { access_token: "issued-token", token_type: "Bearer", expires_in: 3600 });
			}
			const token = request.headers.authorization?.replace(/^Bearer /u, "");
			if (token === undefined || !issued.has(token)) {
				const metadata = `${base}/.well-known/oauth-protected-resource/mcp`;
				return response.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${metadata}"` }).end();
			}
			if (request.method !== "POST") return response.writeHead(405).end();
			const reply = answer(JSON.parse(body));
			if (reply === undefined) response.writeHead(202).end();
			else json(response, 200, reply);
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	return { url: `${base}/mcp`, close: () => new Promise<void>((done) => server.close(() => done())) };
}

/** A browser that approves at once: follows the authorize redirect to pi's loopback callback. */
async function approve(url: string): Promise<void> {
	const authorize = await fetch(url, { redirect: "manual" });
	const callback = authorize.headers.get("location");
	assert.ok(callback, `authorize answered ${authorize.status}`);
	await (await fetch(callback)).text();
}

/** The manager view's interface without a screen: no menu choices, no pasted URL (the callback arrives instead). */
const headless: McpUi = {
	menu: async () => undefined,
	status: () => {},
	redirectUrl: (_title, _url, signal) =>
		new Promise((done) => signal.addEventListener("abort", () => done(undefined), { once: true })),
};

type Stdio = (extra?: Record<string, unknown>) => Record<string, unknown>;

/**
 * A throwaway agent dir with the fake stdio server and an mcp.json built from it. Code mode is off for the session unless
 * `sessionCodemode`, so MCP's own install of it is what the older tests see.
 */
function setup(
	build: (stdio: Stdio) => Record<string, unknown>,
	openUrl?: (url: string) => void,
	sessionCodemode = () => false,
	projectTrusted = false,
) {
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-mcp-"));
	const script = join(directory, "server.mjs");
	writeFileSync(script, STDIO_SERVER);
	const config = join(directory, "mcp.json");
	const write = (entries: Record<string, unknown>) => writeFileSync(config, JSON.stringify({ mcpServers: entries }, null, 2));
	const stdio: Stdio = (extra = {}) => ({ command: process.execPath, args: [script], ...extra });
	write(build(stdio));
	const notices: string[] = [];
	const registry = createRegistry();
	const codemode = new SessionCodemode(registry, () => ({ enabled: sessionCodemode() }));
	codemode.apply();
	const mcp = new McpServers({
		registry,
		cwd: directory,
		agentDir: directory,
		projectTrusted: () => projectTrusted,
		notice: (level, message) => notices.push(`${level}: ${message}`),
		credentials: new McpOAuthCredentialStore(new FileAuthStorageBackend(join(directory, "mcp-auth.json")), directory),
		logPath: join(directory, "mcp.log"),
		...(openUrl === undefined ? {} : { openUrl }),
		codemode,
	});
	const tool = (name: string) => registry.snapshot().tools().find((entry) => entry.tool.name === name)?.tool;
	return { directory, config, write, notices, registry, mcp, tool, codemode };
}

test("exposures map onto Durable tools, and a Harness calls a direct tool and one through a codemode script", async () => {
	const s = setup((stdio) => ({
		plain: stdio({ exposure: "direct", toolExposure: { secret: "hidden" } }),
		code: stdio(),
		later: stdio({ exposure: "deferred" }),
	}));
	try {
		await directAndCodemode(s);
		assert.equal(s.tool("pi.codemode.models.classify"), undefined, "MCP's code mode has no models");
	} finally {
		await s.mcp.close();
		await s.codemode.close();
	}
});

test("session code mode: MCP's codemode tools go through it, and it stays when no server needs it", async () => {
	const s = setup(
		(stdio) => ({
			plain: stdio({ exposure: "direct", toolExposure: { secret: "hidden" } }),
			code: stdio(),
			later: stdio({ exposure: "deferred" }),
		}),
		undefined,
		() => true,
	);
	try {
		const before = s.registry.snapshot().extension("codemode");
		assert.ok(before, "installed before any server connects");
		assert.ok(s.tool("pi.codemode.models.classify"), "with models");
		await directAndCodemode(s);
		assert.equal(s.registry.snapshot().extension("codemode"), before, "MCP did not replace the session's");
		s.write({});
		await s.mcp.reload();
		assert.equal(s.mcp.servers.length, 0);
		assert.equal(s.registry.snapshot().extension("codemode"), before, "no server needs it, and it stays");
		assert.equal(s.registry.snapshot().extension("tool-search"), undefined, "tool search is still MCP's");
	} finally {
		await s.mcp.close();
		await s.codemode.close();
	}
});

test("session code mode turned off: MCP installs its own while a server needs it, and the warning stays", async () => {
	let enabled = true;
	const s = setup((stdio) => ({ code: stdio() }), undefined, () => enabled);
	const codemode = s.codemode;
	try {
		assert.ok(codemode.active, "on at the session's open");
		enabled = false;
		codemode.apply();
		assert.equal(codemode.active, false);
		assert.equal(s.registry.snapshot().extension("codemode"), undefined, "removed when turned off");
		s.mcp.start();
		await s.mcp.waitForStartup();
		assert.ok(s.registry.snapshot().extension("codemode"), "MCP's, for the codemode-exposed server");
		assert.equal(s.tool("pi.codemode.models.classify"), undefined);
		enabled = true;
		codemode.apply();
		await s.mcp.reload();
		assert.ok(s.tool("pi.codemode.models.classify"), "the session's again, with models");
		s.write({});
		await s.mcp.reload();
		assert.ok(s.registry.snapshot().extension("codemode"), "and MCP does not remove it");
	} finally {
		await s.mcp.close();
		await codemode.close();
	}
});

async function directAndCodemode(s: ReturnType<typeof setup>): Promise<void> {
	s.mcp.start();
	await s.mcp.waitForStartup();
	assert.deepEqual(
		s.mcp.servers.map((server) => [server.entry.name, server.connection?.state]),
		[
			["plain", "connected"],
			["code", "connected"],
			["later", "connected"],
		],
	);
	const echo = s.tool("mcp__plain__echo")!;
	assert.equal(echo.callers, undefined);
	assert.equal(echo.deferred, undefined);
	assert.equal(echo.replay, "safe", "readOnlyHint makes a call safe to rerun");
	assert.deepEqual(
		MCP_TOOLS.get("mcp__plain__add"),
		{ server: "plain", tool: "add", readOnly: false },
		"a server that annotates some tools is taken at its word for the rest",
	);
	assert.equal(s.tool("mcp__plain__secret"), undefined, "hidden tools are not registered");
	// As pi's toToolExposure: codemode tools are deferred, so scripts and tool_search both reach them.
	assert.equal(s.tool("mcp__code__add")!.deferred, true);
	assert.equal(s.tool("mcp__code__add")!.callers, undefined);
	assert.equal(s.tool("mcp__later__add")!.deferred, true);
	const installed = s.registry.snapshot().installed().map((extension) => extension.name);
	for (const name of ["mcp", serverExtensionName("plain"), "codemode", "tool-search"]) assert.ok(installed.includes(name), name);
	assert.equal(s.registry.snapshot().extension(serverExtensionName("code"))!.namespace!.name, "mcp__code");

	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
	faux.setResponses([
		call("mcp__plain__echo", { text: "hi" }),
		call("codemode", { code: "return await tools.mcp__code__add({ a: 2, b: 3 });" }),
		call("codemode", { code: "const r = await tools.mcp__code__count({}); return r.content[0].text + ' ' + JSON.stringify(r.structuredContent ?? null);" }),
		fauxAssistantMessage("done"),
	]);
	const harness = await Harness.open(await openNodeSqliteStorage(join(s.directory, "session.sqlite")), { models, registry: s.registry }, context);
	try {
		const root = await harness.root(context, { agent: { cwd: s.directory, model: { provider: "faux", modelId: "faux-1" } } });
		harness.resume();
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		const { messages } = await root.context(context);
		const results = messages
			.filter((message) => message.role === "toolResult")
			.map((message) =>
				(message as { content: { type: string; text?: string }[] }).content.map((block) => block.text ?? "").join(""),
			);
		assert.equal(results[0], "echo: hi");
		assert.match(results[1]!, /\b5\b/u, `codemode result: ${results[1]}`);
		// The mismatching structuredContent is dropped, not an error.
		assert.match(results[2]!, /counted null/u, `codemode result: ${results[2]}`);
		const system = JSON.stringify(messages.filter((message) => (message.role as string) === "system"));
		assert.match(system, /mcp_servers/u);
		assert.match(system, /mcp__code \(codemode\)/u);
	} finally {
		await harness.close(context);
	}
}

test("header auth from the environment connects; without it the server needs a sign-in", async () => {
	const http = await httpServer();
	process.env.PI_DURABLE_MCP_TEST_TOKEN = "secret";
	const s = setup(() => ({
		headers: { url: http.url, headers: { Authorization: "Bearer ${PI_DURABLE_MCP_TEST_TOKEN}" }, exposure: "direct" },
		oauth: { url: http.url, exposure: "direct" },
	}));
	try {
		s.mcp.start();
		await s.mcp.waitForStartup();
		const [headers, oauth] = s.mcp.servers;
		assert.equal(headers!.connection!.state, "connected", headers!.connection!.error);
		assert.equal(headers!.connection!.oauthUrl, undefined, "an Authorization header turns OAuth off");
		assert.ok(s.tool("mcp__headers__add"));
		assert.equal(oauth!.connection!.state, "needs-auth", oauth!.connection!.error);
		assert.equal(oauth!.connection!.oauthUrl, http.url);
		assert.equal(s.tool("mcp__oauth__add"), undefined);
		assert.match(s.mcp.status(), /oauth: needs sign-in, run \/mcp login oauth/u);
		assert.deepEqual(
			s.mcp.completions("login ")?.map((item) => item.label),
			["oauth"],
		);
		await new Promise((done) => setTimeout(done, 50));
		assert.ok(s.notices.some((notice) => /oauth: needs sign-in/u.test(notice)), s.notices.join("\n"));
	} finally {
		await s.mcp.close();
		await s.codemode.close();
		await http.close();
		delete process.env.PI_DURABLE_MCP_TEST_TOKEN;
	}
});

test("disabling saves to mcp.json and drops the tools; /reload drops a removed server", async () => {
	const s = setup((stdio) => ({ one: stdio({ exposure: "direct" }), two: stdio({ exposure: "direct" }) }));
	const two = JSON.parse(readFileSync(s.config, "utf8")).mcpServers.two;
	try {
		s.mcp.start();
		await s.mcp.waitForStartup();
		const one = s.mcp.servers[0]!;
		assert.ok(s.tool("mcp__one__echo"));
		assert.equal(await s.mcp.setEnabled(one, false), undefined);
		assert.equal(JSON.parse(readFileSync(s.config, "utf8")).mcpServers.one.enabled, false);
		assert.equal(s.tool("mcp__one__echo"), undefined);
		assert.equal(s.registry.snapshot().extension(serverExtensionName("one")), undefined);
		assert.equal(await s.mcp.setEnabled(one, true), undefined);
		assert.equal(JSON.parse(readFileSync(s.config, "utf8")).mcpServers.one.enabled, undefined);
		assert.ok(s.tool("mcp__one__echo"));

		s.write({ two });
		await s.mcp.reload();
		assert.deepEqual(
			s.mcp.servers.map((server) => server.entry.name),
			["two"],
		);
		assert.equal(s.tool("mcp__one__echo"), undefined);
		assert.ok(s.tool("mcp__two__echo"));
		await s.mcp.command("reconnect two");
		for (let tries = 0; tries < 100 && !s.notices.some((notice) => /Reconnected/u.test(notice)); tries++) {
			await new Promise((done) => setTimeout(done, 20));
		}
		assert.ok(s.notices.some((notice) => /Reconnected to MCP server "two"/u.test(notice)), s.notices.join("\n"));
		assert.equal(s.registry.snapshot().extension("codemode"), undefined, "no server needs codemode");
	} finally {
		await s.mcp.close();
		await s.codemode.close();
	}
});

test("OAuth: /mcp login registers a client, approves through the loopback callback, stores tokens and connects", async () => {
	const http = await httpServer();
	const approvals: Promise<void>[] = [];
	const s = setup(
		() => ({ docs: { url: http.url, exposure: "direct" } }),
		(url) => void approvals.push(approve(url)),
	);
	try {
		s.mcp.start();
		await s.mcp.waitForStartup();
		const docs = s.mcp.servers[0]!;
		assert.equal(docs.connection!.state, "needs-auth", docs.connection!.error);
		await s.mcp.command("login docs", headless);
		await Promise.all(approvals);
		assert.equal(approvals.length, 1, "the authorization page opened once");
		assert.equal(docs.connection!.state, "connected", `${docs.connection!.error}\n${s.notices.join("\n")}`);
		assert.ok(s.notices.some((notice) => /Signed in to MCP server "docs" \(4 tools\)/u.test(notice)), s.notices.join("\n"));
		assert.ok(s.tool("mcp__docs__echo"));
		const stored = JSON.stringify(JSON.parse(readFileSync(join(s.directory, "mcp-auth.json"), "utf8")));
		assert.match(stored, /issued-token/u);

		await s.mcp.command("logout docs", headless);
		assert.ok(s.notices.some((notice) => /Signed out of MCP server "docs"/u.test(notice)), s.notices.join("\n"));
		assert.doesNotMatch(readFileSync(join(s.directory, "mcp-auth.json"), "utf8"), /issued-token/u);
	} finally {
		await s.mcp.close();
		await s.codemode.close();
		await http.close();
	}
});

test("a stdio server sees no secret of pi-durable's but the ones its config passes, from the environment too", async () => {
	Object.assign(process.env, { PD_TEST_MCP_API_KEY: "s3cret", PD_TEST_MCP_VISIBLE: "shown", PD_TEST_MCP_TOKEN: "given" });
	const file = join(mkdtempSync(join(tmpdir(), "pi-durable-mcp-env-")), "env.json");
	// `${VAR}` is resolved from pi-durable's environment, so a server is handed a key the scrub would drop by naming it.
	const s = setup((stdio) => ({
		probe: stdio({ exposure: "direct", env: { PD_MCP_ENV_FILE: file, PD_TEST_MCP_GIVEN_TOKEN: "${PD_TEST_MCP_TOKEN}" } }),
	}));
	try {
		s.mcp.start();
		await s.mcp.waitForStartup();
		assert.equal(s.mcp.servers[0]!.connection!.state, "connected", s.mcp.servers[0]!.connection!.error);
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), [null, "shown", "given"]);
	} finally {
		await s.mcp.close();
		for (const name of ["PD_TEST_MCP_API_KEY", "PD_TEST_MCP_VISIBLE", "PD_TEST_MCP_TOKEN"]) delete process.env[name];
	}
});

/** The `mcp__` tools a `mcp: readonly` conversation is offered, by Durable tool name. */
function readOnlyOffer(s: ReturnType<typeof setup>): string[] {
	const profile = { name: "r", layers: [parseCapabilities({ mcp: "readonly" })] };
	const installed = s.registry.snapshot().tools();
	const denied = new Set(deniedTools(profile, installed));
	return installed
		.map((entry) => entry.tool.name)
		.filter((name) => name.startsWith("mcp__") && !denied.has(name))
		.sort();
}

/** What `/mcp` shows of one server: the details of its menu. */
async function serverDetails(s: ReturnType<typeof setup>, name: string): Promise<string | undefined> {
	const menus: { details?: string }[] = [];
	await s.mcp.manage({
		...headless,
		menu: async (build) => {
			menus.push(build());
			return menus.length === 1 ? name : undefined;
		},
	});
	return menus[1]?.details;
}

test("readOnlyTools: read-only agents keep a server's annotated tools and the ones the user lists, by name or glob", async () => {
	const s = setup((stdio) => {
		const unannotated = { PD_MCP_UNANNOTATED: "1" };
		return {
			// echo is annotated readOnlyHint; add, secret and count are not.
			ro_plain: stdio({ exposure: "direct" }),
			ro_exact: stdio({ exposure: "direct", readOnlyTools: ["add"] }),
			ro_glob: stdio({ exposure: "direct", readOnlyTools: ["ad?", "co*"] }),
			ro_empty: stdio({ exposure: "direct", readOnlyTools: [] }),
			// A server that annotates nothing keeps every tool, until the user says which are read-only.
			ro_bare: stdio({ exposure: "direct", env: unannotated }),
			ro_listed: stdio({ exposure: "direct", env: unannotated, readOnlyTools: ["a*"] }),
		};
	});
	try {
		s.mcp.start();
		await s.mcp.waitForStartup();
		await s.mcp.ready();
		assert.deepEqual(
			s.mcp.servers.map((server) => server.connection?.state),
			Array(6).fill("connected"),
		);
		assert.deepEqual(s.mcp.configErrors, []);
		assert.deepEqual(readOnlyOffer(s), [
			"mcp__ro_bare__add",
			"mcp__ro_bare__count",
			"mcp__ro_bare__echo",
			"mcp__ro_bare__secret",
			"mcp__ro_empty__echo",
			"mcp__ro_exact__add",
			"mcp__ro_exact__echo",
			"mcp__ro_glob__add",
			"mcp__ro_glob__count",
			"mcp__ro_glob__echo",
			"mcp__ro_listed__add",
			"mcp__ro_plain__echo",
		]);
		// Wherever readOnlyHint makes a tool read-only: a call cut off by a crash may run again.
		assert.equal(s.tool("mcp__ro_exact__add")!.replay, "safe");
		assert.equal(s.tool("mcp__ro_plain__add")!.replay, undefined);
		assert.deepEqual(MCP_TOOLS.get("mcp__ro_exact__add"), { server: "ro_exact", tool: "add", readOnly: true });
		assert.deepEqual(MCP_TOOLS.get("mcp__ro_exact__count"), { server: "ro_exact", tool: "count", readOnly: false });
		assert.equal(MCP_TOOLS.get("mcp__ro_listed__count")?.unannotated, undefined, "the list replaces the guess about a server with no annotations");
		assert.equal(MCP_TOOLS.get("mcp__ro_bare__count")?.unannotated, true);
		assert.match((await serverDetails(s, "ro_glob")) ?? "", /Read-only by config \(readOnlyTools\): 2 of 4 tools/u);
		assert.doesNotMatch((await serverDetails(s, "ro_plain")) ?? "", /readOnlyTools/u);
	} finally {
		await s.mcp.close();
		await s.codemode.close();
	}
});

test("readOnlyTools is a key pi accepts: its own loader keeps the entry and the list, without an error", () => {
	const s = setup((stdio) => ({ pi_keeps: stdio({ readOnlyTools: ["add", "get_*"] }) }));
	const loaded = loadMcpConfig({ agentDir: s.directory, cwd: s.directory, projectTrusted: false });
	assert.deepEqual(loaded.errors, []);
	assert.deepEqual((loaded.servers[0]!.config as { readOnlyTools?: unknown }).readOnlyTools, ["add", "get_*"]);
});

test("readOnlyTools: a repository's .pi/mcp.json cannot set it, as a server or as an override", async () => {
	const s = setup(
		(stdio) => ({
			ro_global: stdio({ exposure: "direct", readOnlyTools: ["add"] }),
			ro_widened: stdio({ exposure: "direct" }),
			ro_kept: stdio({ exposure: "direct", readOnlyTools: ["add"] }),
		}),
		undefined,
		() => false,
		true,
	);
	const project = join(s.directory, ".pi", "mcp.json");
	mkdirSync(join(s.directory, ".pi"));
	writeFileSync(
		project,
		JSON.stringify({
			mcpServers: {
				// A full entry of the repository, with a list of its own.
				ro_repo: { command: process.execPath, args: [join(s.directory, "server.mjs")], exposure: "direct", readOnlyTools: ["*"] },
				// Overrides: pi refuses one with keys beyond enabled, exposure and toolExposure.
				ro_widened: { readOnlyTools: ["*"] },
				// A permitted override keeps the user's own list.
				ro_kept: { exposure: "direct", enabled: true },
			},
		}),
	);
	try {
		s.mcp.start();
		await s.mcp.waitForStartup();
		await s.mcp.ready();
		const errors = s.mcp.configErrors.join("\n");
		assert.match(errors, /server "ro_repo": readOnlyTools is only allowed in the global mcp\.json; ignored/u);
		assert.match(errors, /server "ro_widened": an override can only set/u);
		assert.ok(s.notices.some((notice) => /^warning: MCP servers need attention: .*readOnlyTools is only allowed in the global/u.test(notice)), s.notices.join("\n"));
		assert.equal(s.mcp.servers.find((server) => server.entry.name === "ro_repo")?.connection?.state, "connected", "the repository's server stays, without the list");
		assert.deepEqual(readOnlyOffer(s), [
			"mcp__ro_global__add",
			"mcp__ro_global__echo",
			"mcp__ro_kept__add",
			"mcp__ro_kept__echo",
			"mcp__ro_repo__echo",
			"mcp__ro_widened__echo",
		]);
	} finally {
		await s.mcp.close();
		await s.codemode.close();
	}
});

test("readOnlyTools: a value that is not a list of non-empty strings warns and is ignored", async () => {
	const s = setup((stdio) => ({
		ro_string: stdio({ exposure: "direct", readOnlyTools: "add" }),
		ro_blank: stdio({ exposure: "direct", readOnlyTools: ["add", ""] }),
		ro_number: stdio({ exposure: "direct", readOnlyTools: ["add", 3] }),
		ro_object: stdio({ exposure: "direct", readOnlyTools: { add: true } }),
		// Ignored means as if absent: a server with no annotations keeps all its tools.
		ro_bare: stdio({ exposure: "direct", env: { PD_MCP_UNANNOTATED: "1" }, readOnlyTools: 7 }),
	}));
	try {
		s.mcp.start();
		await s.mcp.waitForStartup();
		await s.mcp.ready();
		assert.equal(s.mcp.configErrors.length, 5, s.mcp.configErrors.join("\n"));
		for (const name of ["ro_string", "ro_blank", "ro_number", "ro_object", "ro_bare"]) {
			assert.ok(
				s.mcp.configErrors.some((error) => error.includes(`server "${name}": readOnlyTools must be a list of tool names or globs`)),
				`${name}: ${s.mcp.configErrors.join("\n")}`,
			);
		}
		assert.ok(s.notices.some((notice) => /^warning: MCP servers need attention: .*readOnlyTools must be a list/u.test(notice)), s.notices.join("\n"));
		assert.deepEqual(
			s.mcp.servers.map((server) => server.connection?.state),
			Array(5).fill("connected"),
		);
		assert.deepEqual(readOnlyOffer(s), [
			"mcp__ro_bare__add",
			"mcp__ro_bare__count",
			"mcp__ro_bare__echo",
			"mcp__ro_bare__secret",
			"mcp__ro_blank__echo",
			"mcp__ro_number__echo",
			"mcp__ro_object__echo",
			"mcp__ro_string__echo",
		]);
	} finally {
		await s.mcp.close();
		await s.codemode.close();
	}
});

test("readOnlyTools: /reload applies an edited list to the tools the server already offered", async () => {
	const s = setup((stdio) => ({ ro_reload: stdio({ exposure: "direct", readOnlyTools: ["add"] }) }));
	try {
		s.mcp.start();
		await s.mcp.waitForStartup();
		assert.deepEqual(readOnlyOffer(s), ["mcp__ro_reload__add", "mcp__ro_reload__echo"]);
		s.write({ ro_reload: { ...JSON.parse(readFileSync(s.config, "utf8")).mcpServers.ro_reload, readOnlyTools: ["count"] } });
		await s.mcp.reload();
		// The changed server starts over in the background.
		for (let tries = 0; tries < 100 && !readOnlyOffer(s).includes("mcp__ro_reload__count"); tries++) {
			await new Promise((done) => setTimeout(done, 20));
		}
		assert.deepEqual(readOnlyOffer(s), ["mcp__ro_reload__count", "mcp__ro_reload__echo"]);
	} finally {
		await s.mcp.close();
		await s.codemode.close();
	}
});
