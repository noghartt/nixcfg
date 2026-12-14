import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { pullRequestPayload, SECRET_1, SECRET_2, sign, webhook } from "./helpers.ts";

describe("GitHub webhook ingress", () => {
	it("accepts a delivery signed with the current secret", async () => {
		const response = await SELF.fetch(await webhook(pullRequestPayload()));
		expect(response.status).toBe(202);
	});

	it("accepts a delivery signed with the second secret during a rotation", async () => {
		const response = await SELF.fetch(await webhook(pullRequestPayload(), { secret: SECRET_2 }));
		expect(response.status).toBe(202);
	});

	it("rejects a wrong signature", async () => {
		const response = await SELF.fetch(await webhook(pullRequestPayload(), { secret: "not-a-configured-secret" }));
		expect(response.status).toBe(401);
	});

	it("rejects a signature over another body", async () => {
		const signature = await sign(JSON.stringify(pullRequestPayload({ number: 1 })), SECRET_1);
		const response = await SELF.fetch(await webhook(pullRequestPayload({ number: 2 }), { signature }));
		expect(response.status).toBe(401);
	});

	it("rejects malformed signatures", async () => {
		for (const signature of ["sha256=", "sha1=00", "sha256=zz", `sha256=${"0".repeat(64)}`]) {
			const response = await SELF.fetch(await webhook(pullRequestPayload(), { signature }));
			expect(response.status, signature).toBe(401);
		}
	});

	it("rejects a delivery without a signature", async () => {
		const response = await SELF.fetch(await webhook(pullRequestPayload(), { secret: null }));
		expect(response.status).toBe(401);
	});

	it("requires the event header", async () => {
		const response = await SELF.fetch(await webhook(pullRequestPayload(), { event: "" }));
		expect(response.status).toBe(400);
	});

	it("rejects a body over the cap by its Content-Length", async () => {
		const big = { ...pullRequestPayload(), padding: "x".repeat(Number(env.MAX_BODY_BYTES)) };
		const response = await SELF.fetch(await webhook(big));
		expect(response.status).toBe(413);
	});

	it("rejects a streamed body over the cap while reading it", async () => {
		const signed = await webhook(pullRequestPayload());
		const chunk = new Uint8Array(64 * 1024);
		let sent = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent > Number(env.MAX_BODY_BYTES)) controller.close();
				else {
					sent += chunk.byteLength;
					controller.enqueue(chunk);
				}
			},
		});
		const request = new Request(signed.url, { method: "POST", headers: signed.headers, body });
		expect(request.headers.get("Content-Length")).toBeNull();
		const response = await worker.fetch(request as Request<unknown, IncomingRequestCfProperties>, env);
		expect(response.status).toBe(413);
		// Reading stopped at the cap instead of draining the stream.
		expect(sent).toBeLessThanOrEqual(Number(env.MAX_BODY_BYTES) + chunk.byteLength);
	});

	it("answers 413 and queues nothing for an event over a queue message", async () => {
		const send = vi.fn();
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const big = { ...pullRequestPayload(), padding: "x".repeat(200 * 1024) };
		const response = await worker.fetch((await webhook(big)) as Request<unknown, IncomingRequestCfProperties>, {
			...env,
			TRIGGERS: { send },
		} as unknown as typeof env);
		expect(response.status).toBe(413);
		expect(send).not.toHaveBeenCalled();
		expect(error).toHaveBeenCalledWith(expect.stringContaining("queue message"));
		error.mockRestore();
	});

	it("ignores an event no routine listens to", async () => {
		const response = await SELF.fetch(await webhook({ zen: "Keep it simple." }, { event: "ping" }));
		expect(response.status).toBe(204);
		const closed = await SELF.fetch(await webhook({ ...pullRequestPayload(), action: "closed" }));
		expect(closed.status).toBe(204);
	});

	it("only accepts POST", async () => {
		const response = await SELF.fetch("https://harness.example/hooks/github");
		expect(response.status).toBe(405);
	});
});
