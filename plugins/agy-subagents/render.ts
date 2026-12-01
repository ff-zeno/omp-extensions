import { basename } from "node:path";
import { jsx } from "@oh-my-pi/pi-tui";
import type { JobRecord } from "./runner";

type Spans = Array<{ s?: string; t: string }>;

const FAMILY_LABEL: Record<string, string> = {
	hydrogen: "Gemini 4 Hydrogen",
	neon: "Gemini 4 Neon",
	carbon: "Gemini 4 Carbon",
};

const THINKING: Record<string, string> = {
	low: "thinkingLow",
	medium: "thinkingMedium",
	high: "thinkingHigh",
	xhigh: "thinkingXhigh",
};

const NOTE_PREFIXES = [
	"changed during this turn:",
	"files changed in the folder during this review, not by this job:",
];

const COLLAPSED_MD_LINES = 3;
const STATUS_GLYPH = {
	success: { key: "status.success", fallback: "✔", style: "success" },
	error: { key: "status.error", fallback: "✘", style: "error" },
	warning: { key: "status.warning", fallback: "⚠", style: "warning" },
} as const;

export type RenderOptions = {
	expanded?: boolean;
	isPartial?: boolean;
	spinnerFrame?: number;
};

export type RenderTheme = {
	symbols?: {
		spinnerFrames?: readonly string[];
		symbol?: (key: string) => string;
	};
};

type Lookup = (id: string) => JobRecord | undefined;


function safe<T>(fn: () => T, fallback: () => T): T {
	try {
		return fn();
	} catch {
		return fallback();
	}
}

function text(spans: Spans, extra: Record<string, unknown> = {}) {
	return jsx("text", { spans, wrap: "word", ...extra });
}

function md(source: string, extra: Record<string, unknown> = {}) {
	return jsx("md", { text: source, ...extra });
}

function col(children: unknown[]) {
	return jsx("col", { children: children.filter(child => child != null && child !== false) });
}

function withSpinner(spans: Spans, spinning: boolean) {
	const head = text(spans);
	if (!spinning) return head;
	return jsx("row", { gap: "xs", children: [jsx("spinner", { tone: "muted" }), head] });
}

function firstSentence(raw: string): string {
	const flat = raw.trim().replace(/\s+/g, " ");
	if (!flat) return "";
	const match = flat.match(/^(.+?[.!?])(?:\s|$)/);
	return match?.[1] ?? flat;
}

function firstLine(raw: string): string {
	return raw.trim().split("\n")[0] ?? "";
}

function parseFamilyEffort(
	raw: string | undefined,
	fallbackFamily?: string,
	fallbackEffort?: string,
): { family: string; effort: string; label: string } {
	const text = (raw ?? "").toLowerCase();
	const family =
		(["hydrogen", "neon", "carbon"] as const).find(
			name => text === name || text.includes(`-${name}-`) || text.startsWith(`${name}-`) || text.endsWith(`-${name}`),
		) ??
		fallbackFamily ??
		"";
	const effort =
		(["xhigh", "high", "medium", "low"] as const).find(name => text === name || text.endsWith(`-${name}`)) ??
		fallbackEffort ??
		"";
	const label = FAMILY_LABEL[family] ?? (family ? `Gemini 4 ${family[0]!.toUpperCase()}${family.slice(1)}` : raw?.trim() || "");
	return { family, effort, label };
}

function modeTag(mode: string | undefined): string {
	if (mode === "review") return "review read-only";
	if (mode === "implement") return "implement";
	return mode?.trim() || "";
}

function thinkingToken(effort: string): string | undefined {
	return THINKING[effort];
}

function resultText(result: { content?: Array<{ text?: string }>; isError?: boolean }): string {
	const block = result.content?.[0];
	return block && typeof block.text === "string" ? block.text : "";
}

function fromRecord(record: JobRecord | undefined, fallbackId: string): {
	label: string;
	effort: string;
	mode: string;
	id: string;
} {
	if (!record) {
		const parsed = parseFamilyEffort(fallbackId);
		return { label: parsed.label || fallbackId, effort: parsed.effort, mode: "", id: fallbackId };
	}
	const parsed = parseFamilyEffort(record.model, record.family, record.effort);
	return {
		label: parsed.label || record.model,
		effort: parsed.effort || record.effort,
		mode: record.mode,
		id: record.id,
	};
}

function headSpans(opts: {
	label?: string;
	model: string;
	effort: string;
	mode?: string;
	folder?: string;
	id?: string;
}): Spans {
	const spans: Spans = [];
	const push = (t: string, s?: string) => {
		if (!t) return;
		if (spans.length > 0) spans.push({ t: " " });
		spans.push(s ? { s, t } : { t });
	};
	push(opts.label ?? "", "toolTitle strong");
	push(opts.model, "accent strong");
	if (opts.effort) push(opts.effort, thinkingToken(opts.effort) ?? "dim");
	const tag = modeTag(opts.mode);
	if (tag) push(`⟦${tag}⟧`, "dim");
	if (opts.folder) push(opts.folder, "muted");
	if (opts.id) push(opts.id, "dim");
	return spans.length > 0 ? spans : [{ t: opts.id || opts.model || "agy", s: "dim" }];
}

function withMark(spans: Spans, mark: { t: string; s?: string } | undefined): Spans {
	if (!mark?.t) return spans;
	return [{ t: mark.t, ...(mark.s ? { s: mark.s } : {}) }, { t: " " }, ...spans];
}

function spinning(options: RenderOptions | undefined): boolean {
	return options?.isPartial === true;
}

function statusKind(status: string, isError?: boolean): keyof typeof STATUS_GLYPH {
	if (isError || status === "failed") return "error";
	if (status === "done") return "success";
	return "warning";
}

function statusMark(theme: RenderTheme | undefined, kind: keyof typeof STATUS_GLYPH): { t: string; s: string } {
	const spec = STATUS_GLYPH[kind];
	const fromTheme = theme?.symbols?.symbol?.(spec.key);
	return { t: fromTheme || spec.fallback, s: spec.style };
}

function waitHeads(ids: string[], lookup: Lookup, spinning: boolean): unknown[] {
	if (ids.length === 0) {
		return [withSpinner([{ s: "muted", t: "any job of this session" }], spinning)];
	}
	return ids.map(id => {
		const info = fromRecord(lookup(id), id);
		return withSpinner(
			headSpans({
				model: info.label || id,
				effort: info.effort,
				mode: info.mode,
				id,
			}),
			spinning,
		);
	});
}


function statusTone(status: string): { word: string; token: string } {
	switch (status) {
		case "done":
			return { word: "done", token: "success" };
		case "failed":
			return { word: "failed", token: "error" };
		case "waiting":
			return { word: "waiting", token: "warning" };
		case "cancelled":
			return { word: "cancelled", token: "warning" };
		case "needs_input":
			return { word: "needs input", token: "warning" };
		default:
			return { word: status || "done", token: "muted" };
	}
}

function splitNotes(body: string): { markdown: string; notes: string[] } {
	const notes: string[] = [];
	const kept: string[] = [];
	for (const line of body.split("\n")) {
		if (NOTE_PREFIXES.some(prefix => line.startsWith(prefix))) notes.push(line);
		else kept.push(line);
	}
	return { markdown: kept.join("\n").trim(), notes };
}

function parseWaitOutput(raw: string): {
	status: string;
	jobId: string;
	body: string;
	error?: string;
} {
	const lines = raw.split("\n");
	const head = lines[0] ?? "";
	const match = head.match(/^agy\s+(\S+)\s+(\S+)\s*$/);
	const rest: string[] = [];
	let error: string | undefined;
	for (const line of lines.slice(1)) {
		if (/^tokens\b/i.test(line.trim())) continue;
		if (/\b\d+(?:\.\d+)?s\b/.test(line.trim()) && line.trim().length < 12) continue;
		if (line.startsWith("QUESTION:")) {
			rest.push(line);
			continue;
		}
		rest.push(line);
	}
	const body = rest.join("\n").trim();
	return {
		jobId: match?.[1] ?? "",
		status: match?.[2] ?? "",
		body,
		error,
	};
}

function collapseMarkdown(source: string, expanded: boolean): { text: string; more: boolean } {
	if (expanded || !source) return { text: source, more: false };
	const lines = source.split("\n");
	if (lines.length <= COLLAPSED_MD_LINES) return { text: source, more: false };
	return { text: lines.slice(0, COLLAPSED_MD_LINES).join("\n"), more: true };
}

export function renderStartCall(
	args: Record<string, unknown>,
	options?: RenderOptions,
	theme?: RenderTheme,
) {
	return safe(
		() => {
			const family = String(args.model ?? "");
			const effort = String(args.effort ?? "");
			const parsed = parseFamilyEffort(family, family, effort);
			const folder = basename(typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : ".");
			const assignment = firstSentence(String(args.assignment ?? ""));
			return col([
				withSpinner(
					headSpans({
						label: "Antigravity",
						model: parsed.label,
						effort: parsed.effort || effort,
						mode: String(args.mode ?? ""),
						folder,
					}),
					spinning(options),
				),
				assignment
					? text([{ s: "muted", t: assignment }], { lines: 2, role: "omp.tool.context" })
					: undefined,
			]);
		},
		() => text([{ t: String(args.model ?? "agy_start"), s: "dim" }]),
	);
}

export function renderStartResult(result: { content?: Array<{ text?: string }>; isError?: boolean }) {
	return safe(
		() => {
			if (result.isError) {
				const message = resultText(result).trim() || "failed";
				return text([{ s: "error", t: message }], { role: "omp.tool.error" });
			}
			return undefined;
		},
		() => undefined,
	);
}

export function renderWaitCall(
	args: Record<string, unknown>,
	lookup: Lookup,
	options?: RenderOptions,
	theme?: RenderTheme,
) {
	return safe(
		() => {
			const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
			return col(waitHeads(ids, lookup, spinning(options)));
		},
		() => text([{ t: "any job of this session", s: "muted" }]),
	);
}

export function renderWaitResult(
	result: { content?: Array<{ text?: string }>; isError?: boolean },
	options: RenderOptions | undefined,
	theme: RenderTheme | undefined,
	args: Record<string, unknown> | undefined,
	lookup: Lookup,
) {
	return safe(
		() => {
			if (spinning(options)) {
				const ids = Array.isArray(args?.ids) ? args.ids.map(String) : [];
				return col(waitHeads(ids, lookup, true));
			}
			const raw = resultText(result);
			const parsed = parseWaitOutput(raw);
			const status = statusTone(result.isError ? "failed" : parsed.status);
			const mark = statusMark(theme, statusKind(parsed.status, result.isError));
			const { markdown, notes } = splitNotes(parsed.body);
			const collapsed = collapseMarkdown(markdown, options?.expanded === true);
			const children: unknown[] = [text(withMark([{ s: status.token, t: status.word }], mark))];
			if (collapsed.text) children.push(md(collapsed.text));
			if (collapsed.more) children.push(text([{ s: "dim", t: "⟦ctrl+o: Expand⟧" }]));
			for (const note of notes) children.push(text([{ s: "muted", t: note }]));
			return col(children);
		},
		() => text([{ t: "", s: "dim" }]),
	);
}

export function renderSendCall(
	args: Record<string, unknown>,
	lookup: (id: string) => JobRecord | undefined,
) {
	return safe(
		() => {
			const id = String(args.id ?? "");
			const info = fromRecord(lookup(id), id);
			const message = firstLine(String(args.message ?? ""));
			return col([
				text(headSpans({ model: info.label || id, effort: info.effort, id })),
				message ? text([{ s: "muted", t: message }], { lines: 1 }) : undefined,
			]);
		},
		() => text([{ t: String(args.id ?? "agy_send"), s: "dim" }]),
	);
}

export function renderPlain(value: string) {
	return safe(
		() => text([{ t: value }]),
		() => text([{ t: value }]),
	);
}
