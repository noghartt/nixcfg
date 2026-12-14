import type { Env } from "./env.ts";
import { handleGithubWebhook } from "./ingress/github.ts";
import { modelModeSupported } from "./model.ts";
import { routeBatch } from "./router.ts";
import type { TriggerEvent } from "./types.ts";

export { SessionDO } from "./session.ts";

const encoder = new TextEncoder();

/** The session API reads transcripts and runs prompts, so it never answers without the operator's token. */
function authorized(request: Request, env: Env): boolean {
	if (!env.API_TOKEN) return false;
	const given = encoder.encode(request.headers.get("Authorization") ?? "");
	const expected = encoder.encode(`Bearer ${env.API_TOKEN}`);
	return given.byteLength === expected.byteLength && crypto.subtle.timingSafeEqual(given, expected);
}

function sessionStub(env: Env, id: string) {
	try {
		return env.SESSIONS.get(env.SESSIONS.idFromString(id));
	} catch {
		return undefined;
	}
}

async function handleSessions(request: Request, env: Env, id: string, action: string | undefined): Promise<Response> {
	if (!env.API_TOKEN) return new Response("API_TOKEN is not configured", { status: 503 });
	if (!authorized(request, env)) return new Response(null, { status: 401 });
	if (!modelModeSupported(env)) return new Response("MODEL_MODE is not supported", { status: 503 });
	const stub = sessionStub(env, id);
	if (stub === undefined) return new Response("invalid session id", { status: 400 });
	if (request.method === "GET" && action === undefined) {
		const snapshot = await stub.snapshot();
		return snapshot.metadata === undefined ? new Response(null, { status: 404 }) : Response.json(snapshot);
	}
	if (request.method === "POST" && action === "submit") {
		const input = (await request.json().catch(() => undefined)) as { text?: unknown; requestId?: unknown } | undefined;
		if (typeof input?.text !== "string" || typeof input.requestId !== "string") {
			return new Response("expected {text, requestId}", { status: 400 });
		}
		if ((await stub.snapshot()).metadata === undefined) return new Response(null, { status: 404 });
		await stub.submit(input.text, input.requestId);
		return new Response(null, { status: 202 });
	}
	return new Response(null, { status: 405 });
}

export default {
	async fetch(request, env): Promise<Response> {
		const { pathname } = new URL(request.url);
		if (pathname === "/hooks/github") {
			return request.method === "POST" ? handleGithubWebhook(request, env) : new Response(null, { status: 405 });
		}
		const session = /^\/sessions\/([0-9a-f]+)(?:\/(submit))?$/.exec(pathname);
		if (session !== null) return handleSessions(request, env, session[1]!, session[2]);
		return new Response(null, { status: 404 });
	},
	queue: (batch, env) => routeBatch(batch, env),
} satisfies ExportedHandler<Env, TriggerEvent>;
