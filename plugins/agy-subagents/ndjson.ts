/** Incremental parser for `agy --output-format stream-json` NDJSON. */

export type AgyUsage = {
	input_tokens?: number;
	output_tokens?: number;
	thinking_tokens?: number;
	cache_read_tokens?: number;
	total_tokens?: number;
};

export type AgyToolInfo = {
	name?: string;
	parameters?: Record<string, unknown>;
	output?: string;
	error?: unknown;
};

export type AgySubagentInfo = {
	subagents?: Array<{
		type_name?: string;
		role?: string;
		conversation_id?: string;
		log_uri?: string;
		workspace_uris?: unknown;
	}>;
};

export type AgyStepUpdate = {
	conversation_id?: string;
	step_index?: number;
	state?: string;
	status?: string;
	step_type?: string;
	text_delta?: string;
	thinking_delta?: string;
	duration_seconds?: number;
	usage?: AgyUsage;
	tool_name?: string;
	tool_info?: AgyToolInfo;
	subagent_info?: AgySubagentInfo;
	error?: unknown;
};

export type AgyDeniedAction = {
	action?: string;
	display_name?: string;
};

export type AgyResult = {
	conversation_id?: string;
	status?: string;
	response?: string;
	error?: unknown;
	duration_seconds?: number;
	num_turns?: number;
	usage?: AgyUsage;
	structured_output?: unknown;
	json_schema?: unknown;
	denied_actions?: AgyDeniedAction[];
};

export type AgyInit = {
	cwd?: string;
	tools?: string[];
	permission_mode?: string;
	model?: string;
	agent?: string;
	json_schema?: unknown;
};

export type AgyStreamEvent = {
	event?: string;
	conversation_id?: string;
	init?: AgyInit;
	step_update?: AgyStepUpdate;
	result?: AgyResult;
	error?: unknown;
};

export type ParseError = { line: string; message: string };

export type ParseBatch = { events: AgyStreamEvent[]; errors: ParseError[] };

export class NdjsonParser {
	#buf = "";

	push(chunk: string): ParseBatch {
		this.#buf += chunk;
		return this.#drain(false);
	}

	flush(): ParseBatch {
		return this.#drain(true);
	}

	#drain(end: boolean): ParseBatch {
		const events: AgyStreamEvent[] = [];
		const errors: ParseError[] = [];
		for (;;) {
			const nl = this.#buf.indexOf("\n");
			if (nl < 0) break;
			const line = this.#buf.slice(0, nl).replace(/\r$/, "");
			this.#buf = this.#buf.slice(nl + 1);
			takeLine(line, events, errors);
		}
		if (end && this.#buf.length > 0) {
			const line = this.#buf.replace(/\r$/, "");
			this.#buf = "";
			takeLine(line, events, errors);
		}
		return { events, errors };
	}
}

function takeLine(line: string, events: AgyStreamEvent[], errors: ParseError[]): void {
	if (!line.trim()) return;
	try {
		const value: unknown = JSON.parse(line);
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			errors.push({ line, message: "NDJSON line is not an object" });
			return;
		}
		events.push(value as AgyStreamEvent);
	} catch (error) {
		errors.push({ line, message: error instanceof Error ? error.message : String(error) });
	}
}

export type TokenDelta = {
	input: number;
	output: number;
	thinking: number;
	cacheRead: number;
	total: number;
};

export function usageTotals(usage: AgyUsage | undefined): TokenDelta {
	return {
		input: usage?.input_tokens ?? 0,
		output: usage?.output_tokens ?? 0,
		thinking: usage?.thinking_tokens ?? 0,
		cacheRead: usage?.cache_read_tokens ?? 0,
		total: usage?.total_tokens ?? 0,
	};
}

export function tokenDelta(previous: TokenDelta | undefined, current: AgyUsage | undefined): TokenDelta {
	const now = usageTotals(current);
	if (!previous) return now;
	return {
		input: now.input - previous.input,
		output: now.output - previous.output,
		thinking: now.thinking - previous.thinking,
		cacheRead: now.cacheRead - previous.cacheRead,
		total: now.total - previous.total,
	};
}

export type TurnStatus = "done" | "failed" | "cancelled" | "needs_input" | "waiting";

export function questionLine(response: string | undefined): string | undefined {
	if (!response) return undefined;
	const match = response.match(/(?:^|\n)QUESTION:\s*(.+?)\s*$/m);
	const text = match?.[1]?.trim();
	return text || undefined;
}

export function mapResultStatus(status: string | undefined): TurnStatus {
	const value = (status ?? "").toUpperCase();
	if (value === "SUCCESS") return "done";
	if (value === "CANCELED" || value === "CANCELLED" || value === "INTERRUPTED") return "cancelled";
	return "failed";
}

function errorText(error: unknown): string {
	if (typeof error === "string") return error;
	if (!error || typeof error !== "object") return "";
	const row = error as { message?: unknown; type?: unknown };
	return typeof row.message === "string" ? row.message : "";
}

function errorType(error: unknown): string {
	if (!error || typeof error !== "object") return "";
	const row = error as { type?: unknown };
	return typeof row.type === "string" ? row.type : "";
}

function toolTarget(parameters: Record<string, unknown> | undefined): string {
	if (!parameters) return "";
	const keys = ["path", "Path", "CommandLine", "command", "url", "Url", "target"];
	for (const key of keys) {
		const value = parameters[key];
		if (typeof value === "string" && value) return value;
	}
	return "";
}

export function parseToolRefusal(event: AgyStreamEvent): string | undefined {
	const step = event.step_update;
	if (!step) return undefined;
	const error = step.tool_info?.error ?? step.error;
	const message = errorText(error);
	const type = errorType(error);
	if (!message && type !== "TOOL_ERROR") return undefined;
	if (type && type !== "TOOL_ERROR" && !/Matches user-configured deny rule/i.test(message) && !/Permission denied for /i.test(message)) {
		return undefined;
	}
	if (!/Matches user-configured deny rule/i.test(message) && !/Permission denied for /i.test(message) && type !== "TOOL_ERROR") {
		return undefined;
	}
	const denied = message.match(/Permission denied for ([A-Za-z_]+)\((.*)\)\.?/i);
	if (denied) return `refused: ${denied[1]}(${denied[2]})`;
	const tool = step.tool_name ?? step.tool_info?.name ?? "tool";
	return `refused: ${tool}(${toolTarget(step.tool_info?.parameters)})`;
}

export function parseDeniedActions(actions: AgyDeniedAction[] | undefined): string[] {
	if (!actions?.length) return [];
	return actions.map(action => `refused: ${action.action ?? "tool"}()`);
}

