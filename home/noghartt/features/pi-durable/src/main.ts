#!/usr/bin/env node
// pi-durable: a durable coding agent on the Durable library inside the installed Pi package, with pi's TUI pieces,
// settings, skills, and prompt templates. See docs/pi-durable.md.

import { getAgentDir, VERSION } from "#pi/index.js";
import { runAccounts } from "./accounts-cli.ts";
import { parseMainArgs } from "./cli-args.ts";
import { runFollow } from "./follow.ts";
import { type OpenDurableResult, openDurable } from "./runtime.ts";
import type { SessionTarget } from "./sessions.ts";
import { REX_BOARD_USAGE, runRexBoard } from "./rex-board-view.ts";
import { runTrace } from "./trace-cli.ts";
import { runDashboard, runDurableTui } from "./tui.ts";

const USAGE = `Usage: pi-durable [--continue | --session <dir>] [--sandbox[=kind[:name]]]
                  [--profile <name>] [--agent <name>] [--draft <file> | --prompt-file <file>]
       pi-durable agents
       pi-durable rex
       pi-durable accounts list | login <name> | remove <name>
       pi-durable mcp add | remove | list | login | logout ...
       pi-durable trace [session] [--no-open] [--port <n>]
       pi-durable follow --session <dir> --conversation <n> [--draft <file>]
       pi-durable prompt-stats [--cwd <dir>] [--subagent <agent>] [--json]
       pi-durable evals run | list | compare ...

A durable coding agent on @earendil-works/pi-durable ${VERSION}: every partial answer,
tool call, and queued message is committed to SQLite, so a killed process resumes
where it stopped. Shares pi's agent dir (auth, settings, models, AGENTS.md, skills,
prompt templates); Pi extensions are not loaded.

  -c, --continue        Reopen the newest session for the current directory
  -s, --session <dir>   Open the session in <dir> (as /resume lists them)
  --sandbox[=kind[:name]]
                        Run the session's tools in an sbx sandbox (default kind; reattached
                        on resume); /sandbox changes it
  --profile <name>      The main conversation's profile: which skills, MCP servers, commands and
                        tools it has (/profiles changes it)
  --agent <name>        Make the main conversation that agent: its instructions, model, thinking
                        and profile (inside --profile, when both are given)
  --draft <file>        Put the file's text in the editor, not sent (what a /btw fork opens in
                        a Rex tab); a handoff pi-durable wrote is deleted once read
  --prompt-file <file>  Send the file's text as the first prompt at once, as a prompt (what
                        /btw's spawn_session opens); a handoff pi-durable wrote is deleted
  agents                Every session and its agents, by project; enter opens one
  rex                   Every session in one live board, by what it needs from you; enter jumps
                        to its Rex pane or reopens it in a Rex tab (rex --help)
  accounts              Claude accounts to fall back on at a usage limit (accounts --help)
  mcp                   MCP servers in pi's mcp.json, shared with pi: add, check, sign in (mcp --help)
  trace                 Web trace of a session's agents and tasks, live while it runs (trace --help)
  follow                One conversation of a session another process runs, live, taking prompts
                        (what /tree opens in a Rex split or tab; follow --help)
  prompt-stats          The system prompt and tools a new session sends, per section, in characters and
                        estimated tokens; no model call (prompt-stats --help)
  evals                 Opt-in behaviour evals of the prompt on a real model (costs money), and what
                        flipped between two runs (evals --help)
  -h, --help            Show this help
  -v, --version         Show the Pi/Durable version`;

/** `--sandbox[=kind[:name]]`, `--profile` and `--agent`, for the first session opened. */
let sandbox: string | undefined;
let profile: string | undefined;
let agent: string | undefined;
/** `--draft` and `--prompt-file`, for the first session opened. */
let startup: { draft?: string; prompt?: string } = {};

function parseArgs(argv: readonly string[]): SessionTarget | "agents" | "rex" {
	const args = parseMainArgs(argv);
	switch (args.kind) {
		case "agents":
			return "agents";
		case "rex":
			if (args.help === true) {
				console.log(REX_BOARD_USAGE);
				return process.exit(0);
			}
			return "rex";
		case "help":
			console.log(USAGE);
			return process.exit(0);
		case "version":
			console.log(VERSION);
			return process.exit(0);
		case "error":
			console.error(`${args.message}\n\n${USAGE}`);
			return process.exit(2);
	}
	sandbox = args.sandbox;
	profile = args.profile;
	agent = args.agent;
	startup = { ...(args.draft === undefined ? {} : { draft: args.draft }), ...(args.prompt === undefined ? {} : { prompt: args.prompt }) };
	return args.target;
}

let durable: OpenDurableResult | undefined;
// A closed terminal or a kill still releases the session lock; unfinished work resumes with --continue.
for (const signal of ["SIGHUP", "SIGTERM"] as const) {
	process.once(signal, () => {
		void (durable?.close() ?? Promise.resolve()).finally(() => process.exit(128 + (signal === "SIGHUP" ? 1 : 15)));
	});
}

if (process.argv[2] === "accounts") process.exit(await runAccounts(process.argv.slice(3)));
if (process.argv[2] === "trace") process.exit(await runTrace(process.argv.slice(3)));
if (process.argv[2] === "follow") process.exit(await runFollow(process.argv.slice(3)));
if (process.argv[2] === "prompt-stats") process.exit(await (await import("./prompt-stats.ts")).runPromptStats(process.argv.slice(3)));
if (process.argv[2] === "evals") process.exit(await (await import("./prompt-evals.ts")).runEvalsCli(process.argv.slice(3)));
if (process.argv[2] === "mcp") {
	// pi's own `pi mcp`, on the same mcp.json and mcp-auth.json the sessions read (src/mcp.ts).
	const { runMcpCommand } = await import("#pi/extensions/mcp/cli.js");
	process.exit(await runMcpCommand(process.argv.slice(3), { cwd: process.cwd(), agentDir: getAgentDir() }));
}

// /new and /resume end the TUI with the session to open next; the open one closes first, its work kept for later.
const parsed = parseArgs(process.argv.slice(2));
let target: SessionTarget | undefined =
	parsed === "agents" ? await runDashboard() : parsed === "rex" ? await runRexBoard() : parsed;
/** The session about to open was asked for by /new: its SessionStart hooks hear `clear`. */
let cleared = false;
while (target !== undefined) {
	try {
		durable = await openDurable({
			target,
			...(cleared ? { startSource: "clear" as const } : {}),
			...(sandbox === undefined ? {} : { sandbox }),
			...(profile === undefined ? {} : { profile }),
			...(agent === undefined ? {} : { agent }),
		});
	} catch (error) {
		// A bad --profile or --agent (or any failure to open) ends here, before a TUI shows a session it would not restrict.
		console.error(`pi-durable: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
	// /new and /resume open sessions as they are; /sandbox and /profiles change them.
	sandbox = undefined;
	profile = undefined;
	agent = undefined;
	// What SessionEnd hooks hear; `other` when the TUI ended some other way.
	let reason = "other";
	try {
		const first = startup;
		startup = {};
		target = await runDurableTui(durable, first);
		cleared = target?.kind === "new";
		reason = target === undefined ? "exit" : cleared ? "clear" : "resume";
	} finally {
		await durable.close(reason);
		durable = undefined;
	}
}
