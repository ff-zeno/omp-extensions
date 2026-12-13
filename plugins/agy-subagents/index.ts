import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as codingAgent from "@oh-my-pi/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	renderPlain,
	renderSendCall,
	renderStartCall,
	renderStartResult,
	renderWaitCall,
	renderWaitResult,
} from "./render";
import { AgyHost, defaultCommandRunner, type HostOptions, type TurnResult } from "./runner";
import { recoverSubagentFailure, runAssignment } from "./recovery";
import { defaultStateDir, splitArgv, type Effort, type Family, type JobMode } from "./safety";

const HOST_KEY = Symbol.for("omp.agy-subagents.host.v1");
const TOOLS = ["agy_start", "agy_send", "agy_wait", "agy_status", "agy_cancel"] as const;
const BRIEF_PATH = join(import.meta.dir, "brief.md");

type ProgrammaticContext = ExtensionContext & { programmatic?: boolean };

type HostBag = { host: AgyHost; pi: ExtensionAPI };

function bag(): HostBag | undefined {
	const globalRef = globalThis as Record<PropertyKey, unknown>;
	const value = globalRef[HOST_KEY];
	if (!value || typeof value !== "object") return undefined;
	if (!("host" in value)) return undefined;
	return value as HostBag;
}

function setBag(next: HostBag): void {
	(globalThis as Record<PropertyKey, unknown>)[HOST_KEY] = next;
}

export function getHost(): AgyHost | undefined {
	return bag()?.host;
}

export function resetHost(): void {
	delete (globalThis as Record<PropertyKey, unknown>)[HOST_KEY];
}

export type PluginOptions = Partial<HostOptions> & { activateMainOnly?: boolean; terminalCommand?: string };

export function loadBrief(cwd: string, home = homedir()): { brief: string; overlay?: string } {
	const brief = existsSync(BRIEF_PATH) ? readFileSync(BRIEF_PATH, "utf8") : "";
	const local = join(cwd, ".agy-brief.overlay.md");
	const config = join(home, ".config", "agy-subagents", "brief.overlay.md");
	const overlayPath = existsSync(local) ? local : existsSync(config) ? config : undefined;
	const overlay = overlayPath ? readFileSync(overlayPath, "utf8") : undefined;
	return { brief, overlay };
}

function isMain(ctx: ExtensionContext): boolean {
	return ctx.agent?.kind === "main";
}

function isProgrammatic(ctx: ExtensionContext): boolean {
	const extra: ProgrammaticContext = ctx;
	return extra.programmatic === true;
}

function inPlanMode(ctx: ExtensionContext): boolean {
	const state = ctx.sessionModes?.getState();
	if (!state) return false;
	return state.plan.status === "active" || state.plan.status === "paused";
}

function refuse(message: string) {
	return { content: [{ type: "text" as const, text: message }], isError: true };
}

function ok(text: string) {
	return { content: [{ type: "text" as const, text: text }] };
}

function parseFamily(value: unknown): Family | undefined {
	if (value === "hydrogen" || value === "neon" || value === "carbon") return value;
	return undefined;
}

function parseEffort(value: unknown): Effort | undefined {
	if (value === "low" || value === "medium" || value === "high" || value === "xhigh") return value;
	return undefined;
}

function parseMode(value: unknown): JobMode | undefined {
	if (value === "implement" || value === "review") return value;
	return undefined;
}

function guard(ctx: ExtensionContext): string | undefined {
	if (!isMain(ctx)) return "agy tools are available only on the main agent";
	if (isProgrammatic(ctx)) return "agy tools refuse programmatic callers (eval, tool-bridge, workpool)";
	return undefined;
}

function formatTurn(result: TurnResult): string {
	const parts = [`agy ${result.jobId} ${result.status}`];
	if (result.question) parts.push(`QUESTION: ${result.question}`);
	if (result.error) parts.push(result.error);
	if (result.response) parts.push(result.response);
	if (result.structuredOutput !== undefined) parts.push(JSON.stringify(result.structuredOutput));
	if (result.tokens) parts.push(`tokens ${result.tokens.total}`);
	return parts.join("\n");
}


export function terminalArgv(template: string, title: string, command: string): string[] {
	return splitArgv(template).map(part => part.replaceAll("{title}", title).replaceAll("{command}", command));
}

export async function openInTerminal(
	command: string,
	title: string,
	template = process.env.AGY_TERMINAL_COMMAND,
): Promise<string> {
	const raw = template?.trim();
	if (!raw) return command;
	const argv = terminalArgv(raw, title, command);
	if (argv.length === 0) return command;
	try {
		const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
		const code = await proc.exited;
		if (code === 0) return `opened terminal: ${title}`;
	} catch {
		/* missing binary: print the inner command */
	}
	return command;
}

export function createHost(opts: PluginOptions, pi?: ExtensionAPI): AgyHost {
	const home = opts.home ?? homedir();
	const stateDir = opts.stateDir ?? defaultStateDir(home);
	const cwdBrief = loadBrief(process.cwd(), home);
	const host = new AgyHost({
		stateDir,
		agyPath: opts.agyPath ?? "agy",
		home,
		now: opts.now,
		idleTimeoutMs: opts.idleTimeoutMs,
		turnTimeoutMs: opts.turnTimeoutMs,
		extraEnv: opts.extraEnv,
		commandRunner: opts.commandRunner ?? defaultCommandRunner(),
		usageRunner: opts.usageRunner ?? defaultCommandRunner(),
		readOwner: opts.readOwner,
		gitRunner: opts.gitRunner,
		secretsCommand: opts.secretsCommand ?? process.env.AGY_SECRETS_COMMAND,
		brief: opts.brief ?? cwdBrief.brief,
		overlay: opts.overlay ?? cwdBrief.overlay,
		deliver: opts.deliver ?? ((sessionId, result) => {
			if (!pi) return;
			void sessionId;
			pi.sendMessage(
				{ customType: "agy-turn", content: formatTurn(result), display: true },
				{ deliverAs: "aside" },
			);
		}),
		onSpawn: opts.onSpawn,
	});
	if (pi) setBag({ host, pi });
	return host;
}

export function register(pi: ExtensionAPI, options: PluginOptions = {}): AgyHost {
	const host = createHost(options, pi);
	host.reap();

	pi.on("execute_subagent", async (event, ctx) => {
		if (event.provider !== "agy") return;
		const blocked = guard(ctx);
		if (blocked) return { action: "terminal", error: blocked };
		return runAssignment(
			{ ...event, planActive: event.planActive || inPlanMode(ctx) },
			host,
			ctx.sessionManager.getSessionId(),
		);
	});

	pi.on("after_subagent_failure", async (event, ctx) => {
		if (guard(ctx)) return;
		return recoverSubagentFailure(
			{ ...event, planActive: event.planActive || inPlanMode(ctx) },
			host,
		);
	});

	// Stock OMP needs standalone tools. On patched OMP, task owns dispatch and presentation.
	if (Reflect.get(codingAgent, "SUBAGENT_EXECUTION_API_VERSION") === undefined) registerStandaloneTools(pi, host);

	pi.registerCommand("agy", {
		description: "List agy jobs, or watch, open, release, or cancel one: /agy [watch|open|release|cancel] <id>",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sessionId = ctx.sessionManager.getSessionId();
			if (parts.length === 0) {
				ctx.ui.notify(host.statusText(undefined, sessionId), "info");
				return;
			}
			const action = parts[0];
			const id = parts[1];
			if (action === "cancel" && id) {
				const cancelled = await host.cancel(id);
				ctx.ui.notify("error" in cancelled ? cancelled.error : `cancelled ${id}`, "error" in cancelled ? "warning" : "info");
				return;
			}
			if (action === "watch" && id) {
				const watched = host.watchCommand(id);
				if ("error" in watched) {
					ctx.ui.notify(watched.error, "warning");
					return;
				}
				const opened = await openInTerminal(watched.command, `agy ${id}`, options.terminalCommand);
				ctx.ui.notify(opened, "info");
				return;
			}
			if (action === "open" && id) {
				const opened = await host.beginTakeover(id);
				if ("error" in opened) {
					ctx.ui.notify(opened.error, "warning");
					return;
				}
				const text = await openInTerminal(opened.command, `agy ${id}`, options.terminalCommand);
				ctx.ui.notify(`${text} — lock held until /agy release ${id}`, "info");
				return;
			}
			if (action === "release" && id) {
				host.endTakeover(id);
				ctx.ui.notify(`released ${id}`, "info");
				return;
			}
			ctx.ui.notify(host.statusText(undefined, sessionId), "info");
		},
	});

	return host;
}

function registerStandaloneTools(pi: ExtensionAPI, host: AgyHost): void {
	const z = pi.zod;
	const stringField = () => z.string();
	const optionalString = () => z.string().optional();
	const optionalBool = () => z.boolean().optional();
	const optionalNumber = () => z.number().optional();

	pi.registerTool({
		name: "agy_start",
		label: "Agy start",
		description: [
			"Start a whole-task Gemini 4 worker (Hydrogen, Neon, or Carbon) through the Antigravity CLI, in agy's sandbox.",
			"Use task for ordinary Gemini 4 delegation. Use agy_start for explicit CLI jobs with direct follow-up control.",
			"mode: implement edits files in cwd; review reads and reports without editing. Pick review for reviews, audits, and questions.",
			"effort: use the effort the user names; otherwise medium (low for quick mechanical work, high or xhigh for hard reasoning).",
			"cwd defaults to the session folder. Write a self-contained assignment: the worker sees none of this conversation.",
			"Returns a job id at once; collect the result with agy_wait, and follow up with agy_send. Do not use this as a model proxy.",
		].join(" "),
		defaultInactive: true,
		loadMode: "essential",
		parameters: z.object({
			model: z.enum(["hydrogen", "neon", "carbon"]),
			effort: z.enum(["low", "medium", "high", "xhigh"]),
			assignment: stringField(),
			cwd: optionalString(),
			mode: z.enum(["implement", "review"]),
			jsonSchema: z.any().optional(),
			secrets: optionalBool(),
		}),
		renderCall(args, options, theme) {
			return renderStartCall(args as Record<string, unknown>, options, theme);
		},
		renderResult(result) {
			return renderStartResult(result);
		},
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const blocked = guard(ctx);
			if (blocked) return refuse(blocked);
			const family = parseFamily(params.model);
			const effort = parseEffort(params.effort);
			const mode = parseMode(params.mode);
			if (!family || !effort || !mode) return refuse("invalid model, effort, or mode");
			if (inPlanMode(ctx) && mode === "implement") {
				return refuse("agy_start refuses mode implement while the parent is in plan mode");
			}
			const started = await host.start({
				family,
				effort,
				assignment: String(params.assignment ?? ""),
				cwd: typeof params.cwd === "string" && params.cwd.trim() ? params.cwd : ctx.cwd,
				mode,
				jsonSchema: params.jsonSchema,
				secrets: params.secrets === true,
				parentSessionId: ctx.sessionManager.getSessionId(),
			});
			if ("error" in started) return refuse(started.error);
			return ok(`started ${started.id}`);
		},
	});

	pi.registerTool({
		name: "agy_send",
		label: "Agy send",
		description: "Queue a follow-up for an Antigravity job by its job ID after task or agy_start. Revives an idle conversation with --conversation.",
		defaultInactive: true,
		loadMode: "essential",
		parameters: z.object({
			id: stringField(),
			message: stringField(),
		}),
		renderCall(args) {
			return renderSendCall(args as Record<string, unknown>, id => host.get(id)?.record);
		},
		renderResult(result) {
			if (result.isError) return renderStartResult(result);
			return undefined;
		},
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const blocked = guard(ctx);
			if (blocked) return refuse(blocked);
			const job = host.get(String(params.id));
			if (job && inPlanMode(ctx) && job.record.mode === "implement") {
				return refuse("agy_send refuses follow-ups to implementation jobs while the parent is in plan mode");
			}
			const sent = await host.send(String(params.id), String(params.message ?? ""));
			if ("error" in sent) return refuse(sent.error);
			return ok(sent.queued ? `queued on ${params.id}` : `sent to ${params.id}`);
		},
	});

	pi.registerTool({
		name: "agy_wait",
		label: "Agy wait",
		description: "Block until one named agy job (or any running job of this session) ends its current turn, and return its result, refusals, and changed files.",
		defaultInactive: true,
		loadMode: "essential",
		parameters: z.object({
			ids: z.array(z.string()).optional(),
			timeoutSeconds: optionalNumber(),
		}),
		renderCall(args, options, theme) {
			return renderWaitCall(args as Record<string, unknown>, id => host.get(id)?.record, options, theme);
		},
		renderResult(result, options, theme, args) {
			return renderWaitResult(
				result,
				options,
				theme,
				args as Record<string, unknown> | undefined,
				id => host.get(id)?.record,
			);
		},
		async execute(_id, params, signal, _onUpdate, ctx) {
			const blocked = guard(ctx);
			if (blocked) return refuse(blocked);
			const ids = Array.isArray(params.ids) ? params.ids.map(String) : undefined;
			const result = await host.wait(
				ids,
				ctx.sessionManager.getSessionId(),
				signal,
				typeof params.timeoutSeconds === "number" ? params.timeoutSeconds : undefined,
			);
			return ok(formatTurn(result));
		},
	});

	pi.registerTool({
		name: "agy_status",
		label: "Agy status",
		description: "Show state, current tool, tokens, and elapsed time for one or all agy jobs.",
		defaultInactive: true,
		loadMode: "essential",
		parameters: z.object({
			id: optionalString(),
		}),
		renderCall(args) {
			return renderPlain(typeof args.id === "string" && args.id ? args.id : "agy jobs");
		},
		renderResult(result) {
			const block = result.content?.[0];
			return renderPlain(block && "text" in block ? String(block.text) : "");
		},
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const blocked = guard(ctx);
			if (blocked) return refuse(blocked);
			return ok(host.statusText(typeof params.id === "string" ? params.id : undefined, ctx.sessionManager.getSessionId()));
		},
	});

	pi.registerTool({
		name: "agy_cancel",
		label: "Agy cancel",
		description: "Stop an agy worker.",
		defaultInactive: true,
		loadMode: "essential",
		parameters: z.object({
			id: stringField(),
		}),
		renderCall(args) {
			return renderPlain(String(args.id ?? "agy_cancel"));
		},
		renderResult(result) {
			const block = result.content?.[0];
			return renderPlain(block && "text" in block ? String(block.text) : "");
		},
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const blocked = guard(ctx);
			if (blocked) return refuse(blocked);
			const cancelled = await host.cancel(String(params.id));
			if ("error" in cancelled) return refuse(cancelled.error);
			return ok(`cancelled ${params.id}`);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		if (!isMain(ctx)) return;
		const current = pi.getActiveTools();
		await pi.setActiveTools([...new Set([...current, ...TOOLS])]);
	});
}

export default function agySubagents(pi: ExtensionAPI): void {
	register(pi);
}
