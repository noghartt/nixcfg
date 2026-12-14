import { listDurableObjectIds, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { fauxAnswer } from "../src/model.ts";
import { eventually, pullRequestPayload, REPO, sessionFor, settled, webhook } from "./helpers.ts";

// End to end through Miniflare's queue: ingress enqueues, the Worker's own consumer routes, the session answers.
describe("a delivery GitHub sends three times", () => {
	it("starts one session that answers once", async () => {
		const delivery = "delivery-dedupe-1";
		const payload = pullRequestPayload({ number: 42 });
		for (let attempt = 0; attempt < 3; attempt++) {
			const response = await SELF.fetch(await webhook(payload, { delivery }));
			expect(response.status).toBe(202);
		}
		const stub = sessionFor("pr-review", delivery);
		const snapshot = await settled(stub);
		expect(snapshot.lastAssistantText).toBe(fauxAnswer(`Review pull request #42 in ${REPO}: Add a feature`));

		// Every redelivery reached the same object and admitted nothing new.
		const after = await eventually(async () => {
			const current = await stub.snapshot();
			return current.starts === 3 ? current : undefined;
		});
		expect(after.status).toBe("idle");
		expect(after.entryCount).toBe(snapshot.entryCount);
		expect(await stub.fauxCalls()).toBe(1);
		const ids = await listDurableObjectIds(env.SESSIONS);
		expect(ids.map(String)).toEqual([stub.id.toString()]);
	});
});
