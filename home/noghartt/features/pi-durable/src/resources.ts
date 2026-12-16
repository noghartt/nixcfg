import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DefaultResourceLoader, getAgentDir, type Skill, SettingsManager, stripFrontmatter } from "#pi/index.js";
import { expandPromptTemplate, type PromptTemplate } from "#pi/core/prompt-templates.js";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "#pi/core/trust-manager.js";

/** What expanding a skill needs: a loaded skill, or a feature's own one that a namesake shadows. */
export type FeatureSkill = Pick<Skill, "name" | "filePath" | "baseDir">;

/** A path with its links resolved, so a Home Manager link and its store target compare equal. */
function canonical(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * pi's resources for one directory, loaded by pi's own loader so discovery matches `pi`: skills from the agent dir,
 * `~/.agents/skills`, the project's `.pi/skills` and `.agents/skills` up to the repository root, `skills` settings,
 * and packages; prompt templates; AGENTS.md files. Pi extensions are not loaded (Durable has its own).
 *
 * Project resources follow pi's trust: a saved decision (`trust.json`, written by `pi` or `/trust`), or trusted when
 * the project has nothing that needs trust. An undecided project loads untrusted until `/trust`. The rule is applied
 * again at every reload, to the project as it is then: having had nothing to trust when the session opened is no
 * approval of what appeared since (a checkout, or a file a tool wrote; pi saves trust for those, pi-durable does not).
 */
export class PiResources {
	readonly cwd: string;
	readonly agentDir = getAgentDir();
	readonly settings: SettingsManager;
	readonly #trustStore = new ProjectTrustStore(this.agentDir);
	// Where the store keeps it (its own field is private).
	readonly #trustPath = join(this.agentDir, "trust.json");
	#loader: DefaultResourceLoader;
	/** The saved decision at the last look, and trust.json's stamp then. */
	#saved: boolean | null = null;
	#savedStamp: string | undefined;
	#trusted = false;
	/** Set when the project needs a trust decision nobody made yet. */
	#undecided = false;

	private constructor(cwd: string) {
		this.cwd = cwd;
		this.#decide();
		this.settings = SettingsManager.create(cwd, this.agentDir, { projectTrusted: this.#trusted });
		this.#loader = this.#createLoader();
	}

	#decide(): void {
		const stamp = this.#trustStamp();
		this.#saved = this.#trustStore.get(this.cwd);
		this.#savedStamp = stamp;
		// Pi's list does not know hooks.json, which runs commands: a project with one needs a decision too.
		const needsTrust = hasTrustRequiringProjectResources(this.cwd) || existsSync(join(this.cwd, ".pi", "hooks.json"));
		this.#undecided = this.#saved === null && needsTrust;
		this.#trusted = this.#saved ?? !this.#undecided;
	}

	static async load(cwd: string): Promise<PiResources> {
		const resources = new PiResources(cwd);
		await resources.#loader.reload();
		return resources;
	}

	#createLoader(): DefaultResourceLoader {
		return new DefaultResourceLoader({
			cwd: this.cwd,
			agentDir: this.agentDir,
			settingsManager: this.settings,
			noExtensions: true,
		});
	}

	get trusted(): boolean {
		return this.#trusted;
	}

	get undecided(): boolean {
		return this.#undecided;
	}

	/**
	 * Whether the project's files that run commands (`.pi/hooks.json`, `.pi/mcp.json` with its stdio servers) may be
	 * read: only on a saved decision. A project with one of them needs a decision by the rule above, so this is that
	 * rule; asking the saved decision alone also covers a file written after the last reload looked. Read live, since `pi`
	 * or another session may revoke trust mid-session: trust.json again (under pi's lock) whenever it changed, and an
	 * unreadable one trusts nothing.
	 */
	get commandsTrusted(): boolean {
		const stamp = this.#trustStamp();
		if (stamp !== this.#savedStamp) {
			try {
				this.#saved = this.#trustStore.get(this.cwd);
				this.#savedStamp = stamp;
			} catch {
				return false;
			}
		}
		return this.#saved === true;
	}

	/** Changes whenever trust.json is written or replaced; a stat is cheaper than the store's locked read. */
	#trustStamp(): string {
		try {
			const stat = statSync(this.#trustPath, { bigint: true });
			return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
		} catch {
			return "missing";
		}
	}

	/** Decide trust again, then re-read settings, skills, prompts, and context files from disk. */
	async reload(): Promise<void> {
		this.#decide();
		this.settings.setProjectTrusted(this.#trusted);
		await this.settings.reload();
		await this.#loader.reload();
	}

	/** Save trust for this directory, as pi's `/trust` does, and load the project's resources. */
	async trust(): Promise<void> {
		this.#trustStore.set(this.cwd, true);
		await this.reload();
	}

	get skills(): Skill[] {
		return this.#loader.getSkills().skills;
	}

	/**
	 * The skill behind one of pi-durable's own features (`research` for /research), as the feature dir ships it into the
	 * agent dir (`<agentDir>/skills/<name>`): whether it won its name or a project skill of the same name shadows it, as
	 * pi lets project skills do (`.agents/skills/research` in a repo). The feature runs its own method either way;
	 * `/skill:<name>` and the model's skill list keep pi's order. Undefined when it is not installed (or disabled).
	 */
	featureSkill(name: string): FeatureSkill | undefined {
		const shipped = canonical(join(this.agentDir, "skills", name, "SKILL.md"));
		const won = this.skills.find((skill) => skill.name === name && canonical(skill.filePath) === shipped);
		if (won !== undefined) return won;
		const lost = this.#loader
			.getSkills()
			.diagnostics.find(
				(diagnostic) =>
					diagnostic.collision?.resourceType === "skill" &&
					diagnostic.collision.name === name &&
					canonical(diagnostic.collision.loserPath) === shipped,
			);
		const filePath = lost?.collision?.loserPath;
		return filePath === undefined ? undefined : { name, filePath, baseDir: dirname(filePath) };
	}

	get prompts(): PromptTemplate[] {
		return this.#loader.getPrompts().prompts;
	}

	get contextFiles(): Array<{ path: string; content: string }> {
		return this.#loader.getAgentsFiles().agentsFiles;
	}

	get diagnostics(): string[] {
		return [...this.#loader.getSkills().diagnostics, ...this.#loader.getPrompts().diagnostics]
			.filter((diagnostic) => diagnostic.type !== "collision")
			.map((diagnostic) => {
				const message = diagnostic.message.split("\n")[0]!.trim();
				return diagnostic.path ? `${diagnostic.path}: ${message}` : message;
			});
	}

	/**
	 * The skill command (`skill:<name>`) or prompt template an input invokes, as profiles name it; undefined for anything
	 * else, which reaches the model as typed.
	 */
	commandOf(text: string): string | undefined {
		if (!text.startsWith("/")) return undefined;
		const space = text.search(/\s/u);
		const name = space === -1 ? text.slice(1) : text.slice(1, space);
		if (name.startsWith("skill:")) {
			return this.skills.some((skill) => skill.name === name.slice(6)) ? name : undefined;
		}
		return this.prompts.some((template) => template.name === name) ? name : undefined;
	}

	/**
	 * pi's input expansion: `/skill:name args` becomes the skill block pi writes (rendered collapsed by the TUI), and
	 * `/template args` a prompt template. Anything else is returned as is.
	 */
	expandInput(text: string, feature = false): string {
		return expandPromptTemplate(this.#expandSkill(text, feature), this.prompts);
	}

	/** `feature`: a feature command (/research) sent it, so `/skill:<name>` is the feature's own skill, never a namesake. */
	#expandSkill(text: string, feature: boolean): string {
		if (!text.startsWith("/skill:")) return text;
		const space = text.indexOf(" ");
		const name = space === -1 ? text.slice(7) : text.slice(7, space);
		const args = space === -1 ? "" : text.slice(space + 1).trim();
		const skill = feature ? this.featureSkill(name) : this.skills.find((candidate) => candidate.name === name);
		if (skill === undefined) return text;
		const body = stripFrontmatter(readFileSync(skill.filePath, "utf-8")).trim();
		const block = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
		return args ? `${block}\n\n${args}` : block;
	}
}
