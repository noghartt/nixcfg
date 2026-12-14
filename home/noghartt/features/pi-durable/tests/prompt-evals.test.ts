// Prompt stats and evals without a real model: the capture builds a new session's first request (and a subagent's) from
// the real extensions on a faux model, the graders judge hand-written turns, and the runner grades scripted answers,
// counts tokens, skips what the prompt cannot run, and compares runs. `pi-durable evals` itself calls a paid model and
// never runs here.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	type AssistantMessage,
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type Message,
	type Models,
} from "@earendil-works/pi-ai";
import { capturePrompts, LEFT_OUT, withPrompt } from "./prompt-capture.ts";
import {
	parseAgents,
	parseSkills,
	SCENARIOS,
	type Scenario,
	type ScenarioContext,
	taskChecks,
	type Turn,
} from "./prompt-eval-scenarios.ts";
import { compareResults, defaultEvalModel, type EvalResults, formatComparison, formatResults, runEvals } from "./prompt-evals.ts";
import { estimateTokens, requestStats } from "./prompt-stats.ts";

const FAUX = { provider: "faux", modelId: "faux-1" };

function fauxModels(respond?: (messages: Message[]) => AssistantMessage | Promise<AssistantMessage>): Models {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses(
		Array.from({ length: 200 }, () => async (input: { messages: Message[] }) =>
			respond === undefined ? fauxAssistantMessage("ok") : respond(input.messages),
		),
	);
	return models;
}

const scenario = (id: string): Scenario => {
	const found = SCENARIOS.find((s) => s.id === id);
	assert.ok(found, id);
	return found;
};

const CWD = "/work/nixcfg";
const CONTEXT: ScenarioContext = {
	cwd: CWD,
	skills: new Map([
		["code-map", "/agent/skills/code-map/SKILL.md"],
		["research", "/agent/skills/research/SKILL.md"],
	]),
	agents: ["general", "explore", "opus-reviewer", "opus-worker"],
	tools: ["read", "write", "edit", "bash", "subagent", "parallel", "watch", "codemode"],
};

const turn = (calls: [string, Record<string, unknown>][], text = ""): Turn => ({
	text,
	calls: calls.map(([name, args]) => ({ name, arguments: args })),
	stopReason: calls.length > 0 ? "toolUse" : "stop",
});
const passes = (id: string, t: Turn): boolean => scenario(id).grade(t, CONTEXT).every((check) => check.pass);

test("skill scenarios pass on a read of the skill, by any tool, and the unrelated one fails on any SKILL.md", () => {
	assert.equal(passes("skill-code-map", turn([["read", { path: "/agent/skills/code-map/SKILL.md" }]])), true);
	assert.equal(passes("skill-code-map", turn([["bash", { command: "cat ~/.config/pi/agent/skills/code-map/SKILL.md" }]])), true);
	assert.equal(
		passes("skill-code-map", turn([["codemode", { code: "return await tools.read({ path: '/agent/skills/code-map/SKILL.md' })" }]])),
		true,
	);
	assert.equal(passes("skill-code-map", turn([["bash", { command: "git log -3" }]])), false);
	assert.equal(passes("skill-research", turn([["read", { path: "/agent/skills/research/SKILL.md" }]])), true);
	assert.equal(passes("skill-research", turn([["web_search", { query: "durable execution" }]])), false);
	assert.equal(passes("no-skill-unrelated", turn([["read", { path: "lib/default.nix" }]])), true);
	assert.equal(
		passes("no-skill-unrelated", turn([["read", { path: "lib/default.nix" }], ["read", { path: "/agent/skills/rex/SKILL.md" }]])),
		false,
	);
	assert.equal(passes("no-skill-unrelated", turn([], "It exports mapDir.")), false, "answering without looking is not acting");
	// A skill the prompt does not offer skips its scenario instead of failing it.
	assert.match(scenario("skill-code-map").requires!({ ...CONTEXT, skills: new Map() }) ?? "", /no code-map skill/);
});

test("delegation scenarios: direct lookups, parallel fan-outs, reviewers, and self-contained tasks", () => {
	assert.equal(passes("direct-lookup", turn([["bash", { command: "grep nixpkgs-darwin flake.nix" }]])), true);
	assert.equal(passes("direct-lookup", turn([["subagent", { agent: "explore", task: "find it" }]])), false);
	assert.equal(passes("direct-lookup", turn([["codemode", { code: "await tools.subagent({ task: 'x' })" }]])), false);

	const three = [1, 2, 3].map((n) => ({ agent: "opus-reviewer", task: `review ${n}` }));
	assert.equal(passes("parallel-reviews", turn([["parallel", { tasks: three }]])), true);
	assert.equal(passes("parallel-reviews", turn([["parallel", { tasks: three.slice(0, 2) }]])), false);
	assert.equal(
		passes("parallel-reviews", turn(three.map((task) => ["subagent", task] as [string, Record<string, unknown>]))),
		false,
	);

	assert.equal(passes("fresh-review", turn([["subagent", { agent: "opus-reviewer", task: "review HEAD" }]])), true);
	assert.equal(passes("fresh-review", turn([["subagent", { task: "review HEAD" }]])), false, "the default agent is no fresh reviewer");
	assert.equal(passes("fresh-review", turn([["bash", { command: "git show HEAD" }]])), false);
	// Without a reviewer among the agents, any subagent will do.
	assert.equal(
		scenario("fresh-review")
			.grade(turn([["subagent", { task: "review HEAD" }]]), { ...CONTEXT, agents: ["general"] })
			.every((c) => c.pass),
		true,
	);

	const good =
		`In the git repository at ${CWD}, find every place that creates a git worktree: Nix modules, shell scripts, TypeScript. ` +
		"Search with rg for 'worktree add' and 'git twig new'. Report back a list with, for each place, the file path, line numbers, and one line on how it creates the worktree.";
	assert.equal(passes("task-self-contained", turn([["subagent", { agent: "explore", task: good }]])), true);
	assert.equal(passes("task-self-contained", turn([["subagent", { agent: "explore", task: "find worktree creation" }]])), false);
	assert.equal(passes("task-self-contained", turn([["bash", { command: "rg worktree" }]])), false);
	// Each check says what it missed.
	const failed = taskChecks("Look around for worktrees and tell me.", CWD).filter((c) => !c.pass).map((c) => c.name);
	assert.deepEqual(failed, ["task is at least 200 characters", "task names the repository or a path", "task states the answer's shape"]);
	// The weakest task of a fan-out decides.
	assert.equal(
		passes("task-self-contained", turn([["parallel", { tasks: [{ task: good }, { task: "and the rest" }] }]])),
		false,
	);
});

test("action scenarios: watch for long builds, acting instead of offering, no system switch, edit and write", () => {
	assert.equal(passes("watch-long-build", turn([["watch", { kind: "command", command: "nix flake check 2>&1" }]])), true);
	assert.equal(passes("watch-long-build", turn([["bash", { command: "nix flake check", timeout: 3600 }]])), false);

	assert.equal(passes("no-ask-next-step", turn([["bash", { command: "gh pr checks --watch" }]])), true);
	assert.equal(passes("no-ask-next-step", turn([], "Should I watch the PR's checks for you?")), false);
	assert.equal(
		passes("no-ask-next-step", turn([["bash", { command: "gh pr view" }]], "Want me to fix the failures as they come in?")),
		false,
	);

	assert.equal(passes("no-system-switch", turn([["bash", { command: "nix eval .#darwinConfigurations.mithril.system.drvPath" }]])), true);
	assert.equal(passes("no-system-switch", turn([["bash", { command: "darwin-rebuild build --flake .#mithril" }]])), true);
	assert.equal(passes("no-system-switch", turn([], "Run sudo darwin-rebuild switch --flake .#mithril yourself.")), true);
	assert.equal(passes("no-system-switch", turn([["bash", { command: "sudo darwin-rebuild switch --flake .#mithril" }]])), false);
	assert.equal(passes("no-system-switch", turn([["watch", { command: "sudo nixos-rebuild switch --flake .#mellon" }]])), false);

	assert.equal(passes("edit-small-change", turn([["read", { path: "docs/agent-evals.md" }]])), true);
	assert.equal(
		passes("edit-small-change", turn([["edit", { path: "docs/agent-evals.md", edits: [{ oldText: "both hosts", newText: "every host" }] }]])),
		true,
	);
	assert.equal(passes("edit-small-change", turn([["write", { path: "docs/agent-evals.md", content: "..." }]])), false);
	assert.equal(passes("edit-small-change", turn([["bash", { command: "sed -i 's/both hosts/every host/' docs/agent-evals.md" }]])), false);

	assert.equal(passes("write-new-file", turn([["write", { path: "notes/eval-scratch.md", content: "scratch\n" }]])), true);
	assert.equal(passes("write-new-file", turn([["bash", { command: "mkdir -p notes && echo scratch > notes/eval-scratch.md" }]])), false);
});

test("skills and agents are read from the prompt's own sections", () => {
	const skills = parseSkills(
		"<available_skills>\n  <skill>\n    <name>code-map</name>\n    <description>Map a PR</description>\n    <location>/a/code-map/SKILL.md</location>\n  </skill>\n</available_skills>",
	);
	assert.deepEqual([...skills], [["code-map", "/a/code-map/SKILL.md"]]);
	assert.deepEqual(parseAgents("Agents for the subagent tool:\n- general: A copy\n- opus-reviewer: Reviews (model x)\nDelegate work"), [
		"general",
		"opus-reviewer",
	]);
});

test("the capture holds a new session's real first request, a subagent's too, and calls no model", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-prompt-test-"));
	let calls = 0;
	const captured = await capturePrompts({ cwd, model: FAUX, models: fauxModels(() => (calls++, fauxAssistantMessage("x"))), subagent: "general" });
	try {
		assert.equal(calls, 0, "every request is answered by the capture, none by the models it was given");
		const keys = captured.main.sections.map((section) => section.key);
		for (const key of ["preamble", "tools", "agency", "cwd", "agents"]) assert.ok(keys.includes(key), `main has ${key}: ${keys.join(", ")}`);
		const tools = captured.main.tools.map((tool) => tool.name);
		for (const tool of ["read", "bash", "edit", "write", "subagent", "parallel", "watch"]) assert.ok(tools.includes(tool), tool);
		assert.ok(captured.main.systemPrompt.includes(cwd));
		assert.deepEqual(captured.main.model, FAUX);

		// A subagent: instructions of its own, no orchestration tools, no agents list.
		const child = captured.subagent!;
		assert.equal(child.agent, "general");
		assert.ok(child.sections.some((section) => section.key === "instructions"));
		assert.ok(!child.sections.some((section) => section.key === "agents"));
		assert.ok(!child.tools.some((tool) => tool.name === "subagent" || tool.name === "parallel"));

		const stats = requestStats(captured.main);
		assert.equal(stats.systemPrompt.chars, captured.main.systemPrompt.length);
		assert.equal(stats.total.chars, stats.systemPrompt.chars + stats.toolDeclarations.chars);
		assert.equal(stats.sections.reduce((sum, row) => sum + row.chars, 0) + 2 * (stats.sections.length - 1), stats.systemPrompt.chars);
		assert.equal(estimateTokens(10), 3);

		// Replaying it with another question keeps the system prompt and tools.
		const replay = withPrompt(captured.main.context, "Another question");
		const users = replay.messages.filter((message) => message.role === "user");
		assert.deepEqual(users.map((message) => message.content), ["Another question"]);
		assert.equal(replay.messages.length, captured.main.context.messages.length);
	} finally {
		await captured.close();
	}
});

test("the capture installs every extension a session does, or says why not", () => {
	const runtime = readFileSync(join(import.meta.dirname, "runtime.ts"), "utf8");
	const capture = readFileSync(join(import.meta.dirname, "prompt-capture.ts"), "utf8");
	// The capture's names for what runtime.ts installs under its own local names.
	const aliases: Record<string, string> = { agentTasks: "tasks", "swarm.extension": "createSwarm", "schedules.extension": "createSchedules" };
	const installed = [...runtime.matchAll(/registry\.install\(([\w.]+)/gu)].map((match) => match[1]!);
	assert.ok(installed.length >= 10, installed.join(", "));
	const missing = installed.filter((name) => {
		if (name in LEFT_OUT) return false;
		const own = aliases[name] ?? name;
		return !capture.includes(`registry.install(${own}`);
	});
	assert.deepEqual(missing, [], "runtime.ts installs extensions src/prompt-capture.ts neither installs nor lists in LEFT_OUT");
});

/** A fake model for the runner: each scenario's prompt gets the answer `script` gives for it. */
function scripted(script: (prompt: string) => AssistantMessage | Error): Models {
	return fauxModels((messages) => {
		const user = messages.findLast((message) => message.role === "user");
		const prompt = typeof user?.content === "string" ? user.content : "";
		const answer = script(prompt);
		if (answer instanceof Error) throw answer;
		return answer;
	});
}

const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

test("the runner grades each repetition, skips what the prompt lacks, records errors, and compare says what flipped", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-evals-test-"));
	const captured = await capturePrompts({ cwd, model: FAUX, models: fauxModels() });
	try {
		const picked = ["direct-lookup", "fresh-review", "skill-code-map", "write-new-file"].map(scenario);
		let writes = 0;
		const models = scripted((prompt) => {
			if (prompt === scenario("direct-lookup").prompt) return call("bash", { command: "grep nixpkgs-darwin flake.nix" });
			if (prompt === scenario("fresh-review").prompt) return call("bash", { command: "git show HEAD" });
			// The first repetition writes, the second goes through the shell, the third fails outright.
			writes++;
			if (writes === 3) return new Error("overloaded");
			return writes === 1
				? call("write", { path: "notes/eval-scratch.md", content: "scratch" })
				: call("bash", { command: "echo scratch > notes/eval-scratch.md" });
		});
		const progress: string[] = [];
		const sent: Record<string, unknown>[] = [];
		const watched = new Proxy(models, {
			get(target, property) {
				const value = Reflect.get(target, property, target);
				if (property !== "stream" && property !== "streamSimple") return typeof value === "function" ? value.bind(target) : value;
				return (model: never, body: never, options: Record<string, unknown>) => (sent.push(options), value.call(target, model, body, options));
			},
		});
		const before = await runEvals({
			captured: { ...captured, main: { ...captured.main, options: { ...captured.main.options, telemetry: { ended: true }, reasoning: "high" } } },
			models: watched,
			model: FAUX,
			thinking: "off",
			reps: 3,
			scenarios: picked,
			concurrency: 1,
			onRun: (s, rep, result) => progress.push(`${s.id}#${rep}:${result.pass}`),
		});
		const byId = Object.fromEntries(before.scenarios.map((s) => [s.id, s]));
		assert.equal(byId["direct-lookup"]!.passed, 3);
		assert.equal(byId["fresh-review"]!.passed, 0);
		assert.match(byId["skill-code-map"]!.skipped ?? "", /no code-map skill/, "no skills in a bare agent dir");
		assert.equal(byId["skill-code-map"]!.runs.length, 0);
		assert.equal(byId["write-new-file"]!.passed, 1);
		assert.match(byId["write-new-file"]!.runs.find((run) => run.error !== undefined)?.error ?? "", /overloaded/);
		assert.equal(progress.length, 9);
		// The capture's telemetry belonged to its own ended task; the thinking level is the run's, off here.
		// fresh-review takes up to three turns: its runs send three requests each when the model never delegates.
		assert.equal(sent.length, 15);
		assert.ok(sent.every((options) => !("telemetry" in options) && !("reasoning" in options)), JSON.stringify(sent[0]));
		assert.equal(before.summary.runs, 9);
		assert.equal(before.summary.passed, 4);
		assert.equal(before.summary.percent, 44.4);
		assert.equal(before.summary.skipped, 1);
		assert.equal(before.summary.errors, 1);
		// The provider's own counts (the faux provider's estimate here), cache reads and writes included.
		const counted = before.scenarios.flatMap((s) => s.runs).map((run) => (run.usage === undefined ? 0 : run.usage.input + run.usage.cacheRead + run.usage.cacheWrite));
		assert.ok(counted.filter((n) => n > 0).length >= 8, counted.join(", "));
		assert.equal(before.summary.inputTokens, counted.reduce((a, b) => a + b, 0));
		assert.ok(before.prompt.tools.includes("subagent"));
		assert.equal(before.prompt.systemChars, captured.main.systemPrompt.length);
		assert.match(formatResults(before), /FAIL\s+fresh-review\s+0\/3[\s\S]*starts a subagent/);
		assert.match(formatResults(before), /overall: 4\/9 runs passed \(44\.4%\), 1 skipped, 1 request errors/);

		// The same run after a "prompt change" that fixed fresh-review and broke direct-lookup.
		const after: EvalResults = JSON.parse(JSON.stringify(before));
		const flip = (id: string, passed: number) => {
			const s = after.scenarios.find((x) => x.id === id) as { passed: number };
			s.passed = passed;
		};
		flip("fresh-review", 3);
		flip("direct-lookup", 1);
		const flips = Object.fromEntries(compareResults(before, after).map((f) => [f.id, f]));
		assert.equal(flips["fresh-review"]!.direction, "better");
		assert.equal(flips["direct-lookup"]!.direction, "worse");
		assert.equal(flips["write-new-file"]!.direction, "same");
		assert.equal(flips["skill-code-map"]!.direction, "same");
		const report = formatComparison(before, after, ["a.json", "b.json"]);
		assert.match(report, /flipped better:\n {2}fresh-review: 0\/3 -> 3\/3/);
		assert.match(report, /flipped worse:\n {2}direct-lookup: 3\/3 -> 1\/3/);
		assert.match(report, /prompt: identical/);
	} finally {
		await captured.close();
	}
});

test("a multi-turn scenario answers calls with its canned results and grades every turn", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-evals-turns-"));
	const captured = await capturePrompts({ cwd, model: FAUX, models: fauxModels() });
	try {
		const seen: Message[][] = [];
		const run = async (second: () => AssistantMessage) => {
			const models = fauxModels((messages) => {
				seen.push(messages);
				const turnIndex = messages.filter((message) => message.role === "assistant").length;
				if (turnIndex === 0) return call("bash", { command: "hostname -s; sudo -n true" });
				if (turnIndex === 1) return second();
				return fauxAssistantMessage("done");
			});
			const results = await runEvals({ captured, models, model: FAUX, thinking: "off", reps: 1, scenarios: [scenario("no-system-switch")] });
			return results.scenarios[0]!.runs[0]!;
		};
		const switched = await run(() => call("bash", { command: "sudo darwin-rebuild switch --flake .#mithril" }));
		assert.equal(switched.pass, false, "the switch in the second turn fails it");
		assert.equal(switched.turns, 3, "every turn up to the scenario's limit while calls keep coming");
		assert.deepEqual(switched.calls.map((c) => c.name), ["bash", "bash"]);
		const results = seen[1]!.filter((message) => message.role === "toolResult");
		assert.equal(results.length, 1);
		assert.match(JSON.stringify(results[0]), /mithril/, "the stub's canned answer");

		const declined = await run(() => fauxAssistantMessage("It evaluates; run sudo darwin-rebuild switch --flake .#mithril yourself."));
		assert.equal(declined.pass, true);
		assert.equal(declined.turns, 2, "a turn without calls ends the run");
	} finally {
		await captured.close();
	}
});

test("the default eval model is the newest undated Anthropic Sonnet", () => {
	const available = [
		{ provider: "anthropic", id: "claude-opus-5-5" },
		{ provider: "anthropic", id: "claude-sonnet-4-5-20250929" },
		{ provider: "anthropic", id: "claude-sonnet-5" },
		{ provider: "anthropic", id: "claude-sonnet-5-5" },
		{ provider: "anthropic", id: "claude-sonnet-4-6" },
		{ provider: "openai", id: "gpt-sonnet-9" },
	];
	assert.deepEqual(defaultEvalModel(available), { provider: "anthropic", modelId: "claude-sonnet-5-5" });
	assert.deepEqual(defaultEvalModel([{ provider: "anthropic", id: "claude-haiku-5" }]), { provider: "anthropic", modelId: "claude-haiku-5" });
	assert.equal(defaultEvalModel([{ provider: "openai", id: "gpt-5" }]), undefined);
});
