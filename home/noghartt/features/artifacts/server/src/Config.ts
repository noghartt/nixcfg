// Where the server keeps its state, how it is reached, what it trusts, and the
// clock and lease length the delivery queue runs on (injectable for tests).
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
/** A request body, and the files of one version, are at most this big. */
export const MAX_BODY_BYTES = 10 * 1024 * 1024
/** A text that reaches the model (chat, comment, reply, note, failure reason) is at most this big. */
export const MAX_FIELD_BYTES = 32 * 1024
/** A delivery whose lease expires this often without an ack fails ("not acknowledged"). */
export const MAX_LEASE_EXPIRIES = 5
export const LOGIN_CODE_MS = 2 * 60_000
export const SESSION_MS = 30 * 24 * 60 * 60_000
export const MAX_STREAMS = 64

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
  /** Name humans by `Tailscale-User-Login` (behind `tailscale serve`: loopback bind, https origin only). */
  readonly trustTailscale?: boolean | undefined
  /** Allow a bind beyond loopback (`--unsafe-bind`). */
  readonly unsafeBind?: boolean | undefined
  readonly maxBodyBytes?: number | undefined
  readonly maxStreams?: number | undefined
}

export interface ServerSettings {
  readonly stateDir: string
  readonly host: string
  readonly port: number
  readonly webDir: string | undefined
  readonly leaseMs: number
  readonly sweepMs: number
  readonly now: () => number
  readonly trustTailscale: boolean
  readonly maxBodyBytes: number
  readonly maxStreams: number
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

export const isLoopbackHost = (host: string): boolean => {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase()
  return bare === "localhost" || bare === "::1" || /^127(\.\d{1,3}){3}$/.test(bare)
}

/** Reads the agent token, writing a fresh random one on first start; the file is always mode 0600. */
export const ensureToken = (stateDir: string): { token: string; file: string } => {
  const file = join(stateDir, "agent-token")
  if (existsSync(file)) {
    chmodSync(file, 0o600)
    const token = readFileSync(file, "utf8").trim()
    if (token !== "") return { token, file }
  }
  const token = randomBytes(32).toString("base64url")
  writeFileSync(file, `${token}\n`, { mode: 0o600 })
  chmodSync(file, 0o600)
  return { token, file }
}

const originOf = (options: ServerOptions): string => {
  const host = options.host ?? "127.0.0.1"
  const port = options.port ?? DEFAULT_PORT
  return (options.origin ?? `http://${host.includes(":") ? `[${host}]` : host}:${port}`).replace(/\/+$/, "")
}

/** Why these options are refused: a bind beyond loopback, or Tailscale trust without tailscale serve. */
export const checkServerOptions = (options: ServerOptions): string | undefined => {
  const host = options.host ?? "127.0.0.1"
  if (!isLoopbackHost(host) && options.unsafeBind !== true) {
    return `refusing to bind ${host}: the server is meant for loopback (behind tailscale serve); pass --unsafe-bind to override`
  }
  if (options.trustTailscale === true && (!isLoopbackHost(host) || !originOf(options).startsWith("https://"))) {
    return "--trust-tailscale needs a loopback bind and an https origin (the tailscale serve URL)"
  }
  return undefined
}

export const makeSettings = (options: ServerOptions): ServerSettings => {
  const refused = checkServerOptions(options)
  if (refused !== undefined) throw new Error(refused)
  const host = options.host ?? "127.0.0.1"
  const port = options.port ?? DEFAULT_PORT
  let origin = originOf(options)
  const trustTailscale = options.trustTailscale === true
  const stateDir = options.stateDir ?? defaultStateDir()
  mkdirSync(join(stateDir, "blobs"), { recursive: true, mode: 0o700 })
  const { token, file } = ensureToken(stateDir)
  return {
    stateDir,
    host,
    port,
    webDir: options.webDir,
    leaseMs: options.leaseMs ?? DEFAULT_LEASE_MS,
    sweepMs: options.sweepMs ?? 5_000,
    now: options.now ?? Date.now,
    trustTailscale,
    maxBodyBytes: options.maxBodyBytes ?? MAX_BODY_BYTES,
    maxStreams: options.maxStreams ?? MAX_STREAMS,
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
