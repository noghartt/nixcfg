import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { helperEnv } from "./shell-env.ts";
import type { WorktreeInfo } from "./state.ts";

const exec = promisify(execFile);

/** How many lines of a failed command's output its error keeps: git says why in its last ones. */
const FAILURE_LINES = 20;
/**
 * What git prints to a terminal-less stderr as it works, a `\r` apart, with a percentage (a checkout of 100k files is
 * thousands of them): the progress meters of checkout, filters and object transfer.
 */
const PROGRESS =
	/^(?:remote: )?(?:Updating files|Checking out files|Filtering content|Enumerating objects|Counting objects|Compressing objects|Receiving objects|Unpacking objects|Writing objects|Resolving deltas):/u;

/** What a failed git printed, without the progress meters, as its last lines. */
function outputLines(output: unknown): string[] {
	if (typeof output !== "string") return [];
	const lines = output
		.split(/[\r\n]+/u)
		.map((line) => line.trimEnd())
		.filter((line) => line.trim() !== "" && !PROGRESS.test(line.trim()));
	return lines.slice(-FAILURE_LINES);
}

/**
 * The failure of a helper run, readable: Node's own message holds the command and then all of its stderr, which for a
 * checkout is a few KB of progress ("Updating files: 35% (40207/114875)") above the line that says why ("fatal: cannot
 * create directory ...: No space left on device"). This keeps the command line and the last {@link FAILURE_LINES} lines
 * that are not progress, and the raw `stderr`, `stdout` and `code` for callers that look at them.
 */
export function gitFailure(error: unknown): Error {
	const info = error as { cmd?: unknown; stderr?: unknown; stdout?: unknown; code?: unknown; signal?: unknown } | null;
	if (!(error instanceof Error) || typeof info?.cmd !== "string") return error instanceof Error ? error : new Error(String(error));
	let lines = outputLines(info.stderr);
	if (lines.length === 0) lines = outputLines(info.stdout);
	// Failures without output of their own (git missing, a timeout, a buffer overflow) say so in Node's message.
	if (lines.length === 0 && !error.message.startsWith("Command failed: ")) lines = outputLines(error.message);
	if (lines.length === 0) lines = [typeof info.signal === "string" ? `killed by ${info.signal}` : `exit ${String(info.code)}, no output`];
	return Object.assign(new Error(`Command failed: ${info.cmd}\n${lines.join("\n")}`, { cause: error }), {
		stderr: info.stderr,
		stdout: info.stdout,
		code: info.code,
	});
}

// The model can write the repository's hooks (post-checkout, reference-transaction, ...), which run in this environment.
async function git(cwd: string, ...args: string[]): Promise<string> {
	try {
		const { stdout } = await exec("git", ["-C", cwd, ...args], { maxBuffer: 16 * 1024 * 1024, env: helperEnv() });
		return stdout.trim();
	} catch (error) {
		throw gitFailure(error);
	}
}

/** The spellings of `<path>/.git` a worktree's admin `gitdir` file may hold: git writes the resolved one. */
function gitFileSpellings(path: string): Set<string> {
	const spellings = new Set([join(path, ".git")]);
	for (const resolve of [() => realpathSync(path), () => join(realpathSync(dirname(path)), basename(path))]) {
		try {
			spellings.add(join(resolve(), ".git"));
		} catch {
			// Gone already: the spelling as given is all there is.
		}
	}
	return spellings;
}

/**
 * Undoes a creation that failed. It only touches what this attempt can claim: `path` did not exist before it (the caller
 * returns an existing one as finished), so a directory or registration there is this attempt's, and the branch is only
 * deleted while it still points at `base`. Nothing repository-wide runs: `git worktree prune` would also drop the
 * registrations of the user's other worktrees whose directories are missing for now (an unmounted volume).
 */
async function discardPartial(top: string, branch: string, path: string, base: string): Promise<void> {
	await git(top, "worktree", "remove", "--force", path).catch(() => {});
	// A half-made directory without a valid `.git` file makes `worktree remove` refuse; its registration is then the admin
	// dir whose `gitdir` names this path, and only that one goes.
	const common = await git(top, "rev-parse", "--path-format=absolute", "--git-common-dir").catch(() => "");
	if (common !== "") {
		const admin = join(common, "worktrees");
		const ours = gitFileSpellings(path);
		for (const name of await readdir(admin).catch(() => [] as string[])) {
			const gitdir = await readFile(join(admin, name, "gitdir"), "utf8").catch(() => "");
			if (ours.has(gitdir.trim())) await rm(join(admin, name), { recursive: true, force: true }).catch(() => {});
		}
	}
	await rm(path, { recursive: true, force: true }).catch(() => {});
	// Atomic against the expected value: a branch that moved (commits of earlier work, its worktree removed by hand) or
	// never existed makes this fail, and stays.
	await git(top, "update-ref", "-d", `refs/heads/${branch}`, base).catch(() => {});
}

/**
 * `git twig new` makes the same linked worktree as `git worktree add`, but clones tracked files copy-on-write (APFS,
 * reflink), so a worktree per subagent costs little disk; it falls back to plain git by itself where it cannot.
 * PI_DURABLE_TWIG=0 skips it, as does a git without the `twig` subcommand. Twig gets no `--quiet`: it takes an option
 * it does not know as a reason to fall back to `git worktree add` plus `git reset --hard`, a full checkout instead of its
 * copy-on-write path. Its progress only reaches a failure's message, and {@link gitFailure} drops it there.
 */
async function addWorktree(top: string, branch: string, path: string, base: string): Promise<void> {
	if (process.env.PI_DURABLE_TWIG !== "0") {
		try {
			await git(top, "twig", "new", "-b", branch, path, base);
			return;
		} catch (error) {
			// Twig missing (git says it is not a git command) falls through; a real failure is reported as twig's.
			const stderr = String((error as { stderr?: unknown }).stderr ?? "");
			if (!/is not a git command/.test(stderr)) throw error;
		}
	}
	await git(top, "worktree", "add", "--quiet", "-b", branch, path, base);
}

/**
 * A git worktree for one isolated subagent, on its own branch cut from the parent's HEAD. The path and branch derive from
 * `key`, so a tool rerun after a crash finds the worktree it already made. Worktrees live in the session directory, not
 * the repository, so a checkout never gains untracked directories.
 *
 * Returns the worktree and the directory the subagent works in: the same subdirectory of the worktree as `cwd` is of
 * its repository.
 */
export async function ensureWorktree(
	cwd: string,
	sessionDir: string,
	sessionId: string,
	key: string,
): Promise<{ worktree: WorktreeInfo; cwd: string }> {
	let top: string;
	try {
		top = await git(cwd, "rev-parse", "--show-toplevel");
	} catch {
		throw new Error(`Worktree isolation needs a git repository; ${cwd} is not in one. Use isolation "none".`);
	}
	const path = join(sessionDir, "worktrees", key);
	// The session's creation time and the key: unique per subagent, readable in `git branch`.
	const branch = `pi-durable/${sessionId.slice(0, 13)}-${key}`;
	// Asked of git, since `top` is a resolved path and `cwd` may not be (macOS /tmp is /private/tmp).
	const inside = await git(cwd, "rev-parse", "--show-prefix");
	if (existsSync(path)) {
		const base = await git(path, "config", "--worktree", "--get", "pi-durable.base").catch(() => "");
		return { worktree: { path, branch, base: base || (await git(top, "rev-parse", "HEAD")) }, cwd: join(path, inside) };
	}
	await mkdir(join(sessionDir, "worktrees"), { recursive: true });
	const base = await git(top, "rev-parse", "HEAD");
	try {
		await addWorktree(top, branch, path, base);
	} catch (error) {
		// A checkout that died half-way (a full disk) leaves a directory a rerun would take for a finished worktree, and a
		// branch and registration that would make the next `twig new -b` fail: undo what this attempt made.
		await discardPartial(top, branch, path, base);
		throw error;
	}
	// Remember where the branch started, for the summary; per-worktree config needs the extension.
	await git(path, "config", "extensions.worktreeConfig", "true").catch(() => {});
	await git(path, "config", "--worktree", "pi-durable.base", base).catch(() => {});
	return { worktree: { path, branch, base }, cwd: join(path, inside) };
}

/**
 * What an isolated subagent left: its commits and uncommitted files. With `cleanup`, a worktree without either is
 * removed with its branch, so finished read-only work leaves nothing behind.
 */
export async function summarizeWorktree(worktree: WorktreeInfo, cleanup: boolean): Promise<string> {
	if (!existsSync(worktree.path)) return `Worktree ${worktree.path} no longer exists (branch ${worktree.branch}).`;
	try {
		const dirty = (await git(worktree.path, "status", "--porcelain")).split("\n").filter(Boolean).length;
		const commits = Number(await git(worktree.path, "rev-list", "--count", `${worktree.base}..HEAD`));
		if (dirty === 0 && commits === 0) {
			if (!cleanup) return `No changes yet on branch ${worktree.branch} (worktree ${worktree.path}).`;
			const top = await git(worktree.path, "rev-parse", "--path-format=absolute", "--git-common-dir");
			await git(worktree.path, "worktree", "remove", "--force", worktree.path);
			await git(join(top, ".."), "branch", "-D", worktree.branch).catch(() => {});
			return "No changes were made; its worktree was removed.";
		}
		const stat = await git(worktree.path, "diff", "--stat", worktree.base).catch(() => "");
		return [
			`Changes are on branch ${worktree.branch} (${commits} commit${commits === 1 ? "" : "s"} since ${worktree.base.slice(0, 10)}` +
				`${dirty > 0 ? `, ${dirty} uncommitted file${dirty === 1 ? "" : "s"}` : ""}) in worktree ${worktree.path}.`,
			stat,
			`Review with \`git diff ${worktree.base.slice(0, 10)}...${worktree.branch}\`, merge with \`git merge ${worktree.branch}\` ` +
				`from the main checkout, and remove it with \`git worktree remove ${worktree.path}\`.`,
		]
			.filter(Boolean)
			.join("\n");
	} catch (error) {
		return `Could not inspect worktree ${worktree.path}: ${error instanceof Error ? error.message : String(error)}`;
	}
}
