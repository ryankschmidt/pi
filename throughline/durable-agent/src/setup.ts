// The coding agent's parts the program reuses as libraries, through its public package entry only: model runtime and
// logins, settings, skills and project context files. The system prompt is the program's own: it describes this
// program and Durable's own tools, not interactive pi. The coding agent's session loop, agent core, JSONL session
// files, RPC mode and extension bus are not used.

import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	formatSkillsForPrompt,
	getAgentDir,
	getDocsPath,
	getExamplesPath,
	getReadmePath,
	loadProjectContextFiles,
	loadSkills,
	ModelRuntime,
	resolveCliModel,
	SettingsManager,
	type Skill,
} from "@earendil-works/pi-coding-agent";
import {
	createRegistry,
	defineExtension,
	type EnvTarget,
	type Extension,
	type HarnessSettings,
	type ModelRef,
	type PromptInput,
	type Registry,
	section,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createBashTool, createEditTool, createReadTool, createWriteTool, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import { forChildren } from "./built-env.ts";
import { packageFilesDir, SHIPPED_SHOW_ME, SHIPPED_SHOW_ME_SKILL } from "./shipped.ts";
import { createWorkExtension } from "./work.ts";

export { ModelRuntime, SettingsManager };

/**
 * Durable's compaction settings from pi's own compaction keys: `reserveTokens` and `keepRecentTokens`, harness-wide and
 * per model under `modelOverrides["provider/modelId"]`, in the global or the project settings file. Unset keys keep
 * pi's defaults, which equal Durable's (16384 and 20000). Durable's background compaction keeps its own default
 * (32768 tokens below the blocking threshold); pi has no such key. Throws pi's own error for an invalid value.
 *
 * Automatic compaction stays on whatever pi's `compaction.enabled` says (Ryan, Nov 11, 2026: "It can be on now.";
 * Nov 19, 2026: "There's no need to keep this off. We should have it on everywhere."). Since Nov 19, 2026 Ryan's
 * settings file sets that key true as well, so the two agree; the key is still not read here, because turning it off
 * would end a full Durable run in an overflow error. When Live Ledger loads, its boundary settings take this getter's
 * place (`boundaryCompaction` below; its specification, section 9.4) and bring their own switch; without it this is what
 * the Harness reads.
 */
export function compactionSettings(settings: SettingsManager): NonNullable<HarnessSettings["compaction"]> {
	const keys = new Set([
		...Object.keys(settings.getGlobalSettings().compaction?.modelOverrides ?? {}),
		...Object.keys(settings.getProjectSettings().compaction?.modelOverrides ?? {}),
	]);
	const modelOverrides: Record<string, { reserveTokens: number; keepRecentTokens: number }> = {};
	for (const key of keys) {
		const slash = key.indexOf("/");
		if (slash <= 0) continue;
		const model = { provider: key.slice(0, slash), id: key.slice(slash + 1) };
		modelOverrides[key] = {
			reserveTokens: settings.getCompactionReserveTokens(model),
			keepRecentTokens: settings.getCompactionKeepRecentTokens(model),
		};
	}
	return {
		enabled: true,
		reserveTokens: settings.getCompactionReserveTokens(),
		keepRecentTokens: settings.getCompactionKeepRecentTokens(),
		modelOverrides,
	};
}

/**
 * Where Live Ledger compacts (its specification, sections 9.4 and 10). `models` is the program's model catalog, read at
 * each use, so a model that appears later gets its line too. `modelBoundaryTokens` names a line for one model or a
 * family of models (Ryan, Nov 22, 2026: Fable agents compact near 800,000 tokens while GPT keeps 500,000); see
 * `modelBoundary` for how a key matches.
 */
export type BoundarySettings = {
	autoCompact: boolean;
	boundaryTokens: number;
	boundaryFraction: number;
	modelBoundaryTokens: Readonly<Record<string, number>>;
	keepRecentTokens: number;
	models: () => readonly { provider: string; id: string; contextWindow: number }[];
};

/** Room a model-named line always leaves below the window for the answer: Pi Durable's own blocking reserve. */
export const ANSWER_ROOM_TOKENS = 16384;

const keyMatches = (key: string, name: string): boolean => (key.endsWith("*") ? name.startsWith(key.slice(0, -1)) : name === key);

/**
 * The `modelBoundaryTokens` value for a model, or undefined. A key is `provider/modelId`, or a bare `modelId` that
 * matches the model on every provider; a key ending in `*` matches every name that begins with what comes before it.
 * The first that applies wins, in this order: exact `provider/modelId`, exact `modelId`, then the longest `*` key.
 */
export function modelBoundary(model: { provider: string; id: string }, named: Readonly<Record<string, number>>): number | undefined {
	const full = `${model.provider}/${model.id}`;
	if (named[full] !== undefined) return named[full];
	if (named[model.id] !== undefined) return named[model.id];
	const wild = Object.keys(named)
		.filter((key) => key.endsWith("*") && (keyMatches(key, full) || keyMatches(key, model.id)))
		.sort((a, b) => b.length - a.length);
	return wild.length > 0 ? named[wild[0]!] : undefined;
}

/**
 * The context size at which a model is compacted: its `modelBoundaryTokens` line, held at least `ANSWER_ROOM_TOKENS`
 * below its window; otherwise `boundaryTokens`, or `boundaryFraction` of a smaller window.
 */
export function boundaryLine(
	model: { provider: string; id: string; contextWindow: number },
	boundary: Pick<BoundarySettings, "boundaryTokens" | "boundaryFraction" | "modelBoundaryTokens">,
): number {
	const named = modelBoundary(model, boundary.modelBoundaryTokens);
	if (named !== undefined) return Math.max(0, Math.min(named, model.contextWindow - ANSWER_ROOM_TOKENS));
	return Math.min(boundary.boundaryTokens, Math.floor(model.contextWindow * boundary.boundaryFraction));
}

/**
 * Durable's compaction settings when Live Ledger supplies the text of every compaction. Pi Durable compacts when the context
 * passes `contextWindow - reserveTokens`, so each model's reserve puts its boundary at its `boundaryLine`. Background compaction
 * is off (`backgroundTokens: 0`): no model call is left to run in the background. With `autoCompact` false the boundary stays
 * at Pi Durable's own line, 16,384 tokens below the window. pi's own compaction keys are not read here: one number
 * with two sources is the part that drifts (`ignoredCompactionKeys` names any that are set).
 */
export function boundaryCompaction(boundary: BoundarySettings): NonNullable<HarnessSettings["compaction"]> {
	const base = { enabled: true, backgroundTokens: 0, keepRecentTokens: boundary.keepRecentTokens, reserveTokens: 16384 };
	if (!boundary.autoCompact) return base;
	return {
		...base,
		modelOverrides: Object.fromEntries(
			boundary
				.models()
				.filter((model) => model.contextWindow > 0)
				.map((model) => [`${model.provider}/${model.id}`, { reserveTokens: model.contextWindow - boundaryLine(model, boundary) }]),
		),
	};
}

/** pi's compaction keys that are set, globally or for the project, and that `boundaryCompaction` does not read. */
export function ignoredCompactionKeys(settings: SettingsManager): string[] {
	const keys = new Set<string>();
	for (const compaction of [settings.getGlobalSettings().compaction, settings.getProjectSettings().compaction]) {
		if (compaction?.reserveTokens !== undefined) keys.add("compaction.reserveTokens");
		if (compaction?.keepRecentTokens !== undefined) keys.add("compaction.keepRecentTokens");
		for (const model of Object.keys(compaction?.modelOverrides ?? {})) keys.add(`compaction.modelOverrides["${model}"]`);
	}
	return [...keys].sort();
}

/**
 * How many times a failed request to the model is tried again when pi's settings file does not say. Stock pi's default
 * is 3: with its waits of 2, 4 and 8 seconds a run gives up after about 15 seconds. Every Pi agent of Ryan's reaches every
 * model through one route (a tunnel to the tower's provider broker), and anything that takes that route down for longer
 * than 15 seconds ended every turn in progress, with nothing to start it again: on Dec 6, 2026 an update of the broker
 * did it to three threads; on Dec 5 a rate limit did it to two, which waited 15 hours for Ryan to write to them. With
 * pi's own waits (2 s doubling, at most 60 s each) 10 tries last 362 seconds. Why 10 and not more: ThroughLine's screen
 * does not show a waiting retry, so a thread that cannot go on looks like it is working for as long as the tries last.
 * Ryan, Dec 4, 2026: "not having to babysit the whole time and not deal with bottlenecks".
 */
export const KEEP_TRYING_RETRIES = 10;

/**
 * Harness settings read at every use from pi's settings. Automatic compaction is on: with Live Ledger's `boundary` settings
 * its lines apply (`boundaryCompaction`); without them (Live Ledger absent or switched off) Pi Durable's own policy and
 * pi's compaction token keys (`compactionSettings`), as before Live Ledger. Everything else follows pi's own settings
 * file.
 */
export function harnessSettings(settings: SettingsManager, boundary?: BoundarySettings | (() => BoundarySettings)): HarnessSettings {
	// A function is called at every read, so Live Ledger's settings file is read again when it changes (no restart).
	const currentBoundary = typeof boundary === "function" ? boundary : boundary === undefined ? undefined : () => boundary;
	return {
		get stream() {
			const provider = settings.getProviderRetrySettings();
			const idle = settings.getHttpIdleTimeoutMs();
			return {
				timeoutMs: provider.timeoutMs ?? (idle === 0 ? 2147483647 : idle),
				maxRetryDelayMs: provider.maxRetryDelayMs,
				...(provider.maxRetries === undefined ? {} : { maxRetries: provider.maxRetries }),
			};
		},
		get compaction() {
			return currentBoundary === undefined ? compactionSettings(settings) : boundaryCompaction(currentBoundary());
		},
		get retry() {
			// pi's settings file wins when it names a number, global or project (getSettings is the two merged).
			const set = settings.getSettings().retry?.maxRetries;
			return { ...settings.getRetrySettings(), ...(typeof set === "number" ? {} : { maxRetries: KEEP_TRYING_RETRIES }) };
		},
		get steeringMode() {
			return settings.getSteeringMode();
		},
		get followUpMode() {
			return settings.getFollowUpMode();
		},
	};
}

/** What the prompt and the skill commands read for one working folder: its context files and skills. */
export type FolderResources = { contextFiles: { path: string; content: string }[]; skills: Skill[] };

/**
 * Skills Ship Warden ships beside the program (show-me), so the skill commands ThroughLine's menu offers are listed for
 * the model without an edit to pi's settings. A shipped skill wins over any skill of the same name in pi's default,
 * project or configured skills: `ryan ship check durable` checks these bytes, the others nothing checks.
 */
export const SHIPPED_SKILLS: readonly string[] = [SHIPPED_SHOW_ME_SKILL];
// When show-me carries its tool, commands the agent runs find it through SHOW_ME_HOME (show-me.md).
if (existsSync(join(SHIPPED_SHOW_ME, "dist/cli.js"))) process.env.SHOW_ME_HOME = SHIPPED_SHOW_ME;

/**
 * Pi's resources for the program: the global APPEND_SYSTEM.md, refreshed at request time, and each folder's context files and skills,
 * loaded once per folder as pi does at startup. The prompt and skill-command submission share one copy.
 */
export class AgentResources {
	readonly #settings: SettingsManager;
	readonly #fallbackCwd: string;
	readonly #folders = new Map<string, FolderResources>();
	#append?: { revision: string; text: string | undefined };

	constructor(settings: SettingsManager, fallbackCwd: string) {
		this.#settings = settings;
		this.#fallbackCwd = fallbackCwd;
	}

	/** The working folder a request's prompt is built for. */
	cwdOf(input: PromptInput): string {
		return input.env?.cwd ?? input.agent.cwd ?? this.#fallbackCwd;
	}

	/** Context files and skills of a working folder; the program's own folder when none is given. */
	folder(cwd: string = this.#fallbackCwd): FolderResources {
		let found = this.#folders.get(cwd);
		if (found === undefined) {
			const agentDir = getAgentDir();
			// Pi's loader keeps the first skill of a name, so the pinned ones are loaded on their own and replace same-named others.
			const shipped = SHIPPED_SKILLS.filter((file) => existsSync(file));
			const pinned = shipped.length > 0 ? loadSkills({ cwd, agentDir, skillPaths: shipped, includeDefaults: false }).skills : [];
			const pinnedNames = new Set(pinned.map((skill) => skill.name));
			const others = loadSkills({ cwd, agentDir, skillPaths: this.#settings.getSkillPaths(), includeDefaults: true }).skills;
			found = {
				contextFiles: loadProjectContextFiles({ cwd, agentDir }),
				skills: [...others.filter((skill) => !pinnedNames.has(skill.name)), ...pinned],
			};
			this.#folders.set(cwd, found);
		}
		return found;
	}

	/**
	 * The global `APPEND_SYSTEM.md` in pi's agent folder, or undefined. A project's own APPEND_SYSTEM.md is not read:
	 * stock pi reads it only for projects the user trusted, and the program has no trust prompt.
	 */
	append(): string | undefined {
		const file = join(getAgentDir(), "APPEND_SYSTEM.md");
		const stat = statSync(file, { throwIfNoEntry: false, bigint: true });
		if (!stat) {
			this.#append = undefined;
			return undefined;
		}
		const revision = `${stat.ino}:${stat.size}:${stat.ctimeNs}:${stat.mtimeNs}`;
		if (this.#append?.revision !== revision) {
			const text = readFileSync(file, "utf8").trim();
			this.#append = { revision, text: text || undefined };
		}
		return this.#append.text;
	}
}

// Durable's own coding tools (`CodingTools`), described in this program's words; their schemas are Durable's
// (for example edit takes `edits[].oldText`).
const TOOL_LINES: Record<string, { line: string; rules: string[] }> = {
	read: { line: "Read file contents", rules: ["Use read to examine files instead of cat or sed."] },
	bash: { line: "Execute bash commands (ls, grep, find, etc.)", rules: [] },
	edit: {
		line: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
		rules: [
			"Use edit for targeted changes. Batch changes to one file in a single call.",
			"Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
		],
	},
	write: { line: "Create or overwrite files", rules: ["Use write only for new files or complete rewrites."] },
	search_history: {
		line: "Search your own full stored history, also entries a compaction summary replaced",
		rules: [
			"After a compaction the summary is not the record: every earlier entry is still stored, and search_history reaches it. Use it before relying on the summary for exact words, paths or results.",
		],
	},
};
const PREAMBLE =
	"You are a coding agent run by ThroughLine's Pi Durable agent program. Help users inspect files, run commands, and modify code.";
const PI_PROMPT_NAME = "pi-prompt";

// Durable agents work on the Pi harness, Pi Durable and this program, so they keep stock pi's pointer to current
// documentation, scoped to this program instead of interactive pi.
const DURABLE_PACKAGE_DIR = packageFilesDir("pi-durable", () => {
	let directory = dirname(createRequire(import.meta.url).resolve("@earendil-works/pi-durable"));
	while (!existsSync(join(directory, "package.json")) && dirname(directory) !== directory) directory = dirname(directory);
	return directory;
});
const DOCS = `Pi and Pi Durable documentation (read when working on the Pi harness, Pi Durable, their SDKs, extensions, skills, models or providers):
- Pi: ${getReadmePath()}; additional docs ${getDocsPath()}${existsSync(getExamplesPath()) ? `; examples ${getExamplesPath()} (extensions, custom tools, SDK)` : ""}
- Pi Durable: ${join(DURABLE_PACKAGE_DIR, "README.md")}; specification and docs ${join(DURABLE_PACKAGE_DIR, "docs")}
- Resolve docs/... and examples/... under these folders, not the current working directory.
- Before changing the harness or Pi Durable, read the relevant docs and examples in full, following related cross-references.
- This agent runs on Pi Durable, not interactive pi: interactive pi's TUI, keybindings and themes do not apply to it.`;

// Skill commands are ordinary text: the user's message is stored as typed, and the model opens the named skill's file
// with read, so its body is a stored tool result of the run the message started. Stock pi's skill list leaves out
// command-only skills (disable-model-invocation), so they are listed here with the rule that reads them.
function commandsText(skills: readonly Skill[]): string {
	const commands = skills.filter((skill) => skill.disableModelInvocation);
	const lines = [
		"When the user's message begins with /<name> for a command listed below, or /skill:<name> for any listed skill or command, or names one as $<name>, the form ThroughLine's skill picker inserts, read that file with read before anything else and follow it. The rest of the message is its arguments; where the file says $ARGUMENTS, use that text.",
	];
	if (commands.length > 0) {
		lines.push("", "<available_commands>");
		for (const command of commands) {
			lines.push(
				"  <command>",
				`    <name>${escapeXml(command.name)}</name>`,
				`    <description>${escapeXml(command.description)}</description>`,
				`    <location>${escapeXml(command.filePath)}</location>`,
				"  </command>",
			);
		}
		lines.push("</available_commands>");
	}
	return commands.length > 0 || skills.length > 0 ? lines.join("\n") : "";
}

const escapeXml = (text: string) =>
	text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** The program's system prompt as one Durable extension: preamble, tools, rules, addendum, context, skills, folder. */
export function createPiPrompt(
	resources: AgentResources,
	storeDir: string,
	readsUnavailable: () => string | undefined = () => undefined,
	threadOf: (conversationId: number) => string | undefined = () => undefined,
) {
	const ownTools = (input: PromptInput) => input.agent.tools.map((tool) => tool.name).filter((name) => name in TOOL_LINES);
	return defineExtension({
		name: PI_PROMPT_NAME,
		sections: [
			section("preamble", () => PREAMBLE, { tag: false }),
			section("tools", (input) => {
				const lines = ownTools(input).map((name) => `- ${name}: ${TOOL_LINES[name]?.line}`);
				return `${lines.length > 0 ? lines.join("\n") : "(none)"}\n\nAdditional tools may be available.`;
			}),
			section("rules", (input) => {
				const names = ownTools(input);
				const rules = [
					...(names.includes("bash") ? ["Use bash for file operations like ls, rg, find"] : []),
					...names.flatMap((name) => TOOL_LINES[name]?.rules ?? []),
					"Be concise in your responses",
					"Show file paths clearly when working with files",
				];
				return rules.map((rule) => `- ${rule}`).join("\n");
			}),
			section("docs", () => DOCS),
			section("addendum", () => resources.append()),
			section("project_context", (input) => {
				const files = resources.folder(resources.cwdOf(input)).contextFiles;
				if (files.length === 0) return undefined;
				return [
					"Project-specific instructions and guidelines:",
					...files.map(({ path, content }) => `<project_instructions path="${path}">\n${content}\n</project_instructions>`),
				].join("\n\n");
			}),
			section("skills", (input) => {
				const skills = resources.folder(resources.cwdOf(input)).skills;
				const text = [formatSkillsForPrompt(skills, "read").trim(), commandsText(skills)].filter((part) => part.length > 0).join("\n\n");
				return text.length > 0 ? text : undefined;
			}),
			// The old show-me body asks for "the transcript path your system prompt names"; the store folder is that path now, and
			// show-me asks the agent that owns it for the live branch (owner-read.ts). If the read socket failed, the thread says so.
			section("transcript", (input) => {
				const unavailable = readsUnavailable();
				// A thread forked from another lives in that thread's store, as one conversation of it (threads.ts): its transcript
				// is that conversation, never the store's own thread's.
				if (threadOf(Number(input.conversationId)) !== undefined) {
					return `This conversation's transcript is conversation ${Number(input.conversationId)} of the store ${storeDir}. This thread was forked from another thread and shares that thread's store, so a reader must name the conversation: \`--read-store ${storeDir} --conversation ${Number(input.conversationId)}\`; commands you run also get both as PI_DURABLE_STORE and PI_DURABLE_CONVERSATION. Reading the store without naming the conversation reads the other thread.`;
				}
				return unavailable === undefined
					? `This conversation's transcript, for skills such as show-me: ${storeDir} (show-me asks this running agent for the live branch at that moment).`
					: `This conversation's transcript is in ${storeDir}, but show-me cannot read it now: ${unavailable}. show-me will say so if run; tell the user plainly.`;
			}),
			section("cwd", (input) => resources.cwdOf(input).replace(/\\/g, "/")),
		],
	});
}

/**
 * The extensions every start installs, in the same order. Pi Durable resolves stored extension names against this
 * registry, so a restart must install exactly these again ("After a restart, install the same extensions again").
 */
export function createAgentRegistry(
	resources: AgentResources,
	storeDir: string,
	agentId: string,
	extra: {
		first?: readonly Extension[];
		after?: readonly Extension[];
		readsUnavailable?: () => string | undefined;
		/** The other thread a conversation belongs to (threads.ts), or undefined for the store's own thread. */
		threadOf?: (conversationId: number) => string | undefined;
		/** Prepares the images `read` returns; without it `read` refuses an image over the model's limits. */
		images?: ImageProcessor;
	} = {},
): Registry {
	const registry = createRegistry();
	for (const extension of extra.first ?? []) registry.install(extension);
	registry.install(defineExtension({
		name: "coding-tools",
		tools: [createReadTool(extra.images === undefined ? {} : { images: extra.images }), createWriteTool(), createEditTool(), createBashTool({
			prepare(execution, api) {
				// The program's environment as the program was started (built-env.ts: not the Pi package folder it set for itself),
				// and no inherited stock Pi identity to impersonate this Durable store.
				execution.env = Object.fromEntries(Object.entries(forChildren()).filter(([name]) => name !== "PI_SESSION_ID" && name !== "PI_SESSION_FILE"));
				// A command runs as the thread its conversation belongs to: the store's own, or the thread forked into this store.
				// The store and conversation are the thread's address; a reader inside the agent needs both to read a fork.
				execution.env.PI_SESSION_ID = extra.threadOf?.(Number(api.conversationId)) ?? agentId;
				execution.env.PI_DURABLE_STORE = storeDir;
				execution.env.PI_DURABLE_CONVERSATION = String(Number(api.conversationId));
				execution.env.PI_DURABLE_TASK = String(Number(api.taskId));
				execution.inheritEnv = false;
			},
		})],
	}));
	registry.install(createPiPrompt(resources, storeDir, extra.readsUnavailable, extra.threadOf));
	registry.install(createWorkExtension());
	for (const extension of extra.after ?? []) registry.install(extension);
	return registry;
}

/** One execution environment per directory, shared by every conversation in it. */
export class ExecutionEnvs {
	readonly #defaultCwd: string;
	readonly #envs = new Map<string, NodeExecutionEnv>();

	constructor(defaultCwd: string) {
		this.#defaultCwd = defaultCwd;
	}

	readonly env = ({ cwd = this.#defaultCwd }: EnvTarget): NodeExecutionEnv => {
		let env = this.#envs.get(cwd);
		if (env === undefined) {
			env = new NodeExecutionEnv({ cwd });
			this.#envs.set(cwd, env);
		}
		return env;
	};

	async cleanup(context: Context): Promise<void> {
		const envs = [...this.#envs.values()];
		this.#envs.clear();
		for (const env of envs) await env.cleanup(context);
	}
}

/**
 * The model a new root conversation starts with: an explicit `provider/model`, else pi's default provider and model.
 * With neither, or a default that does not resolve, it starts with no model and ThroughLine's first configure sets
 * one; it never picks another model that happens to have a login.
 */
export function initialModel(
	settings: SettingsManager,
	models: ModelRuntime,
	cli: string | undefined,
): { model?: ModelRef; thinkingLevel?: ModelThinkingLevel } {
	const resolved =
		cli !== undefined
			? resolveCliModel({ cliModel: cli, modelRuntime: models })
			: resolveCliModel({ cliProvider: settings.getDefaultProvider(), cliModel: settings.getDefaultModel(), modelRuntime: models });
	if (resolved.error !== undefined || resolved.model === undefined) {
		if (cli !== undefined) throw new Error(`MODEL_NOT_RESOLVED: ${resolved.error ?? cli}`);
		return {};
	}
	// The resolver turns an unknown id under a known provider into a custom model. Right for an explicit --model;
	// for a saved default it means a model that no longer exists, so wait for ThroughLine's configure instead.
	if (cli === undefined && models.getModel(resolved.model.provider, resolved.model.id) === undefined) return {};
	// A model named without a level takes pi's default thinking level, as the coding agent does.
	const thinkingLevel = resolved.thinkingLevel ?? settings.getDefaultThinkingLevel();
	return {
		model: { provider: resolved.model.provider, modelId: resolved.model.id },
		...(thinkingLevel === undefined ? {} : { thinkingLevel }),
	};
}
