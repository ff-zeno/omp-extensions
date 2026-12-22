import { existsSync } from "node:fs";
import type { AgyHost, StartParams, TurnResult } from "./runner";
import { effortAllowed, type Effort, type Family, type JobMode } from "./safety";

export const ULTRA_THIRD_PARTY_ALLOWANCE =
	"monthly Google AI Ultra allowance in third-party apps";

const FAMILY_FROM_MODEL = /^(?:gemini-(helium)|gemini-4-(neon|carbon))(?:-|$)/i;
const RECOVERY_PARENT = (taskId: string) => `recovery:${taskId}`;

export type SubagentFailureRecoveryEvent = {
	taskId: string;
	assignment: string;
	context?: string;
	agentInstructions?: string;
	provider: string;
	model: string;
	effort?: string;
	thinkingLevel?: string;
	cwd: string;
	schema?: unknown;
	schemaUnsupported?: boolean;
	readOnly: boolean;
	isolated: boolean;
	planActive: boolean;
	abortSignal?: AbortSignal;
	error: string;
	executedToolCount: number;
	customTools: boolean;
	restrictToolNames: boolean;
	allowRestrictedExtensionTools: boolean;
	inheritedSecrets: boolean;
	perCallModel: boolean;
	offline: boolean;
};

export type WorkerAssignment = Omit<SubagentFailureRecoveryEvent, "error"> & {
	onStarted?: (jobId: string) => void;
	onToolActivity?: StartParams["onToolActivity"];
};

export type SubagentFailureRecoveryResult =
	| { action: "continue" }
	| { action: "recovered"; data?: unknown; output?: string; followUp?: string }
	| { action: "terminal"; error: string };

export type RecoveryHost = Pick<AgyHost, "start" | "wait" | "cancel">;

export function isUltraThirdPartyAllowanceError(error: string): boolean {
	return error.includes(ULTRA_THIRD_PARTY_ALLOWANCE);
}

export function familyFromModel(model: string): Family | undefined {
	const match = FAMILY_FROM_MODEL.exec(model);
	if (!match) return undefined;
	const family = (match[1] ?? match[2])?.toLowerCase();
	if (family === "helium" || family === "neon" || family === "carbon") return family;
	return undefined;
}

/** Exact agy efforts only. Session level wins; legacy lo/med/hi only if no session level. */
export function effortFromEvent(thinkingLevel?: string, effort?: string): Effort | undefined {
	const fromLevel = asAgyEffort(thinkingLevel, false);
	if (fromLevel) return fromLevel;
	if (thinkingLevel !== undefined && thinkingLevel !== "") return undefined;
	return asAgyEffort(effort, true);
}

function asAgyEffort(raw: string | undefined, allowLegacy: boolean): Effort | undefined {
	if (raw === undefined || raw === "") return undefined;
	const value = raw.toLowerCase();
	if (value === "low") return "low";
	if (value === "medium") return "medium";
	if (value === "high") return "high";
	if (value === "xhigh") return "xhigh";
	if (!allowLegacy) return undefined;
	if (value === "lo") return "low";
	if (value === "med") return "medium";
	if (value === "hi") return "high";
	return undefined;
}

export function jsonSchemaForAgy(
	schema: unknown,
): { schema?: Record<string, unknown>; unsupported?: boolean } {
	if (schema === undefined || schema === null) return {};
	if (typeof schema !== "object" || Array.isArray(schema)) return { unsupported: true };
	if (!("type" in schema) || schema.type !== "object") return { unsupported: true };
	return { schema: { ...schema } };
}

function recoveryAssignment(event: WorkerAssignment): string {
	let text = event.assignment;
	if (event.agentInstructions) {
		text += `\n\nAgent instructions:\n${event.agentInstructions}`;
	}
	if (event.context) {
		text += `\n\nContext:\n${event.context}`;
	}
	return text;
}

function decline(event: WorkerAssignment): string | undefined {
	if (event.executedToolCount > 0) return "tools";
	if (event.customTools) return "customTools";
	if (event.inheritedSecrets) return "secrets";
	if (event.perCallModel) return "perCallModel";
	if (event.offline) return "offline";
	if (event.allowRestrictedExtensionTools) return "restrictedTools";
	if (event.restrictToolNames && !event.readOnly && !event.planActive) return "restrictedTools";
	if (event.schemaUnsupported) return "schema";
	if (jsonSchemaForAgy(event.schema).unsupported) return "schema";
	if (!effortFromEvent(event.thinkingLevel, event.effort)) return "effort";
	if (event.isolated && (!event.cwd || !existsSync(event.cwd))) return "isolation";
	return undefined;
}

function jobMode(event: WorkerAssignment): JobMode {
	if (event.planActive || event.readOnly) return "review";
	return "implement";
}

function terminalFromTurn(turn: TurnResult): SubagentFailureRecoveryResult {
	if (turn.status === "cancelled") {
		return { action: "terminal", error: turn.error || "agy recovery cancelled" };
	}
	if (turn.status === "needs_input") {
		return {
			action: "terminal",
			error: turn.question
				? `agy recovery needs input; original task not completed: ${turn.question}`
				: "agy recovery needs input; original task not completed",
		};
	}
	return { action: "terminal", error: turn.error || "agy recovery failed" };
}

export async function recoverSubagentFailure(
	event: SubagentFailureRecoveryEvent,
	host: RecoveryHost | undefined,
): Promise<SubagentFailureRecoveryResult | undefined> {
	if (!host || event.provider !== "google-ai-ultra" || !isUltraThirdPartyAllowanceError(event.error)) return undefined;
	return runAssignment(event, host, RECOVERY_PARENT(event.taskId));
}

export async function runAssignment(
	event: WorkerAssignment,
	host: RecoveryHost,
	parentSessionId: string,
): Promise<SubagentFailureRecoveryResult | undefined> {
	const reason = decline(event);
	const family = familyFromModel(event.model);
	const effort = effortFromEvent(event.thinkingLevel, event.effort);
	if (reason || !family || !effort || !effortAllowed(family, effort)) {
		return event.provider === "agy"
			? { action: "terminal", error: `Antigravity cannot run this assignment: ${reason ?? "unsupported model or effort"}` }
			: undefined;
	}
	const schema = jsonSchemaForAgy(event.schema);
	if (event.abortSignal?.aborted) {
		return { action: "terminal", error: "agy recovery cancelled" };
	}
	const started = await host.start({
		family,
		effort,
		assignment: recoveryAssignment(event),
		cwd: event.cwd,
		mode: jobMode(event),
		...(schema.schema ? { jsonSchema: schema.schema } : {}),
		secrets: false,
		parentSessionId,
		silent: true,
		onToolActivity: event.onToolActivity,
	});
	if ("error" in started) {
		return { action: "terminal", error: started.error };
	}
	let cancelDone: Promise<void> | undefined;
	const requestCancel = () => {
		cancelDone ??= host.cancel(started.id).then(
			() => undefined,
			() => undefined,
		);
		return cancelDone;
	};
	if (event.abortSignal?.aborted) {
		await requestCancel();
		return { action: "terminal", error: "agy recovery cancelled" };
	}
	const onAbort = () => {
		void requestCancel();
	};
	event.abortSignal?.addEventListener("abort", onAbort, { once: true });
	try {
		event.onStarted?.(started.id);
		const turn = await host.wait([started.id], parentSessionId, event.abortSignal, undefined, true);
		if (event.abortSignal?.aborted) {
			await requestCancel();
			return { action: "terminal", error: "agy recovery cancelled" };
		}
		if (turn.status !== "done") {
			await requestCancel();
			return terminalFromTurn(turn);
		}
		return { action: "recovered", data: turn.structuredOutput, output: turn.response };
	} catch (error) {
		await requestCancel();
		return {
			action: "terminal",
			error: error instanceof Error ? error.message : String(error),
		};
	} finally {
		event.abortSignal?.removeEventListener("abort", onAbort);
	}
}
