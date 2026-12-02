import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "server",
          include: ["tests/**/*.test.ts"],
          environment: "node",
          testTimeout: 30_000
        }
      },
      {
        test: {
          name: "web",
          include: ["web/src/**/*.test.ts"],
          environment: "happy-dom",
          testTimeout: 30_000
        }
      }
    ]
  }
})
