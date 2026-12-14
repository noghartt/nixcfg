// Code mode for every session: Durable's `codemode` tool (scripts that call the other tools, in a QuickJS sandbox
// whose script survives a restart) with `models.*` (classifiers and image models on the session's credentials),
// installed from the session's setup whether or not an MCP server needs it. pi's own settings turn it off
// (`defaultTools`), and so does PI_DURABLE_CODEMODE=0. See docs/pi-durable.md (Code mode).

import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { Agent, Extension, PromptSection, Registry, ToolRegistration } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME, createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { AGY_SUBAGENT_TOOL } from "./antigravity.ts";

/** The extension's name in the registry; MCP's fallback installs under the same one. */
export const CODEMODE_EXTENSION = "codemode";

/** `0`, `false`, `off` or `no` turn code mode off for the session, whatever the settings say. */
export const CODEMODE_ENV = "PI_DURABLE_CODEMODE";

/** What the session's code mode is, read from pi's settings and the environment. */
export type CodemodeSetting = {
	readonly enabled: boolean;
	/** `codemode.inlineBudget`: estimated tokens the `codemode` section may spend on tool declarations. */
	readonly inlineBudget?: number;
	/** Why it is off, for /status and notices. */
	readonly disabledBy?: string;
};

/** The part of pi's merged settings this reads (`SettingsManager.getSettings()`, global and trusted project merged). */
export type CodemodeSettingsSource = {
	getSettings(): { readonly defaultTools?: unknown; readonly codemode?: { readonly inlineBudget?: unknown } };
};

const isModifier = (entry: string): boolean => entry.startsWith("+") || entry.startsWith("-");

/**
 * Whether pi's merged `defaultTools` keeps code mode, which pi-durable selects by default: unset keeps it; a list with
 * plain names replaces the selection, so it keeps code mode only by naming it (an empty list keeps nothing, as in pi);
 * then `+codemode` and `-codemode` entries apply in order, as pi's `applyToolModifiers` does.
 */
export function defaultToolsSelectCodemode(entries: unknown): boolean {
	if (entries === undefined) return true;
	// pi does not validate settings files; it treats a malformed value as no list.
	const list = Array.isArray(entries) ? entries.filter((entry): entry is string => typeof entry === "string") : [];
	const plain = list.filter((entry) => !isModifier(entry));
	let selected = plain.length > 0 || list.length === 0 ? plain.includes(CODEMODE_TOOL_NAME) : true;
	for (const entry of list) {
		if (entry === `+${CODEMODE_TOOL_NAME}`) selected = true;
		else if (entry === `-${CODEMODE_TOOL_NAME}`) selected = false;
	}
	return selected;
}

/** The session's code mode setting: the environment first, then `defaultTools`; `codemode.inlineBudget` either way. */
export function readCodemodeSetting(
	settings: CodemodeSettingsSource,
	env: Readonly<Record<string, string | undefined>> = process.env,
): CodemodeSetting {
	const merged = settings.getSettings();
	const budget = merged.codemode?.inlineBudget;
	const inlineBudget = typeof budget === "number" && Number.isFinite(budget) && budget >= 0 ? budget : undefined;
	const withBudget = inlineBudget === undefined ? {} : { inlineBudget };
	const flag = env[CODEMODE_ENV]?.trim().toLowerCase();
	if (flag !== undefined && ["0", "false", "off", "no"].includes(flag)) {
		return { enabled: false, disabledBy: `${CODEMODE_ENV}=${env[CODEMODE_ENV]}`, ...withBudget };
	}
	if (!defaultToolsSelectCodemode(merged.defaultTools)) {
		return { enabled: false, disabledBy: "the defaultTools setting", ...withBudget };
	}
	return { enabled: true, ...withBudget };
}

/**
 * Tools scripts can call that the `codemode` section never lists: occasional ones a script finds with `searchTools()`
 * when it needs them (`antigravity-subagent` runs only under `subagent` anyway). Callable as before.
 */
export const UNLISTED_IN_CODEMODE: ReadonlySet<string> = new Set([
	"lookup",
	"research_note",
	"research_verify",
	"sandbox_run",
	"sandbox_pull",
	AGY_SUBAGENT_TOOL,
]);

/** Said under the listing, since the tools declared to the model are left out of it. */
export const DECLARED_NOTE =
	"Your directly declared tools are callable too, with the same arguments; unless listed here they resolve to their " +
	"text output. Other tools: `searchTools()`.";

/**
 * The tools the `codemode` section lists, of those scripts can call: not the ones this request already declares to the
 * model (their schema would be paid twice), unless a script gets something else back from them than their text (`read`'s
 * image block, `bash`'s output object), which their declaration does not say; and none of {@link UNLISTED_IN_CODEMODE}.
 * Only the listing changes: `ALL_TOOLS`, `searchTools()` and `describeTool()` still see every callable tool.
 *
 * It relies on `agent.tools` being what the model is actually declared. A request-level mode that hides declared tools
 * from the model and offers them only through code mode (pi's `codemode.mode: only`, a `hiddenDeclarations`-style
 * switch) would need those tools kept in the listing, or the model would see them nowhere.
 */
export function listedInCodemode(agent: Pick<Agent, "tools" | "callable">): ToolRegistration[] {
	const declared = new Set(agent.tools.map((tool) => tool.name));
	return agent.callable.filter(
		(tool) =>
			!UNLISTED_IN_CODEMODE.has(tool.name) && (!declared.has(tool.name) || tool.structuredOutputSchema !== undefined),
	);
}

/** Code mode's own tools (`models.*`), which the library never lists; its prefix is not exported. */
const CODEMODE_INTERNAL = "pi.codemode.";

/** The library section's first line, kept when the narrowed listing leaves the library nothing to render. */
const LISTING_HEADER = "Tools scripts can call (`await tools.<name>(args)`):";

/**
 * The library's `codemode` section over {@link listedInCodemode}, with {@link DECLARED_NOTE} after its first line. When
 * the narrowing leaves nothing to list (and no namespace), the header and the note still say that the declared tools
 * are callable; a conversation with no callable tools at all gets no section, as from the library.
 */
function narrowSection(section: PromptSection): PromptSection {
	return {
		...section,
		render: async (input, context) => {
			const text = await section.render({ ...input, agent: { ...input.agent, callable: listedInCodemode(input.agent) } }, context);
			if (text === undefined) {
				const callable = input.agent.callable.some((tool) => !tool.name.startsWith(CODEMODE_INTERNAL));
				return callable ? `${LISTING_HEADER}\n${DECLARED_NOTE}` : undefined;
			}
			const [first, ...rest] = text.split("\n");
			return [first, DECLARED_NOTE, ...rest].join("\n");
		},
	};
}


/**
 * The session's code mode: one QuickJS sandbox (worker threads, started per script) shared by the session's own
 * extension and MCP's fallback, and the extension installed or removed as the setting says. Subagents share the
 * session's registry, so they get it too, unless their profile leaves `codemode` out (`src/profiles.ts`).
 */
export class SessionCodemode {
	readonly #registry: Registry;
	readonly #read: () => CodemodeSetting;
	#sandbox: CodemodeSandbox | undefined;
	#setting: CodemodeSetting = { enabled: false };
	/** What the installed extension was built from; undefined while the session has none of its own. */
	#installed: string | undefined;

	constructor(registry: Registry, read: () => CodemodeSetting) {
		this.#registry = registry;
		this.#read = read;
	}

	/** The setting as last applied. */
	get setting(): CodemodeSetting {
		return this.#setting;
	}

	/** Whether the session installed code mode itself; MCP then leaves it alone. */
	get active(): boolean {
		return this.#installed !== undefined;
	}

	/** The shared sandbox, made on first use. */
	get sandbox(): CodemodeSandbox {
		this.#sandbox ??= new CodemodeSandbox();
		return this.#sandbox;
	}

	/** Code mode as MCP installs it while the session has none of its own: without `models`, as before. */
	forMcp(): Extension {
		return this.#extension(false);
	}

	#extension(models: boolean): Extension {
		const budget = this.#setting.inlineBudget;
		const extension = createCodemodeExtension({
			sandbox: this.sandbox,
			models,
			...(budget === undefined ? {} : { inlineBudget: budget }),
		});
		return { ...extension, sections: extension.sections?.map((section) => (section.key === "codemode" ? narrowSection(section) : section)) };
	}

	/**
	 * Read the setting again and install or remove the extension (at open, `/reload`, `/trust`). Call it before MCP
	 * publishes, so MCP sees whether the session owns code mode. Returns the setting.
	 */
	apply(): CodemodeSetting {
		this.#setting = this.#read();
		if (this.#setting.enabled) {
			const built = JSON.stringify(this.#setting.inlineBudget ?? null);
			if (this.#installed !== built) {
				this.#registry.install(this.#extension(true));
				this.#installed = built;
			}
		} else if (this.#installed !== undefined) {
			this.#registry.uninstall({ name: CODEMODE_EXTENSION });
			this.#installed = undefined;
		}
		return this.#setting;
	}

	/** Stop the sandbox's workers; scripts still running are aborted, and a resumed session replays them. */
	async close(): Promise<void> {
		await this.#sandbox?.close();
	}
}
