import { defineConfig } from "vite"

// The server (`artifacts serve`) checks Host and Origin, so the dev server
// forwards API calls as if they came from its own origin; the session cookie
// rides along.
const api = process.env.ARTIFACTS_URL ?? "http://127.0.0.1:7420"

export default defineConfig({
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    // Pele and vega load on demand, per kind; the shell stays small.
    chunkSizeWarningLimit: 2048
  },
  server: {
    proxy: {
      "/api": { target: api, changeOrigin: true, headers: { origin: api } },
      // Sign in through the dev server too: `artifacts open`, then swap the origin for this one.
      "/login": { target: api, changeOrigin: true }
    }
  }
})
