#!/usr/bin/env node
// pi-durable: a durable coding agent on the Durable library inside the installed Pi package, with pi's TUI pieces,
// settings, skills, and prompt templates. See docs/pi-durable.md.

import { getAgentDir, VERSION } from "#pi/index.js";
import { runAccounts } from "./accounts-cli.ts";
import { runFollow } from "./follow.ts";
import { type OpenDurableResult, openDurable } from "./runtime.ts";
import type { SessionTarget } from "./sessions.ts";
import { runTrace } from "./trace-cli.ts";
import { runDashboard, runDurableTui } from "./tui.ts";

const USAGE = `Usage: pi-durable [--continue | --session <dir>] [--sandbox[=kind[:name]]]
       pi-durable agents
       pi-durable accounts list | login <name> | remove <name>
       pi-durable mcp add | remove | list | login | logout ...
       pi-durable trace [session] [--no-open] [--port <n>]
       pi-durable follow --session <dir> --conversation <n> [--draft <file>]

A durable coding agent on @earendil-works/pi-durable ${VERSION}: every partial answer,
tool call, and queued message is committed to SQLite, so a killed process resumes
where it stopped. Shares pi's agent dir (auth, settings, models, AGENTS.md, skills,
prompt templates); Pi extensions are not loaded.

  -c, --continue        Reopen the newest session for the current directory
  -s, --session <dir>   Open the session in <dir> (as /resume lists them)
  --sandbox[=kind[:name]]
                        Run the session's tools in an sbx sandbox (default kind; reattached
                        on resume); /sandbox changes it
  agents                Every session and its agents, by project; enter opens one
  accounts              Claude accounts to fall back on at a usage limit (accounts --help)
  mcp                   MCP servers in pi's mcp.json, shared with pi: add, check, sign in (mcp --help)
  trace                 Web trace of a session's agents and tasks, live while it runs (trace --help)
  follow                One conversation of a session another process runs, live, taking prompts
                        (what /tree opens in a Rex split or tab; follow --help)
  -h, --help            Show this help
  -v, --version         Show the Pi/Durable version`;

/** `--sandbox[=kind[:name]]`, for the first session opened. */
let sandbox: string | undefined;

function parseArgs(argv: readonly string[]): SessionTarget | "agents" {
	if (argv[0] === "agents" || argv[0] === "--dashboard") return "agents";
	let target: SessionTarget = { kind: "new" };
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]!;
		if (arg === "--continue" || arg === "-c") target = { kind: "continue" };
		else if (arg === "--sandbox" || arg.startsWith("--sandbox=")) sandbox = arg.slice("--sandbox=".length);
		else if (arg === "--session" || arg === "-s") {
			const directory = argv[++index];
			if (directory === undefined) {
				console.error(`${arg} needs a session directory\n\n${USAGE}`);
				process.exit(2);
			}
			target = { kind: "open", directory };
		} else if (arg === "--help" || arg === "-h") {
			console.log(USAGE);
			process.exit(0);
		} else if (arg === "--version" || arg === "-v") {
			console.log(VERSION);
			process.exit(0);
		} else {
			console.error(`Unknown argument: ${arg}\n\n${USAGE}`);
			process.exit(2);
		}
	}
	return target;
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
if (process.argv[2] === "mcp") {
	// pi's own `pi mcp`, on the same mcp.json and mcp-auth.json the sessions read (src/mcp.ts).
	const { runMcpCommand } = await import("#pi/extensions/mcp/cli.js");
	process.exit(await runMcpCommand(process.argv.slice(3), { cwd: process.cwd(), agentDir: getAgentDir() }));
}

// /new and /resume end the TUI with the session to open next; the open one closes first, its work kept for later.
const parsed = parseArgs(process.argv.slice(2));
let target: SessionTarget | undefined = parsed === "agents" ? await runDashboard() : parsed;
while (target !== undefined) {
	durable = await openDurable({ target, ...(sandbox === undefined ? {} : { sandbox }) });
	// /new and /resume open sessions as they are; /sandbox changes them.
	sandbox = undefined;
	try {
		target = await runDurableTui(durable);
	} finally {
		await durable.close();
		durable = undefined;
	}
}
