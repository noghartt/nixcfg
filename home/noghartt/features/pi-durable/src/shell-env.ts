// What commands the model (or the user's `!`) runs on this machine see of pi-durable's environment: everything but the
// variables that look like secrets. pi-durable starts from an interactive shell that exports API keys
// (`features/cli/secrets-env.nix`); a model's `env` or `printenv` must not read them back into a transcript.

import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionError, Result, ShellExecOptions, ShellExecResult } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

/** Names that hold secrets by convention; Codex's default shell environment policy excludes the first three. */
export const DEFAULT_EXCLUDE: readonly string[] = ["*KEY*", "*SECRET*", "*TOKEN*", "*PASSWORD*", "*PASSWD*", "*CREDENTIAL*"];
/**
 * Names the defaults catch that hold no secret: Hugging Face tokenizers' thread switch, and the config names of git's
 * `GIT_CONFIG_COUNT` (git refuses to start when one is missing; the values, `GIT_CONFIG_VALUE_<n>`, match no exclude).
 */
export const DEFAULT_KEEP: readonly string[] = ["TOKENIZERS_PARALLELISM", "GIT_CONFIG_KEY_*"];

const GLOB = /^[A-Za-z0-9_*?]+$/u;
const OFF = new Set(["0", "false", "off", "no"]);
const ON = new Set(["", "1", "true", "on", "yes"]);

/** The scrub as the knobs set it now; `problems` are malformed knob values, which are ignored (warned at startup). */
export type EnvPolicy = {
	readonly enabled: boolean;
	readonly keep: readonly RegExp[];
	readonly exclude: readonly RegExp[];
	readonly problems: readonly string[];
};

/** A glob over a whole name, case-insensitively: `*` any run of characters, `?` one. */
function globPattern(glob: string): RegExp {
	return new RegExp(`^${glob.replace(/\*/gu, ".*").replace(/\?/gu, ".")}$`, "iu");
}

function globList(name: string, value: string | undefined, problems: string[]): RegExp[] {
	const patterns: RegExp[] = [];
	for (const entry of (value ?? "").split(",").map((part) => part.trim())) {
		if (entry === "") continue;
		if (GLOB.test(entry)) patterns.push(globPattern(entry));
		else problems.push(`${name}: "${entry}" is not a variable name or glob (letters, digits, _, * and ?), so it is ignored`);
	}
	return patterns;
}

/**
 * `PI_DURABLE_ENV_SCRUB=0` turns the scrub off; `PI_DURABLE_ENV_KEEP` keeps names or globs anyway (it wins over every
 * exclude), `PI_DURABLE_ENV_EXCLUDE` adds globs to the defaults. Read at every use, so a variable set at runtime counts.
 */
export function envPolicy(env: NodeJS.ProcessEnv = process.env): EnvPolicy {
	const problems: string[] = [];
	const raw = env.PI_DURABLE_ENV_SCRUB;
	const value = raw?.trim().toLowerCase() ?? "";
	// Anything but a clear off keeps secrets out: a typo must not expose them.
	if (!OFF.has(value) && !ON.has(value)) problems.push(`PI_DURABLE_ENV_SCRUB: "${raw}" is not 0 or 1, so secrets stay scrubbed`);
	return {
		enabled: !OFF.has(value),
		keep: [...DEFAULT_KEEP.map(globPattern), ...globList("PI_DURABLE_ENV_KEEP", env.PI_DURABLE_ENV_KEEP, problems)],
		exclude: [...DEFAULT_EXCLUDE.map(globPattern), ...globList("PI_DURABLE_ENV_EXCLUDE", env.PI_DURABLE_ENV_EXCLUDE, problems)],
		problems,
	};
}

/** Whether a command started under `policy` goes without `name`. */
export function isScrubbed(name: string, policy: EnvPolicy): boolean {
	if (!policy.enabled) return false;
	if (policy.keep.some((pattern) => pattern.test(name))) return false;
	return policy.exclude.some((pattern) => pattern.test(name));
}

/** `env` without what the policy scrubs: the whole environment a local command starts with. */
export function scrubbedEnv(env: NodeJS.ProcessEnv = process.env, policy: EnvPolicy = envPolicy(env)): Record<string, string> {
	const kept: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) {
		if (value !== undefined && !isScrubbed(name, policy)) kept[name] = value;
	}
	return kept;
}

/**
 * The whole environment of a program pi-durable starts itself for a conversation (git for worktrees and sandboxes,
 * Chrome, `gh`, Rex): the scrubbed one, plus the `credentials` that program authenticates with, by name, from this
 * process. Git in particular runs the repository's hooks, which the model can write.
 */
export function helperEnv(credentials: readonly string[] = []): NodeJS.ProcessEnv {
	if (!envPolicy().enabled) return process.env;
	const env: NodeJS.ProcessEnv = scrubbedEnv();
	for (const name of credentials) {
		if (process.env[name] !== undefined) env[name] = process.env[name];
	}
	return env;
}

function isExecutableFile(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * The shell of the model's bash and `!` commands, as pi picks it: its `shellPath` setting, else /bin/bash, else the first
 * bash on PATH; undefined for Durable's own fallback (sh, or Windows' search). Found here because Durable, without a
 * `shellPath`, spawns `which bash` for every command on a host without /bin/bash (NixOS), with the full environment.
 * Relative PATH entries are skipped: they name whatever the command's directory holds.
 */
export function resolveShell(setting: string | undefined, path: string | undefined = process.env.PATH, first = "/bin/bash"): string | undefined {
	if (setting) return setting;
	if (process.platform === "win32") return undefined;
	if (isExecutableFile(first)) return first;
	for (const dir of (path ?? "").split(delimiter)) {
		if (isAbsolute(dir) && isExecutableFile(join(dir, "bash"))) return join(dir, "bash");
	}
	return undefined;
}

/**
 * The local environment of the model's tools and `!` commands: `exec` starts from the scrubbed environment instead of
 * all of `process.env`, computed at each call, with the call's own `env` on top (a caller asking for a variable gets
 * it). A caller that already asked for `inheritEnv: false` built its own environment and is left alone.
 */
export class ScrubbedExecutionEnv extends NodeExecutionEnv {
	override exec(
		command: string | readonly string[],
		options: ShellExecOptions | undefined,
		context: Context,
	): Promise<Result<ShellExecResult, ExecutionError>> {
		if (options?.inheritEnv === false || !envPolicy().enabled) return super.exec(command, options, context);
		return super.exec(command, { ...options, inheritEnv: false, env: { ...scrubbedEnv(), ...options?.env } }, context);
	}
}
