import type { Context } from "@earendil-works/chord/context";
import { defineExtension, type PromptInput, section } from "@earendil-works/pi-durable";
import { buildSystemPromptSections } from "#pi/core/system-prompt.js";
import { bashToolSystemPromptContribution } from "#pi/core/tools/bash.js";
import { editToolSystemPromptContribution } from "#pi/core/tools/edit.js";
import { readToolSystemPromptContribution } from "#pi/core/tools/read.js";
import { writeToolSystemPromptContribution } from "#pi/core/tools/write.js";
import { antigravitySystemPromptContribution } from "./antigravity.ts";
import { profileOf } from "./capabilities.ts";
import { allowsSkill } from "./profiles.ts";
import type { PiResources } from "./resources.ts";
import { createRexContext, inRex } from "./rex.ts";
import { SandboxExecutionEnv } from "./sandbox-env.ts";
import { envPolicy } from "./shell-env.ts";
import { answersToParent, Identity } from "./state.ts";

/**
 * When a code mode script beats plain tool calls: whenever the calls depend on each other's output, would flood the
 * context, wait for something, or repeat over many items. A subagent is told never to poll in one: a polling script holds
 * one of the few code mode workers every subagent of the session shares. Where to wait instead is said only to one with
 * bash (the research agents have none, and would look for a bash call they cannot make).
 */
function codemodeGuideline(subagent: boolean, bash: boolean): string {
	return [
		"Prefer one codemode script over a chain of tool calls when: the next step depends on a previous output (grep, then read the hits or slices around the matches); output may be large (filter or aggregate in the script and return only what matters instead of cat, full or paged reads); " +
			(subagent
				? ""
				: "you poll (loop over a bash sleep and a check, or over swarm_wait/read_board, and return only the final or new state; scripts have no timers); ") +
			"the same change goes to many files; calls are independent (Promise.all); or many screenshots or images need judging (models.classify instead of reading each).",
		"Use plain tool calls for a single simple call.",
		...(subagent
			? [
					"Never poll in a script (a loop over a sleep and a check): it holds one of the few code mode workers all subagents share" +
						(bash ? "; wait in one blocking bash call instead." : "."),
				]
			: []),
	].join(" ");
}

export const CODEMODE_GUIDELINE = codemodeGuideline(false, true);
/** A subagent's code mode rule: no polling, and with `bash`, the blocking bash call to wait in. */
export const subagentCodemodeGuideline = (bash: boolean): string => codemodeGuideline(true, bash);

/**
 * How a subagent waits (see `answersToParent`): its turn ending is its answer, so ending it to wait on a watcher hands
 * its parent a "still waiting" answer (a foreground call's result, or a report that wakes a background one's parent), and
 * a sleep per tool call rereads its whole context each time. Under bash, since many subagents have no watch.
 */
const SUBAGENT_WAIT =
	"You are a subagent: your turn ending is your answer, which reaches your parent at once (as your call's result, or as a report when you run in the background), so never end it to wait for something. " +
	"Run a long command (a test suite, a build, a CI run) as one blocking bash call with a timeout that fits it, its output in a log and only the tail printed with the command's own exit status: `cmd >/tmp/<name>.log 2>&1; s=$?; tail -n 80 /tmp/<name>.log; exit $s`. " +
	"A wait-until-ready loop inside that one call is fine; never poll with a sleep and a check per tool call, nor with a polling codemode script.";

/** A subagent's watch guidelines, in place of main's: watch only what runs beside its work, and stop it before answering. */
const SUBAGENT_WATCH = [
	"Use watch only for what runs beside your work (a dev or app server), never & or nohup in bash: wait for it to come up inside one blocking bash call, read its output with conversations read <name>, and stop it with conversations stop <name> before you answer. Watchers still running when you answer are stopped then.",
];

/** Inside Rex, for a subagent: a pane for a server the user may want to see, not for jobs it waits on. */
const SUBAGENT_PANE =
	"Inside Rex, give such a server watch pane: true when the user may want to watch it: it runs in a tab of its own, closed when the watcher stops.";

const CONTRIBUTIONS = {
	read: readToolSystemPromptContribution,
	bash: {
		...bashToolSystemPromptContribution,
		guidelines: [
			...bashToolSystemPromptContribution.guidelines,
			"To make a git worktree yourself, use `git twig new` (same arguments as `git worktree add`, copy-on-write files) instead of `git worktree add`.",
			// Prompt evals (write-new-file): models otherwise create files with `mkdir -p && printf >`, which skips write's checkpoint and card.
			"Create and change files with write and edit, not through bash (no redirection, heredocs, tee or sed -i into files you are authoring).",
		],
	},
	edit: editToolSystemPromptContribution,
	write: writeToolSystemPromptContribution,
	antigravity: antigravitySystemPromptContribution,
	subagent: {
		snippet: "Delegate a self-contained task to a subagent (an agent's model and instructions), waiting or in the background",
		guidelines: [
			"Delegate for breadth (independent pieces at once: wide searches, research, exploring a codebase, separate changes by workers with isolation worktree), for a fresh mind (reviewing or verifying your own work, an analysis that must not inherit this conversation's assumptions), or to keep large output out of this conversation. Do it yourself when a few direct tool calls would do or the work needs this conversation's context.",
			"A subagent sees only its task: give the goal, the context it needs (paths, findings, decisions) and the constraints, and say what its answer must contain and in what shape (e.g. a verdict, findings with path:line, what it verified): vague or misread answers are where delegation usually fails. Most agents define their own answer (general does not): add only what this task needs in it.",
		],
	},
	parallel: {
		snippet: "Run several independent tasks at once, one subagent each, and get all answers back",
		guidelines: [
			"Use parallel instead of consecutive subagent calls when tasks do not depend on each other; give subagents that change files isolation worktree.",
		],
	},
	sandbox_run: {
		snippet: "Run one command in a fresh sandbox VM (default kind job), optionally seeded with the repo, and download artifacts",
		guidelines: [],
	},
	sandbox_pull: {
		snippet: "Bring a sandbox's git branches into the local repository as sbx/<sandbox>/<branch>",
		guidelines: [],
	},
	watch: {
		snippet:
			"Start a background task or watcher (a command, with exit or output match; file changes; a timer) that wakes you with a message",
		guidelines: [
			"Use watch for long-running commands (test suites, builds, servers) instead of blocking bash; end your turn and act on the report when it arrives.",
			"Run a process that should keep running (a dev or app server, a file watcher) as a watch command, never with & or nohup in bash: pattern on its ready line wakes you once it is up, conversations read <name> shows its output so far, conversations stop <name> ends it.",
		],
	},
	conversations: {
		snippet: "List, message, read, or stop this session's other agents (main, branches, subagents) and watchers",
		guidelines: [],
	},
	sessions: {
		snippet: "List, read (also at a label), or message other pi-durable sessions on this machine",
		guidelines: [],
	},
	todo: {
		snippet: "Plan and track multi-step work as a todo list shared with your subagents and swarm members (see the todo section)",
		guidelines: [],
	},
	// Only while the conversation has code mode (`src/codemode.ts`): models rarely reach for it unprompted, and chain
	// grep -> read, page through long output, or poll with sleep instead.
	codemode: {
		snippet: "Run a JavaScript script that calls the other tools (tools.<name>(args)) and models.*; only its output reaches you",
		guidelines: [CODEMODE_GUIDELINE],
	},
};

/**
 * Models default to offering the obvious next step as a question ("Should I watch the PR's CI?"), which stalls work the
 * user already wants done; this sets the default to acting, with asking kept for what is hard to undo or truly theirs.
 */
const AGENCY = [
	"Act on the clear next step instead of asking whether to: when it follows from the request (watch the CI of a PR you opened and fix what fails, run the tests or the build after a change, act on a watcher's report, re-run a flaky check), do it and say what you did. The user says when they do not want something.",
	"Ask first only for what is destructive or hard to undo (deleting data or branches, force-pushing, rewriting shared history, applying system changes, spending money, posting or replying where other people read it), or for a real decision the request and the repo leave open.",
	"Do not end a turn with an offer like \"Should I ...?\" or \"Want me to ...?\" for work you can do: do it, or end because you are done or blocked on the user, and say which.",
	"Repository and user rules that restrict actions (no autonomous system switches, no PR replies without permission) still apply.",
].join("\n");

/** For conversations whose tools run in a sandbox: what it is, its network, ports, and what comes back. */
export const SANDBOX_SECTION = section("sandbox", (input) =>
	input.env instanceof SandboxExecutionEnv ? input.env.describe() : undefined,
);

/**
 * Said while the scrub is on (`src/shell-env.ts`): a model whose command fails for want of an API key otherwise tends to
 * go looking for it in dotfiles and keychains, which is the leak the scrub prevents.
 */
const SCRUBBED =
	"Variables named like secrets (with KEY, SECRET, TOKEN, PASSWORD, PASSWD or CREDENTIAL in the name) are left out of your commands' environment on purpose. Do not look for them in files, keychains or shell configs; when a command needs one, say so and ask the user.";

/** Inside Rex: the watch tool's `pane` (`src/watch.ts`), so jobs the user cares about run where they can see them. */
const PANE =
	"Inside Rex, give watch pane: true for a job the user may want to watch (a test suite, a build, a dev server): it runs in a tab of its own, so they see it live and it survives a restart. Give a rerun the same name, which replaces the finished tab instead of adding one.";

/** pi's section order; `buildSystemPromptSections()` omits the ones without content. */
const KEYS = ["preamble", "tools", "rules", "docs", "project_context", "skills", "cwd"] as const;

/**
 * pi's system prompt as one extension: the sections of `buildSystemPromptSections()` for the request's tools and the
 * conversation's directory. Context files and skills come from pi's resource loader for the session's directory, read
 * at each request, so `/reload` and `/trust` reach the next one; skills marked `disable-model-invocation` stay out, and
 * so do skills the conversation's profile leaves out.
 */
export function createPiPrompt(resources: PiResources) {
	const load = async (input: PromptInput, context: Context) => {
		const profile = await profileOf(input.read, input.conversationId, context);
		return {
			contextFiles: resources.contextFiles,
			skills: resources.skills.filter((skill) => !skill.disableModelInvocation && allowsSkill(profile, skill.name)),
		};
	};
	// The sections of one request render from one build.
	const built = new WeakMap<PromptInput, Promise<Record<string, string>>>();
	const build = (input: PromptInput, context: Context): Promise<Record<string, string>> => {
		let sections = built.get(input);
		if (sections === undefined) {
			sections = buildSections(input, context);
			built.set(input, sections);
		}
		return sections;
	};
	const buildSections = async (input: PromptInput, context: Context): Promise<Record<string, string>> => {
		const cwd = input.env?.cwd ?? input.agent.cwd ?? resources.cwd;
		const selectedTools = input.agent.tools.map((tool) => tool.name);
		// Main's waiting guidance (end the turn, a watcher wakes you) is wrong for a subagent, whose turn ending is its answer.
		const subagent = answersToParent(await input.read.snapshot(Identity, input.conversationId, context));
		const snippets: Record<string, string> = {};
		const guidelines: Record<string, string[]> = {};
		for (const name of selectedTools) {
			const contribution = CONTRIBUTIONS[name as keyof typeof CONTRIBUTIONS];
			if (contribution === undefined) continue;
			snippets[name] = contribution.snippet;
			guidelines[name] = [...contribution.guidelines];
		}
		if (subagent) {
			if (guidelines.bash !== undefined) guidelines.bash.push(SUBAGENT_WAIT);
			if (guidelines.watch !== undefined) guidelines.watch = [...SUBAGENT_WATCH];
			if (guidelines.codemode !== undefined) guidelines.codemode = [subagentCodemodeGuideline(guidelines.bash !== undefined)];
		}
		if (guidelines.bash !== undefined && envPolicy().enabled) guidelines.bash.push(SCRUBBED);
		if (guidelines.watch !== undefined && inRex() && !(input.env instanceof SandboxExecutionEnv)) {
			guidelines.watch.push(subagent ? SUBAGENT_PANE : PANE);
		}
		return buildSystemPromptSections({
			cwd,
			selectedTools,
			toolSnippets: snippets,
			toolGuidelines: guidelines,
			...(await load(input, context)),
		});
	};
	const rex = createRexContext();
	return defineExtension({
		name: "pi-prompt",
		sections: [
			// The built sections carry their own tags.
			...KEYS.flatMap((key) => {
				const piSection = section(key, async (input, context) => (await build(input, context))[key], { tag: false });
				return key === "rules" ? [piSection, section("agency", () => AGENCY)] : [piSection];
			}),
			// In a sandbox (`src/sandbox.ts`): that the tools run on another machine, its network, ports, and what comes back.
			SANDBOX_SECTION,
			// Inside a Rex terminal: which Rex session and pane this is, and how to drive Rex (`src/rex.ts`). Not in a
			// sandbox, whose commands cannot reach the Rex server.
			...(rex === undefined
				? []
				: [section("rex", (input, context) => (input.env instanceof SandboxExecutionEnv ? undefined : rex(input, context)))]),
		],
	});
}
