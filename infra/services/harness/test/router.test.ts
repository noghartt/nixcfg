import { createExecutionContext, createMessageBatch, getQueueResult, listDurableObjectIds } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { matchRoutines, render, ROUTINES, TemplateError } from "../src/routines.ts";
import type { TriggerEvent } from "../src/types.ts";
import { pullRequestPayload, REPO, sessionFor, settled } from "./helpers.ts";

function trigger(type: string, payload: unknown, deliveryId = crypto.randomUUID()): TriggerEvent {
	return { source: "github", type, deliveryId, bodyHash: `hash-${deliveryId}`, receivedAt: new Date().toISOString(), payload };
}

/** Run the exported queue handler on a synthetic batch, as the queue would. */
async function deliver(...events: TriggerEvent[]) {
	const batch = createMessageBatch<TriggerEvent>(
		"harness-triggers",
		events.map((body, index) => ({ id: `message-${index}`, timestamp: Date.now(), attempts: 1, body })),
	);
	const ctx = createExecutionContext();
	await worker.queue(batch, env);
	return getQueueResult(batch, ctx);
}

const commentPayload = {
	action: "created",
	issue: { number: 3, title: "Bug", author_association: "NONE" },
	comment: { body: "please look", user: { login: "someone" }, author_association: "MEMBER" },
	repository: { full_name: REPO },
	sender: { login: "someone" },
};

describe("routines", () => {
	it("renders templates from the payload", () => {
		expect(render("{repository.full_name}#{pull_request.number}", pullRequestPayload())).toBe(`${REPO}#7`);
	});

	it("refuses unknown and non-scalar template fields", () => {
		expect(() => render("{pull_request.nope}", pullRequestPayload())).toThrow(TemplateError);
		expect(() => render("{pull_request}", pullRequestPayload())).toThrow(TemplateError);
	});

	it("admits senders by login or by association", () => {
		const byLogin = matchRoutines(ROUTINES, trigger("pull_request.opened", pullRequestPayload()));
		expect(byLogin.map(({ routine, trust }) => [routine.name, trust])).toEqual([["pr-review", "login"]]);
		const byRole = matchRoutines(
			ROUTINES,
			trigger("pull_request.opened", pullRequestPayload({ login: "stranger", association: "MEMBER" })),
		);
		expect(byRole.map(({ trust }) => trust)).toEqual(["association"]);
	});

	it("trusts an author's role only for the author's own action", () => {
		const push = (sender: string) => ({
			...pullRequestPayload({ login: sender, association: "MEMBER", author: "member-dev" }),
			action: "synchronize",
		});
		const outsider = matchRoutines(ROUTINES, trigger("pull_request.synchronize", push("outside-collaborator")));
		expect(outsider).toEqual([]);
		const author = matchRoutines(ROUTINES, trigger("pull_request.synchronize", push("member-dev")));
		expect(author.map(({ trust }) => trust)).toEqual(["association"]);
		// The allowlist still admits a listed login on someone else's pull request.
		const listed = matchRoutines(ROUTINES, trigger("pull_request.synchronize", push("trusted-dev")));
		expect(listed.map(({ trust }) => trust)).toEqual(["login"]);
	});

	it("does not take a review's sender from the pull request's author", () => {
		const review = {
			...pullRequestPayload({ login: "reviewer", association: "MEMBER", author: "member-dev" }),
			review: { user: { login: "reviewer" }, author_association: "NONE" },
		};
		expect(matchRoutines(ROUTINES, trigger("pull_request.synchronize", review))).toEqual([]);
	});

	it("matches the repository", () => {
		const elsewhere = { ...pullRequestPayload(), repository: { full_name: "example-org/other" } };
		expect(matchRoutines(ROUTINES, trigger("pull_request.opened", elsewhere))).toEqual([]);
	});

	it("marks routines without an allowlist public", () => {
		const issue = {
			action: "opened",
			issue: { number: 4, title: "Crash" },
			repository: { full_name: REPO },
			sender: { login: "anyone" },
		};
		const [match] = matchRoutines(ROUTINES, trigger("issues.opened", issue));
		expect(match).toMatchObject({ trust: "public", prompt: `Triage issue #4 in ${REPO}: Crash` });
	});
});

describe("router (queue consumer)", () => {
	it("starts one session for a matching routine and acks", async () => {
		const event = trigger("pull_request.opened", pullRequestPayload({ number: 11 }));
		const result = await deliver(event);
		expect(result.explicitAcks).toEqual(["message-0"]);
		const snapshot = await settled(sessionFor("pr-review", event.bodyHash));
		expect(snapshot.metadata).toMatchObject({
			routine: "pr-review",
			correlation: `${REPO}#11`,
			requestId: `trigger:${event.bodyHash}`,
			origin: { source: "github", trust: "login" },
		});
	});

	it("starts nothing for a sender outside the allowlist", async () => {
		const before = (await listDurableObjectIds(env.SESSIONS)).length;
		const event = trigger("pull_request.opened", pullRequestPayload({ login: "stranger", association: "NONE" }));
		const result = await deliver(event);
		expect(result.explicitAcks).toEqual(["message-0"]);
		expect((await listDurableObjectIds(env.SESSIONS)).length).toBe(before);
	});

	it("skips a routine whose template names an unknown field", async () => {
		const warn = vi.spyOn(console, "warn");
		const before = (await listDurableObjectIds(env.SESSIONS)).length;
		const result = await deliver(trigger("issue_comment.created", commentPayload));
		expect(result.explicitAcks).toEqual(["message-0"]);
		expect((await listDurableObjectIds(env.SESSIONS)).length).toBe(before);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("broken-template skipped"));
		warn.mockRestore();
	});

	it("retries every message, creating no object, when MODEL_MODE is unsupported", async () => {
		const before = (await listDurableObjectIds(env.SESSIONS)).length;
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const batch = createMessageBatch<TriggerEvent>("harness-triggers", [
			{ id: "message-0", timestamp: Date.now(), attempts: 1, body: trigger("pull_request.opened", pullRequestPayload()) },
		]);
		const ctx = createExecutionContext();
		await worker.queue(batch, { ...env, MODEL_MODE: "openai" });
		const result = await getQueueResult(batch, ctx);
		expect(result.retryMessages).toEqual([{ msgId: "message-0" }]);
		expect(error).toHaveBeenCalledTimes(1);
		error.mockRestore();
		expect((await listDurableObjectIds(env.SESSIONS)).length).toBe(before);
	});

	it("retries a message whose start fails", async () => {
		const failing = {
			...env,
			SESSIONS: {
				idFromName: (name: string) => env.SESSIONS.idFromName(name),
				get: () => ({ start: () => Promise.reject(new Error("object unavailable")) }),
			},
		} as unknown as typeof env;
		const batch = createMessageBatch<TriggerEvent>("harness-triggers", [
			{ id: "message-0", timestamp: Date.now(), attempts: 1, body: trigger("pull_request.opened", pullRequestPayload()) },
		]);
		const ctx = createExecutionContext();
		await worker.queue(batch, failing);
		const result = await getQueueResult(batch, ctx);
		expect(result.retryMessages).toEqual([{ msgId: "message-0" }]);
		expect(result.explicitAcks).toEqual([]);
	});
});
