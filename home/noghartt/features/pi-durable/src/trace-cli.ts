// `pi-durable trace [session]`: the trace viewer for any session, read-only, also one another process holds (it then
// follows that process's commits) or one nobody has open.

import { resolveSession } from "./messaging.ts";
import { listSessions, resolveCwd } from "./sessions.ts";
import { fileBackend, openBrowser, startTraceServer } from "./trace-server.ts";

const USAGE = `Usage: pi-durable trace [session] [--no-open] [--port <n>]

Serve a web trace of a session (agents, subagents, swarms, their transcripts and tasks on a timeline)
on 127.0.0.1, live while another process runs it. The session is an ID, ID prefix, name or directory;
default the newest session of the current directory. Ctrl+C stops the server.`;

export async function runTrace(argv: readonly string[]): Promise<number> {
	let ref: string | undefined;
	let open = true;
	let port: number | undefined;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]!;
		if (arg === "--help" || arg === "-h") {
			console.log(USAGE);
			return 0;
		}
		if (arg === "--no-open") open = false;
		else if (arg === "--port") port = Number(argv[++index]);
		else if (ref === undefined && !arg.startsWith("-")) ref = arg;
		else {
			console.error(`Unknown argument: ${arg}\n\n${USAGE}`);
			return 2;
		}
	}
	if (port !== undefined && !(Number.isInteger(port) && port >= 0 && port < 65536)) {
		console.error(`--port needs a port number\n\n${USAGE}`);
		return 2;
	}
	try {
		const directory = ref === undefined ? await newestHere() : (await resolveSession(ref)).path;
		const server = await startTraceServer({ directory, backend: fileBackend(directory), ...(port === undefined ? {} : { port }) });
		console.log(`Tracing ${directory}\n${server.url}`);
		if (open && !openBrowser(server.url)) console.log("(open the URL in a browser; over SSH, forward the port first)");
		await new Promise<void>((resolve) => {
			process.once("SIGINT", resolve);
			process.once("SIGTERM", resolve);
		});
		await server.close();
		return 0;
	} catch (error) {
		console.error(`pi-durable trace: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

async function newestHere(): Promise<string> {
	const cwd = await resolveCwd(process.cwd());
	const sessions = await listSessions(cwd);
	const newest = sessions.sort((left, right) => right.modified.getTime() - left.modified.getTime())[0];
	if (newest === undefined) throw new Error(`No durable session exists for ${cwd}; name one (pi-durable trace <session>)`);
	return newest.path;
}
