import { evictDurableObject, listDurableObjectIds, runDurableObjectAlarm, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index.ts";
import { fauxAnswer } from "../src/model.ts";
import type { StartInput } from "../src/types.ts";
import { eventually, inside, sessionFor, settled } from "./helpers.ts";

function input(delivery: string, prompt = "Say hello"): StartInput {
	return {
		routine: "pr-review",
		prompt,
		correlation: "example-org/example-repo#1",
		requestId: `trigger:${delivery}`,
		origin: { source: "github", trust: "login" },
	};
}

const api = (path: string, init: RequestInit = {}, token = "test-api-token") =>
	SELF.fetch(`https://harness.example${path}`, {
		...init,
		headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
	});

describe("SessionDO", () => {
	it("answers the prompt and reports it in its snapshot", async () => {
		const stub = sessionFor("pr-review", "delivery-snapshot");
		expect(await stub.start(input("delivery-snapshot"))).toMatchObject({ created: true });
		const snapshot = await settled(stub);
		expect(snapshot).toMatchObject({
			status: "idle",
			lastAssistantText: fauxAnswer("Say hello"),
			metadata: { routine: "pr-review", sessionId: stub.id.toString() },
		});
		// The user input and the answer (a system entry may precede them).
		expect(snapshot.entryCount).toBeGreaterThanOrEqual(2);
		expect(await stub.start(input("delivery-snapshot"))).toMatchObject({ created: false });
		expect(await stub.fauxCalls()).toBe(1);
	});

	it("finishes a run an eviction cut off mid-request, from its alarm", async () => {
		const stub = sessionFor("pr-review", "delivery-evicted");
		await inside(stub, async (instance, state) => {
			instance.scriptFaux(["hang"]);
			await instance.start(input("delivery-evicted", "Survive this"));
			await instance.hanging.promise;
			expect(instance.harness.wake().active).toBe(true);
			// The heartbeat alarm was armed before the input was admitted.
			expect(await state.storage.getAlarm()).not.toBeNull();
		});
		expect((await stub.snapshot()).status).toBe("working");

		await evictDurableObject(stub);
		expect(await runDurableObjectAlarm(stub)).toBe(true);

		const snapshot = await settled(stub);
		// The interrupted attempt was charged and retried by the new instance, past the script's `hang`.
		expect(snapshot.lastAssistantText).toBe(fauxAnswer("Survive this"));
		expect(await stub.fauxCalls()).toBe(2);
		await eventually(() => inside(stub, async (_instance, state) => ((await state.storage.getAlarm()) === null ? true : undefined)));
	});

	it("serves snapshots and follow-ups through the authenticated API", async () => {
		const stub = sessionFor("pr-review", "delivery-api");
		await stub.start(input("delivery-api"));
		await settled(stub);
		const id = stub.id.toString();

		expect((await api(`/sessions/${id}`, {}, "wrong-token")).status).toBe(401);
		expect((await SELF.fetch(`https://harness.example/sessions/${id}`)).status).toBe(401);
		expect((await api("/sessions/not-hex")).status).toBe(404);
		expect((await api(`/sessions/${"0".repeat(64)}`)).status).toBe(400);

		const shown = await api(`/sessions/${id}`);
		expect(shown.status).toBe(200);
		expect(await shown.json()).toMatchObject({ lastAssistantText: fauxAnswer("Say hello") });

		const followUp = { method: "POST", body: JSON.stringify({ text: "And again", requestId: "user:1" }) };
		expect((await api(`/sessions/${id}/submit`, followUp)).status).toBe(202);
		expect((await api(`/sessions/${id}/submit`, followUp)).status).toBe(202);
		const answered = await eventually(async () => {
			const snapshot = await stub.snapshot();
			return snapshot.status === "idle" && snapshot.lastAssistantText === fauxAnswer("And again") ? snapshot : undefined;
		});
		expect(answered.lastAssistantText).toBe(fauxAnswer("And again"));
		expect(await stub.fauxCalls()).toBe(2);
	});

	it("answers 503 when API_TOKEN is not configured", async () => {
		const id = sessionFor("pr-review", "delivery-no-token").id.toString();
		for (const API_TOKEN of [undefined, ""]) {
			const request = new Request(`https://harness.example/sessions/${id}`, { headers: { Authorization: "Bearer " } });
			const response = await worker.fetch(request as Request<unknown, IncomingRequestCfProperties>, { ...env, API_TOKEN });
			expect(response.status).toBe(503);
		}
	});

	it("answers 503 and creates no object for an unsupported MODEL_MODE", async () => {
		const before = (await listDurableObjectIds(env.SESSIONS)).length;
		const id = env.SESSIONS.newUniqueId().toString();
		const request = new Request(`https://harness.example/sessions/${id}`, { headers: { Authorization: "Bearer test-api-token" } });
		const response = await worker.fetch(request as Request<unknown, IncomingRequestCfProperties>, { ...env, MODEL_MODE: "openai" });
		expect(response.status).toBe(503);
		expect((await listDurableObjectIds(env.SESSIONS)).length).toBe(before);
	});

	it("does not submit to a session that was never started", async () => {
		const id = sessionFor("pr-review", "delivery-never").id.toString();
		const body = JSON.stringify({ text: "hi", requestId: "user:1" });
		expect((await api(`/sessions/${id}/submit`, { method: "POST", body })).status).toBe(404);
		expect((await api(`/sessions/${id}`)).status).toBe(404);
	});
});
