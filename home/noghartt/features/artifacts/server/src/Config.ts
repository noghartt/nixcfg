// Where the server keeps its state, how it is reached, and the clock and lease
// length the delivery queue runs on (both injectable for tests).
import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Context, Effect, Layer } from "effect"

export const DEFAULT_PORT = 7420
export const DEFAULT_LEASE_MS = 120_000
/** An agent counts as online while it claimed within this window. */
export const ONLINE_MS = 60_000
export const MAX_WAIT_SECONDS = 30

export interface ServerOptions {
  readonly stateDir?: string | undefined
  readonly host?: string | undefined
  /** 0 picks a free port; the origin then follows the bound port. */
  readonly port?: number | undefined
  /** The exact origin browsers use (`http://127.0.0.1:7420`); guards Host and Origin. */
  readonly origin?: string | undefined
  readonly webDir?: string | undefined
  readonly leaseMs?: number | undefined
  readonly now?: (() => number) | undefined
  /** How often expired leases are requeued and agents' online state is rechecked. */
  readonly sweepMs?: number | undefined
}

export interface ServerSettings {
  readonly stateDir: string
  readonly host: string
  readonly port: number
  readonly webDir: string | undefined
  readonly leaseMs: number
  readonly sweepMs: number
  readonly now: () => number
  /** The bearer token agents present; never sent to browsers. */
  readonly token: string
  readonly tokenFile: string
  /** The server's origin, known once the port is bound when it was 0. */
  readonly origin: () => string
  readonly setOrigin: (origin: string) => void
}

export class ServerConfig extends Context.Service<ServerConfig, ServerSettings>()("artifacts/ServerConfig") {}

export const defaultStateDir = (env: NodeJS.ProcessEnv = process.env): string => {
  if (env.ARTIFACTS_STATE_DIR) return env.ARTIFACTS_STATE_DIR
  const base = env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(base, "artifacts")
}

/** Reads the agent token, writing a fresh random one (mode 0600) on first start. */
export const ensureToken = (stateDir: string): { token: string; file: string } => {
  const file = join(stateDir, "agent-token")
  if (existsSync(file)) {
    const token = readFileSync(file, "utf8").trim()
    if (token !== "") return { token, file }
  }
  const token = randomBytes(32).toString("base64url")
  writeFileSync(file, `${token}\n`, { mode: 0o600 })
  chmodSync(file, 0o600)
  return { token, file }
}

export const makeSettings = (options: ServerOptions): ServerSettings => {
  const stateDir = options.stateDir ?? defaultStateDir()
  mkdirSync(join(stateDir, "blobs"), { recursive: true, mode: 0o700 })
  const { token, file } = ensureToken(stateDir)
  const host = options.host ?? "127.0.0.1"
  const port = options.port ?? DEFAULT_PORT
  let origin = (options.origin ?? `http://${host.includes(":") ? `[${host}]` : host}:${port}`).replace(/\/+$/, "")
  return {
    stateDir,
    host,
    port,
    webDir: options.webDir,
    leaseMs: options.leaseMs ?? DEFAULT_LEASE_MS,
    sweepMs: options.sweepMs ?? 5_000,
    now: options.now ?? Date.now,
    token,
    tokenFile: file,
    origin: () => origin,
    setOrigin: (next) => {
      if (options.origin === undefined) origin = next.replace(/\/+$/, "")
    }
  }
}

export const layerConfig = (options: ServerOptions): Layer.Layer<ServerConfig> =>
  Layer.effect(ServerConfig, Effect.sync(() => makeSettings(options)))
