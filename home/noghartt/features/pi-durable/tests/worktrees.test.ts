// Subagent worktrees: a failed `git twig new` (or any other helper git) explains itself instead of drowning the reason in
// checkout progress, twig gets no option it would take as a reason to give up its copy-on-write path, and a failed
// creation undoes only its own leftovers. A stand-in `git` first on PATH fails or records the calls and hands everything
// else to the real one. No network: package.nix runs this in the install check.

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, test } from "node:test";
import { promisify } from "node:util";
import { ensureWorktree, gitFailure, summarizeWorktree } from "./worktrees.ts";

const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const before = { PATH: process.env.PATH, PI_DURABLE_TWIG: process.env.PI_DURABLE_TWIG };

afterEach(() => {
	for (const [name, value] of Object.entries(before)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

/** A repository with one commit, and a directory for a `git` stand-in that goes first on PATH. */
function fixture() {
	const top = mkdtempSync(join(tmpdir(), "pi-durable-worktrees-"));
	const repo = join(top, "repo");
	execFileSync(REAL_GIT, ["init", "-q", "-b", "main", repo]);
	execFileSync(REAL_GIT, ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "first"]);
	const bin = join(top, "bin");
	mkdirSync(bin);
	process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
	/** The stand-in: `script` sees the arguments and may exit; what it does not handle runs the real git. */
	const fakeGit = (script: string) => {
		writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(join(top, "calls"))}\n${script}\nexec ${JSON.stringify(REAL_GIT)} "$@"\n`);
		chmodSync(join(bin, "git"), 0o755);
	};
	const calls = () => (existsSync(join(top, "calls")) ? readFileSync(join(top, "calls"), "utf8").trim().split("\n") : []);
	return { top, repo, fakeGit, calls };
}

/** What git printed at the end of a full disk during a big checkout: meters a `\r` apart, then the reason. */
const NO_SPACE = `printf 'Preparing worktree (new branch '"'"'b'"'"')\\n' >&2
i=0
while [ $i -lt 100 ]; do
	printf 'Updating files: %3d%% (%d/114875)\\r' "$i" "$((i * 1148))" >&2
	i=$((i + 5))
done
printf 'Filtering content: 100%% (3/3), done.\\r\\nUpdating files: 100%% (114875/114875), done.\\n' >&2
printf "fatal: cannot create directory at 'src/deep': No space left on device\\n" >&2
exit 128`;

test("a failed git twig new names the command and the reason, not the checkout progress", async () => {
	const { top, repo, fakeGit, calls } = fixture();
	fakeGit(`case " $* " in *" twig new "*) ${NO_SPACE} ;; esac`);
	await assert.rejects(
		() => ensureWorktree(repo, join(top, "session"), "1795968931933-test", "t1"),
		(error: Error) => {
			assert.match(error.message, /^Command failed: git -C \S*repo twig new -b pi-durable\/1795968931933-t1 \S*worktrees\/t1 [0-9a-f]{40}\n/u);
			assert.match(error.message, /fatal: cannot create directory at 'src\/deep': No space left on device$/u);
			assert.match(error.message, /Preparing worktree \(new branch/u, "the other lines git printed stay");
			assert.doesNotMatch(error.message, /Updating files|Filtering content|\d+%|\r/u);
			assert.ok(error.message.length < 600, `${error.message.length} characters`);
			assert.match((error as Error & { stderr: string }).stderr, /Updating files/u, "the raw stderr stays on the error for callers");
			return true;
		},
	);
	assert.equal(calls().filter((call) => call.includes("twig")).length, 1, "a real failure is twig's, with no second try");
});

test("only the last lines of a long output stay", () => {
	const lines = Array.from({ length: 50 }, (_, index) => `warning: line ${index}`);
	const error = Object.assign(new Error("Command failed: git x\nignored"), { cmd: "git x", code: 1, stderr: `${lines.join("\n")}\nfatal: the reason\n`, stdout: "" });
	const kept = gitFailure(error).message.split("\n");
	assert.equal(kept[0], "Command failed: git x");
	assert.equal(kept.length, 21);
	assert.equal(kept.at(-1), "fatal: the reason");
	assert.equal(kept[1], "warning: line 31");
});

test("a failure without stderr says what happened: stdout, Node's own message, or the exit", async () => {
	const out = Object.assign(new Error("Command failed: git x\n"), { cmd: "git x", code: 2, stderr: "", stdout: "Updating files: 3% (1/30)\rnothing to do\n" });
	assert.equal(gitFailure(out).message, "Command failed: git x\nnothing to do");
	assert.equal(gitFailure(Object.assign(new Error("Command failed: git y\n"), { cmd: "git y", code: 7, stderr: "", stdout: "" })).message, "Command failed: git y\nexit 7, no output");
	assert.equal(
		gitFailure(Object.assign(new Error("Command failed: git z\n"), { cmd: "git z", code: null, signal: "SIGKILL", stderr: "", stdout: "" })).message,
		"Command failed: git z\nkilled by SIGKILL",
	);
	const missing = await promisify(execFile)("pi-durable-no-such-program", ["arg"]).then(
		() => undefined,
		(error: unknown) => gitFailure(error),
	);
	assert.match(missing!.message, /^Command failed: pi-durable-no-such-program arg\nspawn pi-durable-no-such-program ENOENT$/u);
	const plain = new Error("not a process");
	assert.equal(gitFailure(plain), plain, "an error that is no failed command is left as it is");
});

test("the other helper failures in a worktree are as readable", async () => {
	const { top, repo, fakeGit } = fixture();
	const { worktree } = await ensureWorktree(repo, join(top, "session"), "1795968931933-test", "t2");
	assert.ok(existsSync(join(worktree.path, ".git")), "a worktree is made (through twig or git)");
	fakeGit(`case " $* " in *" status "*) ${NO_SPACE} ;; esac`);
	const summary = await summarizeWorktree(worktree, true);
	assert.match(summary, /^Could not inspect worktree \S+t2: Command failed: git -C \S+t2 status --porcelain\nPreparing worktree/u);
	assert.match(summary, /No space left on device$/u);
	assert.doesNotMatch(summary, /Updating files|\d+%/u);
});

test("without twig, git worktree add takes over, quietly; twig itself gets no --quiet", async () => {
	const { top, repo, fakeGit, calls } = fixture();
	fakeGit(`case " $* " in *" twig new "*) echo "git: 'twig' is not a git command. See 'git --help'." >&2; exit 1 ;; esac`);
	const { worktree } = await ensureWorktree(repo, join(top, "session"), "1795968931933-test", "t3");
	assert.ok(existsSync(join(worktree.path, ".git")));
	const made = calls().filter((call) => / (twig new|worktree add) /u.test(call));
	assert.equal(made.length, 2);
	// Twig 0.8 takes an option it does not know as a reason to fall back to a full checkout.
	assert.match(made[0]!, / twig new -b pi-durable\/1795968931933-t3 /u);
	assert.doesNotMatch(made[0]!, /--quiet/u);
	assert.match(made[1]!, / worktree add --quiet -b pi-durable\/1795968931933-t3 /u);
	// A git worktree add that fails is as readable.
	const failing = fixture();
	failing.fakeGit(`case " $* " in *" twig new "*) echo "git: 'twig' is not a git command." >&2; exit 1 ;; *" worktree add "*) ${NO_SPACE} ;; esac`);
	await assert.rejects(
		() => ensureWorktree(failing.repo, join(failing.top, "session"), "1795968931933-test", "t4"),
		(error: Error) => {
			assert.match(error.message, /^Command failed: git -C \S+ worktree add --quiet -b \S+ \S+ [0-9a-f]{40}\n/u);
			assert.match(error.message, /No space left on device$/u);
			assert.doesNotMatch(error.message, /Updating files|\d+%/u);
			return true;
		},
	);
});

test("a checkout that died half-way leaves nothing a rerun would take for a worktree", async () => {
	const { top, repo, fakeGit } = fixture();
	const session = join(top, "session");
	const path = join(session, "worktrees", "t2");
	// The real worktree gets registered and half filled, then the disk is full.
	fakeGit(`case " $* " in *" twig new "*)
	${JSON.stringify(REAL_GIT)} -C ${JSON.stringify(repo)} worktree add -q -b pi-durable/1795968931933-t2 ${JSON.stringify(path)} HEAD
	${NO_SPACE} ;; esac`);
	await assert.rejects(() => ensureWorktree(repo, session, "1795968931933-test", "t2"), /No space left on device/u);
	assert.equal(existsSync(path), false, "the half-made directory is gone");
	const branches = execFileSync(REAL_GIT, ["-C", repo, "branch", "--list", "pi-durable/*"], { encoding: "utf8" });
	assert.equal(branches.trim(), "", "and so is the branch it cut");
	// The rerun makes a real worktree rather than returning the broken one.
	fakeGit("");
	const { worktree } = await ensureWorktree(repo, session, "1795968931933-test", "t2");
	assert.equal(execFileSync(REAL_GIT, ["-C", worktree.path, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim(), "pi-durable/1795968931933-t2");
});

test("a branch with commits of its own survives a failed creation", async () => {
	const { top, repo, fakeGit } = fixture();
	execFileSync(REAL_GIT, ["-C", repo, "branch", "pi-durable/1795968931933-t3"]);
	execFileSync(REAL_GIT, ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "second"]);
	execFileSync(REAL_GIT, ["-C", repo, "branch", "-f", "pi-durable/1795968931933-t3", "HEAD"]);
	execFileSync(REAL_GIT, ["-C", repo, "reset", "-q", "--hard", "HEAD~1"]);
	fakeGit(`case " $* " in *" twig new "*) ${NO_SPACE} ;; esac`);
	await assert.rejects(() => ensureWorktree(repo, join(top, "session"), "1795968931933-test", "t3"), /No space left on device/u);
	const branches = execFileSync(REAL_GIT, ["-C", repo, "branch", "--list", "pi-durable/*"], { encoding: "utf8" });
	assert.match(branches, /pi-durable\/1795968931933-t3/u);
});

test("a registered leftover git cannot remove is cleared without pruning the user's other worktrees", async () => {
	const { top, repo, fakeGit, calls } = fixture();
	// Another worktree whose directory is away for now (an unmounted volume): only its owner may prune it.
	const away = join(top, "away");
	execFileSync(REAL_GIT, ["-C", repo, "worktree", "add", "-q", "-b", "away", away, "HEAD"]);
	rmSync(away, { recursive: true, force: true });
	const session = join(top, "session");
	const path = join(session, "worktrees", "t5");
	// Registered, then the checkout dies before the `.git` file is valid: `git worktree remove` refuses such a directory.
	fakeGit(`case " $* " in *" twig new "*)
	${JSON.stringify(REAL_GIT)} -C ${JSON.stringify(repo)} worktree add -q -b pi-durable/1795968931933-t5 ${JSON.stringify(path)} HEAD
	rm -f ${JSON.stringify(join(path, ".git"))}
	${NO_SPACE} ;; esac`);
	await assert.rejects(() => ensureWorktree(repo, session, "1795968931933-test", "t5"), /No space left on device/u);
	assert.equal(existsSync(path), false, "the half-made directory is gone");
	const list = execFileSync(REAL_GIT, ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8" });
	assert.doesNotMatch(list, /worktrees\/t5/u, "its registration is gone");
	assert.match(list, /\/away\n/u, "the missing unrelated worktree is still registered");
	assert.equal(calls().filter((call) => /worktree prune/u.test(call)).length, 0);
	const branches = execFileSync(REAL_GIT, ["-C", repo, "branch", "--list", "pi-durable/*"], { encoding: "utf8" });
	assert.equal(branches.trim(), "", "the branch it cut is gone");
	fakeGit("");
	const { worktree } = await ensureWorktree(repo, session, "1795968931933-test", "t5");
	assert.ok(existsSync(join(worktree.path, ".git")), "and a rerun makes a real worktree");
});
