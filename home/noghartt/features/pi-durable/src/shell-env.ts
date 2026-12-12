// What commands the model (or the user's `!`) runs on this machine see of pi-durable's environment: everything but the
// variables that look like secrets. pi-durable starts from an interactive shell that exports API keys
// (`features/cli/secrets-env.nix`); a model's `env` or `printenv` must not read them back into a transcript. The commands
// run for agents also start with git defaults for unattended work (`withGitDefaults`).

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

const GIT_CONFIG_DEFAULTS: ReadonlyArray<readonly [name: string, value: string]> = [
	["gc.auto", "0"],
	["maintenance.auto", "false"],
];
/** What `git`, and `man` for `git <command> --help`, would otherwise page through: a keypress nobody gives. */
const PAGER_DEFAULTS: Readonly<Record<string, string>> = { GIT_PAGER: "cat", PAGER: "cat", MANPAGER: "cat" };

/** Whether the commands run for agents get git's defaults, as the knob sets it now; `problems` are unclear values (warned at startup). */
export type GitDefaultsPolicy = { readonly enabled: boolean; readonly problems: readonly string[] };

/** `PI_DURABLE_GIT_DEFAULTS=0` turns {@link withGitDefaults} off; an unclear value keeps it on, as the scrub switch does. */
export function gitDefaultsPolicy(env: NodeJS.ProcessEnv = process.env): GitDefaultsPolicy {
	const raw = env.PI_DURABLE_GIT_DEFAULTS;
	const value = raw?.trim().toLowerCase() ?? "";
	const problems: string[] = [];
	if (!OFF.has(value) && !ON.has(value)) problems.push(`PI_DURABLE_GIT_DEFAULTS: "${raw}" is not 0 or 1, so the git defaults stay on`);
	return { enabled: !OFF.has(value), problems };
}

/**
 * `env` with the git defaults of an agent's commands (a copy; `env` itself when the knob is off).
 *
 * Subagent worktrees share one object store, so the automatic gc or maintenance one worktree's git starts races the
 * others' ref updates ("cannot lock ref"), and `git <command> --help` opens man's pager, which hangs a run nobody
 * watches. Config goes through `GIT_CONFIG_COUNT`, which needs no file and which a repository's own config cannot undo
 * (`git -c` still can). Its entries append after the ones `env` already counts, so a caller's own stay; a count git
 * cannot read is left alone (git refuses to start on it either way). The pagers replace the user's: no one reads these
 * commands live.
 */
export function withGitDefaults(env: NodeJS.ProcessEnv, policy: GitDefaultsPolicy = gitDefaultsPolicy()): NodeJS.ProcessEnv {
	if (!policy.enabled) return env;
	const out: NodeJS.ProcessEnv = { ...env, ...PAGER_DEFAULTS };
	const raw = env.GIT_CONFIG_COUNT?.trim() ?? "";
	if (raw !== "" && !/^\d+$/u.test(raw)) return out;
	const start = raw === "" ? 0 : Number(raw);
	GIT_CONFIG_DEFAULTS.forEach(([name, value], offset) => {
		out[`GIT_CONFIG_KEY_${start + offset}`] = name;
		out[`GIT_CONFIG_VALUE_${start + offset}`] = value;
	});
	out.GIT_CONFIG_COUNT = String(start + GIT_CONFIG_DEFAULTS.length);
	return out;
}

/**
 * {@link withGitDefaults} for a command that starts in an environment pi-durable does not hold (a Rex pane in the
 * user's login shell, whose own `GIT_CONFIG_COUNT` it cannot see): bash that appends to that shell's count. One line,
 * ending in `; `, so the command it precedes keeps its line numbers.
 */
export function gitDefaultsPrelude(policy: GitDefaultsPolicy = gitDefaultsPolicy()): string {
	if (!policy.enabled) return "";
	const entries = GIT_CONFIG_DEFAULTS.map(
		([name, value], offset) => `export "GIT_CONFIG_KEY_$((__pd_n+${offset}))=${name}" "GIT_CONFIG_VALUE_$((__pd_n+${offset}))=${value}"`,
	);
	return `${[
		`export ${Object.entries(PAGER_DEFAULTS).map(([name, value]) => `${name}=${value}`).join(" ")}`,
		`__pd_n="\${GIT_CONFIG_COUNT:-0}"`,
		`case $__pd_n in *[!0-9]*) ;; *) __pd_n=$((10#$__pd_n)); ${entries.join("; ")}; export GIT_CONFIG_COUNT=$((__pd_n+${GIT_CONFIG_DEFAULTS.length}));; esac`,
		"unset __pd_n",
	].join("; ")}; `;
}

/**
 * The whole environment of a program pi-durable starts itself for a conversation (git for worktrees and sandboxes,
 * Chrome, `gh`, Rex): the scrubbed one, plus the `credentials` that program authenticates with, by name, from this
 * process, and the git defaults. Git in particular runs the repository's hooks, which the model can write.
 */
export function helperEnv(credentials: readonly string[] = []): NodeJS.ProcessEnv {
	if (!envPolicy().enabled) return withGitDefaults(process.env);
	const env: NodeJS.ProcessEnv = scrubbedEnv();
	for (const name of credentials) {
		if (process.env[name] !== undefined) env[name] = process.env[name];
	}
	return withGitDefaults(env);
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

const USER_COMMANDS = new WeakSet<object>();

/**
 * Marks the options of a command the user typed (`!`), which {@link ScrubbedExecutionEnv} scrubs like the model's but
 * leaves the git defaults off: it is the user's own, with the user's pager and git config. The same object, so it can
 * go straight into `exec`.
 */
export function userCommand<T extends ShellExecOptions>(options: T): T {
	USER_COMMANDS.add(options);
	return options;
}

/**
 * The local environment of the model's tools and `!` commands: `exec` starts from the scrubbed environment instead of
 * all of `process.env`, computed at each call, with the call's own `env` on top (a caller asking for a variable gets
 * it); the model's commands, not the user's ({@link userCommand}), then get {@link withGitDefaults}, after the call's own
 * `env` so its `GIT_CONFIG_COUNT` is counted. A caller that already asked for `inheritEnv: false` built its own
 * environment and is left alone. With the scrub off, the environment is `process.env` and the call's, which is what
 * `inheritEnv` would have started it with (pi-durable sets no `shellEnv`).
 */
export class ScrubbedExecutionEnv extends NodeExecutionEnv {
	override exec(
		command: string | readonly string[],
		options: ShellExecOptions | undefined,
		context: Context,
	): Promise<Result<ShellExecResult, ExecutionError>> {
		if (options?.inheritEnv === false) return super.exec(command, options, context);
		const scrub = envPolicy().enabled;
		const defaults = gitDefaultsPolicy();
		const git = defaults.enabled && !(options !== undefined && USER_COMMANDS.has(options));
		if (!scrub && !git) return super.exec(command, options, context);
		const base: NodeJS.ProcessEnv = scrub ? scrubbedEnv() : process.env;
		const merged = { ...base, ...options?.env };
		const env = git ? withGitDefaults(merged, defaults) : merged;
		return super.exec(command, { ...options, inheritEnv: false, env: definedOnly(env) }, context);
	}
}

function definedOnly(env: NodeJS.ProcessEnv): Record<string, string> {
	return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}
