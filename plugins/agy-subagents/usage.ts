import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandRunner } from "./safety";
import { checkHourlyStarts, DEFAULT_MAX_STARTS_PER_HOUR, pruneStarts, sleep, withFlock, writeAtomic } from "./safety";
import type { Family } from "./safety";

export type UsageAmount = {
	used?: number;
	limit?: number;
	remaining?: number;
	usedFraction?: number;
	remainingFraction?: number;
	unit: "percent" | "tokens" | "requests" | "credits" | "usd" | "minutes" | "bytes" | "unknown";
};

export type UsageWindow = {
	id: string;
	label: string;
	durationMs?: number;
	resetsAt?: number;
};

export type UsageScope = {
	provider: string;
	modelId?: string;
	windowId?: string;
	shared?: boolean;
};

export type UsageLimit = {
	id: string;
	label: string;
	scope: UsageScope;
	window?: UsageWindow;
	amount: UsageAmount;
	status?: "ok" | "warning" | "exhausted" | "unknown";
};

export type UsageReport = {
	provider: string;
	fetchedAt: number;
	limits: UsageLimit[];
	notes?: string[];
	metadata?: Record<string, unknown>;
	raw?: unknown;
};

export type TurnLedgerRecord = {
	jobId: string;
	processNumber: number;
	turnNumber: number;
	input: number;
	output: number;
	thinking: number;
	cacheRead: number;
	total: number;
};

export type UsageFile = {
	reports: UsageReport[];
	fetchedAt?: number;
	nextAllowedAt?: number;
	ledger: TurnLedgerRecord[];
	starts: number[];
};

const USAGE_STALE_MS = 10 * 60 * 1000;
const USAGE_TIMEOUT_MS = 30_000;
const USAGE_BACKOFF_MS = 5 * 60 * 1000;

export function usageFilePath(stateDir: string): string {
	return join(stateDir, "usage.json");
}

export function emptyUsageFile(): UsageFile {
	return { reports: [], ledger: [], starts: [] };
}

export function readUsageFile(stateDir: string): UsageFile {
	const path = usageFilePath(stateDir);
	if (!existsSync(path)) return emptyUsageFile();
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return normalizeUsageFile(parsed);
	} catch {
		return emptyUsageFile();
	}
}

function normalizeUsageFile(parsed: unknown): UsageFile {
	if (Array.isArray(parsed)) {
		return { reports: parsed as UsageReport[], ledger: [], starts: [] };
	}
	if (!parsed || typeof parsed !== "object") return emptyUsageFile();
	const rec = parsed as Record<string, unknown>;
	const reports = Array.isArray(rec.reports) ? (rec.reports as UsageReport[]) : [];
	const ledger = Array.isArray(rec.ledger) ? (rec.ledger as TurnLedgerRecord[]) : [];
	const starts = Array.isArray(rec.starts) ? rec.starts.filter((n): n is number => typeof n === "number") : [];
	return {
		reports,
		ledger,
		starts,
		fetchedAt: typeof rec.fetchedAt === "number" ? rec.fetchedAt : undefined,
		nextAllowedAt: typeof rec.nextAllowedAt === "number" ? rec.nextAllowedAt : undefined,
	};
}

export function writeUsageFile(stateDir: string, file: UsageFile): void {
	mkdirSync(stateDir, { recursive: true });
	writeAtomic(usageFilePath(stateDir), `${JSON.stringify(file, null, 2)}\n`);
}

export function ledgerKey(record: Pick<TurnLedgerRecord, "jobId" | "processNumber" | "turnNumber">): string {
	return `${record.jobId}:${record.processNumber}:${record.turnNumber}`;
}

export async function recordTurnLedger(stateDir: string, record: TurnLedgerRecord): Promise<boolean> {
	return withFlock(join(stateDir, "usage.lock"), () => {
		const file = readUsageFile(stateDir);
		const key = ledgerKey(record);
		if (file.ledger.some(row => ledgerKey(row) === key)) return false;
		file.ledger.push(record);
		writeUsageFile(stateDir, file);
		return true;
	});
}

export async function recordStart(
	stateDir: string,
	now: number,
	max = DEFAULT_MAX_STARTS_PER_HOUR,
): Promise<{ starts: number[] } | { error: string }> {
	return withFlock(join(stateDir, "usage.lock"), () => {
		const file = readUsageFile(stateDir);
		const hourly = checkHourlyStarts(file.starts, now, max);
		if (!hourly.ok) return { error: hourly.reason };
		file.starts = pruneStarts([...file.starts, now], now);
		writeUsageFile(stateDir, file);
		return { starts: file.starts };
	});
}

export function amountPresent(amount: UsageAmount | undefined): boolean {
	if (!amount) return false;
	return (
		amount.used !== undefined ||
		amount.limit !== undefined ||
		amount.remaining !== undefined ||
		amount.usedFraction !== undefined ||
		amount.remainingFraction !== undefined
	);
}

export function usedFractionOf(amount: UsageAmount): number | undefined {
	if (amount.usedFraction !== undefined) return amount.usedFraction;
	if (amount.used !== undefined && amount.limit !== undefined && amount.limit > 0) return amount.used / amount.limit;
	if (amount.unit === "percent" && amount.used !== undefined) return amount.used / 100;
	if (amount.remainingFraction !== undefined) return Math.max(0, 1 - amount.remainingFraction);
	return undefined;
}

export function sanitizeReports(reports: UsageReport[]): UsageReport[] {
	return reports.map(report => ({
		...report,
		provider: "agy",
		limits: report.limits.filter(limit => amountPresent(limit.amount)),
	}));
}

export function familyExhausted(reports: UsageReport[], family: Family): boolean {
	for (const report of reports) {
		for (const limit of report.limits) {
			const model = limit.scope.modelId ?? "";
			if (model && !model.includes(family)) continue;
			const used = usedFractionOf(limit.amount);
			if (limit.status === "exhausted" || (used !== undefined && used >= 1)) return true;
		}
	}
	return false;
}

/** Live `agy -p /usage`: shared Gemini vs Claude/GPT pools as remaining percent, not per-family. */
export function parseUsageStdout(text: string, now = Date.now()): UsageReport[] {
	const trimmed = text.trim();
	if (!trimmed) return [];
	try {
		const json: unknown = JSON.parse(trimmed);
		const fromJson = reportsFromUnknown(json, now);
		if (fromJson.length > 0) return sanitizeReports(fromJson);
	} catch {
		/* not JSON; parse the text grammar */
	}
	const limits: UsageLimit[] = [];
	for (const rawLine of trimmed.split("\n")) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const parsed = parseUsageLine(line);
		if (parsed) limits.push(parsed);
	}
	if (limits.length === 0) return [];
	return sanitizeReports([
		{
			provider: "agy",
			fetchedAt: now,
			limits,
			metadata: { email: "Antigravity (via agy)" },
			raw: text,
		},
	]);
}

function reportsFromUnknown(json: unknown, now: number): UsageReport[] {
	if (Array.isArray(json)) {
		if (json.every(item => item && typeof item === "object" && "limits" in item && "provider" in item)) {
			return json as UsageReport[];
		}
		const limits: UsageLimit[] = [];
		for (const item of json) {
			const limit = limitFromUnknown(item, now);
			if (limit) limits.push(limit);
		}
		if (limits.length === 0) return [];
		return [
			{
				provider: "agy",
				fetchedAt: now,
				limits,
				metadata: { email: "Antigravity (via agy)" },
				raw: json,
			},
		];
	}
	if (json && typeof json === "object") {
		const rec = json as Record<string, unknown>;
		if (Array.isArray(rec.limits) || Array.isArray(rec.windows)) {
			const rows = (rec.limits ?? rec.windows) as unknown[];
			const limits = rows.map(item => limitFromUnknown(item, now)).filter((row): row is UsageLimit => !!row);
			return [
				{
					provider: "agy",
					fetchedAt: now,
					limits,
					metadata: { email: "Antigravity (via agy)" },
					raw: json,
				},
			];
		}
	}
	return [];
}

function limitFromUnknown(item: unknown, _now: number): UsageLimit | undefined {
	if (!item || typeof item !== "object") return undefined;
	const rec = item as Record<string, unknown>;
	const family = familyOf(String(rec.model ?? rec.modelId ?? rec.family ?? rec.label ?? ""));
	const label = typeof rec.label === "string" ? rec.label : family ?? "agy";
	const usedFraction =
		typeof rec.usedFraction === "number"
			? rec.usedFraction
			: typeof rec.used_percent === "number"
				? rec.used_percent / 100
				: typeof rec.used === "number" && typeof rec.limit === "number" && rec.limit > 0
					? rec.used / rec.limit
					: undefined;
	const resetsAt = resetMillis(rec.resetsAt ?? rec.resets_at ?? rec.reset);
	const exhausted = rec.status === "exhausted" || rec.exhausted === true;
	const amount: UsageAmount = {
		usedFraction: exhausted ? (usedFraction ?? 1) : usedFraction,
		used: typeof rec.used === "number" ? rec.used : undefined,
		limit: typeof rec.limit === "number" ? rec.limit : undefined,
		unit: usedFraction !== undefined || exhausted ? "percent" : "unknown",
	};
	if (!amountPresent(amount) && !exhausted) return undefined;
	if (exhausted && amount.usedFraction === undefined) amount.usedFraction = 1;
	return {
		id: `${family ?? label}-usage`,
		label,
		scope: { provider: "agy", modelId: family ?? undefined },
		window: resetsAt !== undefined ? { id: "window", label: "window", resetsAt } : { id: "window", label: "window" },
		amount,
		status: exhausted ? "exhausted" : usedFraction !== undefined && usedFraction >= 1 ? "exhausted" : "ok",
	};
}

function parseUsageLine(line: string): UsageLimit | undefined {
	const cols = line.split("\t").map(part => part.trim()).filter(Boolean);
	if (cols.length >= 3) return parseUsageTsv(cols);
	return undefined;
}

function parseUsageTsv(cols: string[]): UsageLimit | undefined {
	const group = cols[0]!;
	const windowLabel = cols[1]!;
	const pct = cols[2]!.match(/(\d+(?:\.\d+)?)\s*%/);
	if (!pct) return undefined;
	const remainingFraction = Number(pct[1]) / 100;
	if (!Number.isFinite(remainingFraction)) return undefined;
	const usedFraction = Math.min(1, Math.max(0, 1 - remainingFraction));
	const resetsAt = epochOrReset(cols[3]);
	const windowId = /week/i.test(windowLabel) ? "weekly" : /hour|five/i.test(windowLabel) ? "five-hour" : "window";
	const durationMs = windowId === "weekly" ? 7 * 86_400_000 : windowId === "five-hour" ? 5 * 3_600_000 : undefined;
	const gemini = /gemini/i.test(group);
	return {
		id: `${usageSlug(group)}-${windowId}`,
		label: `${group} ${windowLabel}`,
		scope: { provider: "agy", shared: true, modelId: gemini ? undefined : "claude-gpt" },
		window: { id: windowId, label: windowLabel, durationMs, resetsAt },
		amount: { usedFraction, remainingFraction, unit: "percent" },
		status: usedFraction >= 1 ? "exhausted" : "ok",
	};
}

function usageSlug(text: string): string {
	return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agy";
}

function epochOrReset(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const parsed = resetMillis(value);
	if (parsed === undefined || parsed < 86_400_000) return undefined;
	return parsed;
}

function familyOf(text: string): Family | undefined {
	const lower = text.toLowerCase();
	if (lower.includes("hydrogen")) return "hydrogen";
	if (lower.includes("neon")) return "neon";
	if (lower.includes("carbon")) return "carbon";
	return undefined;
}

function resetMillis(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value !== "string") return undefined;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

export type UsageReaderOptions = {
	stateDir: string;
	runner: CommandRunner;
	agyPath: string;
	now?: () => number;
};

const inFlight = new Map<string, Promise<UsageReport[]>>();

export async function refreshUsage(opts: UsageReaderOptions): Promise<UsageReport[]> {
	const existing = inFlight.get(opts.stateDir);
	if (existing) return existing;
	const pending = refreshUsageLocked(opts).finally(() => {
		inFlight.delete(opts.stateDir);
	});
	inFlight.set(opts.stateDir, pending);
	return pending;
}

async function refreshUsageLocked(opts: UsageReaderOptions): Promise<UsageReport[]> {
	const lockPath = join(opts.stateDir, "usage.lock");
	const now = opts.now?.() ?? Date.now();
	const skip = await withFlock(lockPath, () => {
		const file = readUsageFile(opts.stateDir);
		if (file.fetchedAt !== undefined && now - file.fetchedAt < USAGE_STALE_MS && file.reports.length > 0) {
			return { skip: true as const, reports: file.reports };
		}
		if (file.nextAllowedAt !== undefined && now < file.nextAllowedAt) {
			return { skip: true as const, reports: file.reports };
		}
		return { skip: false as const };
	});
	if (skip.skip) return skip.reports;
	let result: { stdout: string; stderr: string; code: number };
	try {
		result = await Promise.race([
			opts.runner([opts.agyPath, "-p", "/usage"], { timeoutMs: USAGE_TIMEOUT_MS }),
			timeoutResult(USAGE_TIMEOUT_MS),
		]);
	} catch {
		result = { stdout: "", stderr: "usage read failed", code: 1 };
	}
	return withFlock(lockPath, () => {
		const file = readUsageFile(opts.stateDir);
		if (result.code !== 0) {
			file.nextAllowedAt = now + USAGE_BACKOFF_MS;
			writeUsageFile(opts.stateDir, file);
			return file.reports;
		}
		file.reports = parseUsageStdout(result.stdout, now);
		file.fetchedAt = now;
		file.nextAllowedAt = undefined;
		writeUsageFile(opts.stateDir, file);
		return file.reports;
	});
}

async function timeoutResult(ms: number): Promise<{ stdout: string; stderr: string; code: number }> {
	await sleep(ms);
	return { stdout: "", stderr: "timeout", code: 1 };
}

export function quotaReportsForFile(file: UsageFile): UsageReport[] {
	return file.reports.map(report => ({
		...report,
		provider: "agy",
		metadata: { ...report.metadata, email: "Antigravity (via agy)" },
	}));
}

