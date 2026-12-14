import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url).href);

// Runs in workerd: Durable Object storage, alarms, eviction and the queue are Cloudflare's own.
export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: source("./wrangler.jsonc") },
			// Fixtures standing in for `wrangler secret put`; never real values.
			miniflare: { bindings: { GITHUB_WEBHOOK_SECRETS: "test-secret-1,test-secret-2", API_TOKEN: "test-api-token" } },
		}),
	],
	test: { include: ["test/**/*.test.ts"] },
});
