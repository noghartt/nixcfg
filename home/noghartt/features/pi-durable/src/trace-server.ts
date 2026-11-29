// The trace viewer's local web server (docs/pi-durable.md, Trace): the page, the session's trace as JSON, and its
// changes as Server-Sent Events. Bound to 127.0.0.1 on a random port, and every request needs the random token in the
// URL, since any local process (or a page in the browser) could otherwise read the transcripts.

import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, join } from "node:path";
import type { Harness } from "@earendil-works/pi-durable";
import { withSession } from "./messaging.ts";
import { isSessionOpen, readMeta } from "./sessions.ts";
import { TraceModel, type TraceSnapshot, type TraceSpan } from "./trace.ts";
import { fullEntry } from "./trace-entries.ts";

/** How the server reaches the session: the Harness of the process that runs it, or its database read-only. */
export interface TraceBackend {
	readonly inProcess: boolean;
	read<T>(fn: (harness: Harness) => Promise<T>): Promise<T>;
	/** Whether a process holds the session, so what it shows as running is running. */
	held(): Promise<boolean>;
}

export function liveBackend(harness: Harness): TraceBackend {
	return { inProcess: true, read: (fn) => fn(harness), held: async () => true };
}

/**
 * Each read opens the database afresh, read-only: another process may hold the session and write to it, and a fresh
 * Harness sees its newest commits.
 */
export function fileBackend(directory: string): TraceBackend {
	return { inProcess: false, read: (fn) => withSession(directory, fn), held: () => isSessionOpen(directory) };
}

export interface TraceServer {
	readonly url: string;
	/** Read what changed now, instead of at the next poll. */
	refresh(): Promise<void>;
	close(): Promise<void>;
}

export interface TraceServerOptions {
	directory: string;
	backend: TraceBackend;
	/** How often to look for changes; a poll whose database files did not change reads nothing. */
	pollMs?: number;
	port?: number;
}

const PAGE = new URL("./trace.html", import.meta.url);
/** Even with an unchanged database, whether a process holds the session is looked at this often. */
const HELD_CHECK_MS = 5_000;
const HEARTBEAT_MS = 15_000;

/** The database files' sizes and times: any commit, by any process, changes one of them. */
export async function fingerprint(directory: string): Promise<string> {
	const parts: string[] = [];
	for (const file of ["session.sqlite", "session.sqlite-wal", "meta.json"]) {
		const info = await stat(join(directory, file)).catch(() => undefined);
		parts.push(info === undefined ? "-" : `${info.mtimeMs}:${info.size}`);
	}
	return parts.join("|");
}

function sameToken(given: string | null, token: string): boolean {
	if (given === null) return false;
	const left = Buffer.from(given);
	const right = Buffer.from(token);
	return left.length === right.length && timingSafeEqual(left, right);
}

type Update = Omit<TraceSnapshot, "spans" | "posts"> & { spans: TraceSpan[]; posts?: TraceSnapshot["posts"] };

export async function startTraceServer(options: TraceServerOptions): Promise<TraceServer> {
	const { directory, backend } = options;
	const token = randomBytes(18).toString("base64url");
	const page = await readFile(PAGE, "utf-8");
	const meta = await readMeta(directory);
	const model = new TraceModel({
		id: basename(directory),
		directory,
		...(meta.cwd === undefined ? {} : { cwd: meta.cwd }),
		...(meta.name === undefined ? {} : { name: meta.name }),
		...(meta.firstMessage === undefined ? {} : { firstMessage: meta.firstMessage }),
		inProcess: backend.inProcess,
		held: await backend.held(),
	});
	const clients = new Set<ServerResponse>();
	let current: TraceSnapshot | undefined;
	/** What each span looked like when last sent, so an update carries only the spans that changed. */
	let sentSpans = new Map<number, string>();
	let sentPosts = "";
	let seen = "";
	let heldCheckedAt = 0;
	let running: Promise<void> | undefined;
	let again = false;
	let closed = false;

	const send = (client: ServerResponse, event: string, data: unknown): void => {
		client.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	};

	const publish = (snapshot: TraceSnapshot): void => {
		const spans: TraceSpan[] = [];
		const next = new Map<number, string>();
		for (const span of snapshot.spans) {
			const text = JSON.stringify(span);
			next.set(span.id, text);
			if (sentSpans.get(span.id) !== text) spans.push(span);
		}
		const posts = JSON.stringify(snapshot.posts);
		const { spans: _all, posts: _posts, now: _now, ...rest } = snapshot;
		const before = current === undefined ? undefined : (({ spans: _s, posts: _p, now: _n, ...others }) => JSON.stringify(others))(current);
		const changed = spans.length > 0 || posts !== sentPosts || before !== JSON.stringify(rest);
		sentSpans = next;
		current = snapshot;
		if (!changed) return;
		const update: Update = { ...rest, now: snapshot.now, spans, ...(posts === sentPosts ? {} : { posts: snapshot.posts }) };
		sentPosts = posts;
		for (const client of clients) send(client, "update", update);
	};

	const read = async (force: boolean): Promise<void> => {
		const print = await fingerprint(directory);
		let heldChanged = false;
		if (force || Date.now() - heldCheckedAt > HELD_CHECK_MS) {
			heldCheckedAt = Date.now();
			const held = await backend.held();
			heldChanged = held !== model.session.held;
			if (heldChanged) model.setSession({ held });
		}
		if (!force && print === seen && !heldChanged) return;
		seen = print;
		const info = await readMeta(directory);
		model.setSession({
			...(info.name === undefined ? {} : { name: info.name }),
			...(info.cwd === undefined ? {} : { cwd: info.cwd }),
			...(info.firstMessage === undefined ? {} : { firstMessage: info.firstMessage }),
		});
		await backend.read((harness) => model.refresh(harness));
		publish(model.snapshot());
	};

	/** One read at a time; a request for another while one runs makes one more afterwards. */
	const refresh = (force = false): Promise<void> => {
		if (closed) return Promise.resolve();
		if (running !== undefined) {
			again ||= force;
			return running;
		}
		running = read(force)
			.catch((error: unknown) => {
				for (const client of clients) send(client, "problem", { message: error instanceof Error ? error.message : String(error) });
			})
			.finally(() => {
				running = undefined;
				if (again) {
					again = false;
					void refresh(true);
				}
			});
		return running;
	};

	const ensure = async (): Promise<TraceSnapshot> => {
		if (current === undefined) await refresh(true);
		return current ?? model.snapshot();
	};

	const reply = (response: ServerResponse, status: number, body: unknown): void => {
		response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
		response.end(JSON.stringify(body));
	};

	const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		if (!sameToken(url.searchParams.get("token"), token)) {
			response.writeHead(403, { "content-type": "text/plain" });
			response.end("Forbidden: open the URL pi-durable printed, with its token.\n");
			return;
		}
		if (request.method !== "GET") return reply(response, 405, { error: "GET only" });
		switch (url.pathname) {
			case "/":
			case "/index.html":
				response.writeHead(200, {
					"content-type": "text/html; charset=utf-8",
					"cache-control": "no-store",
					"content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:",
					"referrer-policy": "no-referrer",
				});
				response.end(page);
				return;
			case "/api/snapshot":
				return reply(response, 200, { ...(await ensure()), now: Date.now() });
			case "/api/entries": {
				await ensure();
				const conversation = Number(url.searchParams.get("conv"));
				const after = Number(url.searchParams.get("after") ?? 0);
				return reply(response, 200, model.entries(conversation, Number.isFinite(after) ? after : 0));
			}
			case "/api/entry": {
				const id = Number(url.searchParams.get("id"));
				if (!Number.isInteger(id) || id <= 0) return reply(response, 400, { error: "id must be an entry ID" });
				const entry = await backend.read((harness) => fullEntry(harness, id));
				return entry === undefined ? reply(response, 404, { error: `No entry ${id}` }) : reply(response, 200, entry);
			}
			case "/api/events": {
				response.writeHead(200, {
					"content-type": "text/event-stream; charset=utf-8",
					"cache-control": "no-store",
					connection: "keep-alive",
				});
				const snapshot = await ensure();
				send(response, "snapshot", { ...snapshot, now: Date.now() });
				clients.add(response);
				request.on("close", () => clients.delete(response));
				return;
			}
			default:
				return reply(response, 404, { error: "Not found" });
		}
	};

	const server = createServer((request, response) => {
		handle(request, response).catch((error: unknown) => {
			if (!response.headersSent) reply(response, 500, { error: error instanceof Error ? error.message : String(error) });
			else response.end();
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
	});
	// Polled only while a page listens; a request with nobody listening reads then.
	const poll = setInterval(() => {
		if (clients.size > 0) void refresh();
	}, options.pollMs ?? (backend.inProcess ? 1_000 : 1_500));
	const heartbeat = setInterval(() => {
		for (const client of clients) client.write(": ping\n\n");
	}, HEARTBEAT_MS);
	poll.unref();
	heartbeat.unref();
	const port = (server.address() as AddressInfo).port;
	return {
		url: `http://127.0.0.1:${port}/?token=${token}`,
		refresh: () => refresh(true),
		close: async () => {
			closed = true;
			clearInterval(poll);
			clearInterval(heartbeat);
			for (const client of clients) client.end();
			clients.clear();
			await running;
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

/**
 * Open the URL in the desktop's browser. Not over SSH, where it would open on the remote machine (or fail): the URL
 * is shown either way, and works through a forwarded port.
 */
export function openBrowser(url: string): boolean {
	if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return false;
	const command = process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : undefined;
	if (command === undefined) return false;
	try {
		const child = spawn(command, [url], { detached: true, stdio: "ignore" });
		child.on("error", () => {});
		child.unref();
		return true;
	} catch {
		return false;
	}
}
