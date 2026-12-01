// The main command's arguments (`pi-durable [...]`), parsed apart from main.ts so the tests can check them.

import type { SessionTarget } from "./sessions.ts";

/** What the main command was asked for. */
export type MainArgs =
	| { readonly kind: "agents" }
	/** `pi-durable rex`: the Rex board; `help` for `rex --help`. */
	| { readonly kind: "rex"; readonly help?: boolean }
	| { readonly kind: "help" }
	| { readonly kind: "version" }
	| { readonly kind: "error"; readonly message: string }
	| {
			readonly kind: "open";
			readonly target: SessionTarget;
			/** `--sandbox[=kind[:name]]`, for the first session opened. */
			readonly sandbox?: string;
			/** `--draft <file>`: the file's text goes in the first session's editor, not sent; deleted when it is our handoff. */
			readonly draft?: string;
			/** `--prompt-file <file>`: the file's text is submitted to the first session at once; deleted when it is our handoff. */
			readonly prompt?: string;
			/** `--profile <name>`: the main conversation's profile. */
			readonly profile?: string;
			/** `--agent <name>`: the main conversation becomes that agent. */
			readonly agent?: string;
	  };

export function parseMainArgs(argv: readonly string[]): MainArgs {
	if (argv[0] === "agents" || argv[0] === "--dashboard") return { kind: "agents" };
	if (argv[0] === "rex") {
		const rest = argv.slice(1);
		if (rest.some((arg) => arg === "--help" || arg === "-h")) return { kind: "rex", help: true };
		if (rest.length > 0) return { kind: "error", message: `Unknown argument: ${rest[0]}` };
		return { kind: "rex" };
	}
	let target: SessionTarget = { kind: "new" };
	let sandbox: string | undefined;
	let draft: string | undefined;
	let prompt: string | undefined;
	let profile: string | undefined;
	let agent: string | undefined;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]!;
		if (arg === "--continue" || arg === "-c") target = { kind: "continue" };
		else if (arg === "--sandbox" || arg.startsWith("--sandbox=")) sandbox = arg.slice("--sandbox=".length);
		else if (arg === "--profile" || arg === "--agent" || arg.startsWith("--profile=") || arg.startsWith("--agent=")) {
			const [flag, value] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, argv[++index]];
			if (!value) return { kind: "error", message: `${flag} needs a name` };
			if (flag === "--profile") profile = value;
			else agent = value;
		} else if (arg === "--session" || arg === "-s" || arg === "--draft" || arg === "--prompt-file") {
			const value = argv[++index];
			if (value === undefined) return { kind: "error", message: `${arg} needs a ${arg === "--session" || arg === "-s" ? "session directory" : "file"}` };
			if (arg === "--draft") draft = value;
			else if (arg === "--prompt-file") prompt = value;
			else target = { kind: "open", directory: value };
		} else if (arg === "--help" || arg === "-h") return { kind: "help" };
		else if (arg === "--version" || arg === "-v") return { kind: "version" };
		else return { kind: "error", message: `Unknown argument: ${arg}` };
	}
	return {
		kind: "open",
		target,
		...(sandbox === undefined ? {} : { sandbox }),
		...(draft === undefined ? {} : { draft }),
		...(prompt === undefined ? {} : { prompt }),
		...(profile === undefined ? {} : { profile }),
		...(agent === undefined ? {} : { agent }),
	};
}
