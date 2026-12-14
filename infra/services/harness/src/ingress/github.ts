import type { Env } from "../env.ts";
import { listenedTypes, ROUTINES, type Routine } from "../routines.ts";
import type { TriggerEvent } from "../types.ts";

// GitHub's own cap is 25 MB, but the events routines listen to are far smaller, and a Queue message holds 128 KB.
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

// Under the 128 KB message limit with room for the envelope.
export const MAX_EVENT_BYTES = 120 * 1024;

const encoder = new TextEncoder();

async function sha256Hex(body: Uint8Array): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
	return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

class TooLarge extends Error {}

/** The body, read up to `cap` bytes: a missing or lying `Content-Length` cannot make the Worker buffer more. */
async function readCapped(request: Request, cap: number): Promise<Uint8Array> {
	if (request.body === null) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = request.body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > cap) {
			await reader.cancel();
			throw new TooLarge();
		}
		chunks.push(value);
	}
	const body = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}

function hexBytes(hex: string): Uint8Array | undefined {
	if (!/^[0-9a-f]{64}$/i.test(hex)) return undefined;
	const bytes = new Uint8Array(32);
	for (let i = 0; i < 32; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return bytes;
}

/** Whether `signature` (`sha256=<hex>`) is the HMAC of `body` under one of the secrets; `verify` compares in constant time. */
export async function verifySignature(body: Uint8Array, signature: string | null, secrets: readonly string[]): Promise<boolean> {
	if (signature === null || !signature.startsWith("sha256=")) return false;
	const expected = hexBytes(signature.slice("sha256=".length));
	if (expected === undefined) return false;
	let valid = false;
	// Every secret is tried, so the time taken does not tell which one matched.
	for (const secret of secrets) {
		const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
			"verify",
		]);
		if (await crypto.subtle.verify("HMAC", key, expected, body)) valid = true;
	}
	return valid;
}

export function webhookSecrets(env: Env): string[] {
	const secrets = (env.GITHUB_WEBHOOK_SECRETS ?? "")
		.split(",")
		.map((secret) => secret.trim())
		.filter((secret) => secret !== "");
	// More than two means a rotation was never finished; refusing keeps stale secrets from piling up.
	if (secrets.length === 0 || secrets.length > 2) throw new Error("GITHUB_WEBHOOK_SECRETS must hold one or two secrets");
	return secrets;
}

function maxBodyBytes(env: Env): number {
	const configured = Number(env.MAX_BODY_BYTES);
	return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_BODY_BYTES;
}

const status = (code: number, text?: string) => new Response(text ?? null, { status: code });

export async function handleGithubWebhook(
	request: Request,
	env: Env,
	routines: readonly Routine[] = ROUTINES,
): Promise<Response> {
	const cap = maxBodyBytes(env);
	const length = request.headers.get("Content-Length");
	if (length !== null && Number(length) > cap) return status(413);
	const signature = request.headers.get("X-Hub-Signature-256");
	if (signature === null) return status(401);

	let body: Uint8Array;
	try {
		body = await readCapped(request, cap);
	} catch (error) {
		if (error instanceof TooLarge) return status(413);
		throw error;
	}
	if (!(await verifySignature(body, signature, webhookSecrets(env)))) return status(401);

	// Neither header is covered by the HMAC. The event only selects routines, which then match on signed fields
	// (repository, action, sender); the delivery ID is for logs, since a captured body can be replayed under a new one.
	const deliveryId = request.headers.get("X-GitHub-Delivery");
	const event = request.headers.get("X-GitHub-Event");
	if (!deliveryId || !event) return status(400, "missing X-GitHub-Delivery or X-GitHub-Event");

	let payload: unknown;
	try {
		payload = JSON.parse(new TextDecoder().decode(body));
	} catch {
		return status(400, "body is not JSON");
	}
	const action = (payload as { action?: unknown } | null)?.action;
	const type = typeof action === "string" ? `${event}.${action}` : event;
	if (!listenedTypes(routines, "github").has(type)) return status(204);

	const trigger: TriggerEvent = {
		source: "github",
		type,
		deliveryId,
		bodyHash: await sha256Hex(body),
		receivedAt: new Date().toISOString(),
		payload,
	};
	const size = encoder.encode(JSON.stringify(trigger)).byteLength;
	if (size > MAX_EVENT_BYTES) {
		console.error(`delivery ${deliveryId} (${type}) is ${size} bytes, over the ${MAX_EVENT_BYTES} a queue message allows`);
		return status(413, "event too large to queue");
	}
	await env.TRIGGERS.send(trigger, { contentType: "json" });
	return status(202);
}
