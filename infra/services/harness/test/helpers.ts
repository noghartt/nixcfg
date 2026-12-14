import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { sessionName } from "../src/router.ts";
import type { SessionDO } from "../src/session.ts";
import type { SessionSnapshot } from "../src/types.ts";

export const SECRET_1 = "test-secret-1";
export const SECRET_2 = "test-secret-2";
export const REPO = "example-org/example-repo";

const encoder = new TextEncoder();

export async function sign(body: string, secret: string): Promise<string> {
	const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
		"sign",
	]);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
	return `sha256=${Array.from(mac, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function pullRequestPayload(options: { number?: number; login?: string; association?: string; author?: string } = {}) {
	const sender = options.login ?? "trusted-dev";
	return {
		action: "opened",
		number: options.number ?? 7,
		pull_request: {
			number: options.number ?? 7,
			title: "Add a feature",
			user: { login: options.author ?? sender },
			author_association: options.association ?? "NONE",
		},
		repository: { full_name: REPO },
		sender: { login: sender },
	};
}

export async function webhook(
	payload: unknown,
	options: { event?: string; delivery?: string; secret?: string | null; signature?: string } = {},
): Promise<Request> {
	const body = JSON.stringify(payload);
	const headers = new Headers({ "Content-Type": "application/json" });
	if (options.event !== undefined || !("event" in options)) headers.set("X-GitHub-Event", options.event ?? "pull_request");
	headers.set("X-GitHub-Delivery", options.delivery ?? crypto.randomUUID());
	const signature = options.signature ?? (options.secret === null ? undefined : await sign(body, options.secret ?? SECRET_1));
	if (signature !== undefined) headers.set("X-Hub-Signature-256", signature);
	return new Request("https://harness.example/hooks/github", { method: "POST", headers, body });
}

export async function bodyHash(payload: unknown): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(payload))));
	return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function sessionFor(routine: string, delivery: string): DurableObjectStub<SessionDO> {
	return env.SESSIONS.get(env.SESSIONS.idFromName(sessionName(routine, delivery)));
}

/** Retry `check` until it returns a value, as Durable's own workerd tests poll an object. */
export async function eventually<T>(check: () => Promise<T | undefined>, attempts = 300): Promise<T> {
	for (let attempt = 0; attempt < attempts; attempt++) {
		const value = await check();
		if (value !== undefined) return value;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("Condition not reached");
}

/** The snapshot once the session answered and went idle. */
export function settled(stub: DurableObjectStub<SessionDO>): Promise<SessionSnapshot> {
	return eventually(async () => {
		const snapshot = (await stub.snapshot()) as SessionSnapshot;
		return snapshot.status === "idle" && snapshot.lastAssistantText !== undefined ? snapshot : undefined;
	});
}

export function inside<R>(stub: DurableObjectStub<SessionDO>, callback: (instance: SessionDO, state: DurableObjectState) => R | Promise<R>) {
	return runInDurableObject(stub, callback);
}
