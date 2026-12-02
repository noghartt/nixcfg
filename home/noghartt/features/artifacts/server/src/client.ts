// Client configuration shared by the CLI (and documented for the pi-durable
// bridge, Protocol v0 Auth): ARTIFACTS_URL and ARTIFACTS_TOKEN_FILE, else
// ~/.config/artifacts/client.json `{url, tokenFile}`, else the local server's
// defaults. The token is read from its file, never from the environment.
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DEFAULT_PORT, defaultStateDir } from "./Config.ts"

export interface ClientConfig {
  readonly url: string
  readonly tokenFile: string
  readonly configFile: string
}

const expandHome = (path: string): string => (path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path)

export const clientConfig = (env: NodeJS.ProcessEnv = process.env): ClientConfig => {
  const configFile = join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "artifacts", "client.json")
  let file: { url?: unknown; tokenFile?: unknown } = {}
  if (existsSync(configFile)) {
    try {
      file = JSON.parse(readFileSync(configFile, "utf8")) as typeof file
    } catch (error) {
      throw new Error(`${configFile} is not JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const url = env.ARTIFACTS_URL || (typeof file.url === "string" ? file.url : undefined) ||
    `http://127.0.0.1:${DEFAULT_PORT}`
  const tokenFile = env.ARTIFACTS_TOKEN_FILE ||
    (typeof file.tokenFile === "string" ? expandHome(file.tokenFile) : undefined) ||
    join(defaultStateDir(env), "agent-token")
  return { url: url.replace(/\/+$/, ""), tokenFile, configFile }
}

export const readToken = (config: ClientConfig): string => {
  if (!existsSync(config.tokenFile)) {
    throw new Error(`no agent token at ${config.tokenFile}: start the server once (artifacts serve) or set ARTIFACTS_TOKEN_FILE`)
  }
  const token = readFileSync(config.tokenFile, "utf8").trim()
  if (token === "") throw new Error(`${config.tokenFile} is empty`)
  return token
}
