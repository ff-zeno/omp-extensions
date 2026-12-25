// Routing runtime; loaded by index.ts only on OMP with subagent routing API v2.
// Routing policy belongs here; OMP core owns dispatch and effort transport.
import { NativeJudge, type UsageLimit, type UsageReport } from "@oh-my-pi/pi-ai";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { type ExtensionAPI, type ExtensionContext, getSupportedEfforts } from "@oh-my-pi/pi-coding-agent";
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import catalogData from "./catalog.json";
import guidanceData from "./guidance.json";
import { parseGuidance, registerSubagentGuidance, rememberSpawnChain } from "./guidance";
import reviewNotesData from "./review-notes.json";
import { parseReviewNotes, registerReviewNotes } from "./review-notes";
import {
	type AccountLabelTable,
	ASK_SLOT,
	highestSlot,
	slotPoolName,
	activeExperimentSlot,
	capEffort,
	type Catalog,
	choose,
	createCatalogReloader,
	type Decision,
	type Difficulty,
	DIFFICULTY_NAMES,
	effortForModel,
	type Effort,
	type EffortRange,
	type Evaluate,
	evaluatePlanningReadiness,
	fitEffort,
	isLiteralModel,
	type ModelRef,
	ORDINARY,
	parseAccountLabels,
	parseCatalog,
	parseDirective,
	parseWorkerAccountPins,
	type Persona,
	planWorkerAccountPins,
	type PlanProvenance,
	type WorkerAccountPins,
	planProvenance,
	type PoolMember,
	type PoolUsage,
	type PoolVerdict,
	preferPlanReviewMembers,
	rankPool,
	rotateCandidates,
	RoutingAuthenticationError,
	stepEffort,
	taskTypeEffortVaries,
	type UsageSummary,
} from "./routing";

const CATALOG_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "catalog.json");
const catalogReloader = createCatalogReloader(
	{
		mtimeMs: () => {
			try {
				return statSync(CATALOG_PATH).mtimeMs;
			} catch {
				return undefined;
			}
		},
		text: () => readFileSync(CATALOG_PATH, "utf8"),
	},
	parseCatalog(catalogData),
);
let catalogOverride: Catalog | undefined;
let experimentAgentDirOverride: string | undefined;
const inProcessExperimentCounters = new Map<string, number>();

function loadCatalog(): Catalog {
	return catalogOverride ?? catalogReloader.get();
}

let catalog = loadCatalog();
const STATE_ENTRY = "intelligent-auto-agents-state";
/**
 * Persona suggestions shared with the session-persona plugin through a process-wide registry keyed
 * `<parent agent id>:<child agent id>`. That plugin applies one only when the parent named no persona
 * and deletes it when the child starts; unclaimed entries expire.
 */
const PERSONA_SUGGESTIONS = Symbol.for("omp.persona-suggestions.v1");
const PERSONA_SUGGESTION_TTL_MS = 60_000;
type PersonaSuggestion = { persona: Persona; createdAt: number };

function suggestPersona(parentId: string, childId: string, persona: Persona): void {
	const store = globalThis as typeof globalThis & { [PERSONA_SUGGESTIONS]?: Map<string, PersonaSuggestion> };
	const suggestions = (store[PERSONA_SUGGESTIONS] ??= new Map());
	const now = Date.now();
	for (const [key, entry] of suggestions) {
		if (now - entry.createdAt > PERSONA_SUGGESTION_TTL_MS) suggestions.delete(key);
	}
	suggestions.set(`${parentId}:${childId}`, { persona, createdAt: now });
}

/** Jev's persona under the catalog ceiling: brute needs a rated difficulty no higher than `maxDifficulty`. */
function cappedPersona(decision: Decision): Persona | undefined {
	if (decision.persona !== "brute") return decision.persona;
	if (decision.difficulty === undefined) return "normal";
	return DIFFICULTY_NAMES.indexOf(decision.difficulty) <= DIFFICULTY_NAMES.indexOf(catalog.personas.maxDifficulty)
		? "brute"
		: "normal";
}
const AUTOMATIC_PINNED_AGENTS: Record<string, true> = { medium: true, slow1: true, slow2: true, slow3: true };

function isAutomaticPinnedAgent(agent: string): boolean {
	return AUTOMATIC_PINNED_AGENTS[agent] === true;
}

function parentClarificationReason(agent: string, decision: Decision): string {
	const detail = decision.reason.replaceAll("-", " ");
	return `[JEV Intercept] Parent clarification required before delegating this automatic ${agent} spawn; Jev could not confidently classify it (${detail}).`;
}

function scoutClarificationReason(decision: Decision): string {
	const detail = decision.reason.replaceAll("-", " ");
	return `[JEV Intercept] Scout assignments are limited to bounded read-only evidence collection. Reframe architecture or root-cause judgment as an evidence request; parent clarification required (${detail}).`;
}

type PoolReservation = {
	token: string;
	agent: string;
	member: string;
	counter: string;
	startedAt: number;
	claimedSessionId?: string;
	endedAt?: number;
};
type DemotionRecord = { failures: number; demotedUntil?: number };
type PoolUsageRegistry = {
	authStorage: {
		usage: {
			reports(options: {
				baseUrlResolver: (provider: string) => string | undefined;
				signal: AbortSignal;
			}): Promise<unknown>;
		};
		credentials: { credentials(provider: string): readonly unknown[] };
	};
	getProviderBaseUrl?: (provider: string) => string | undefined;
};
const poolReservations: PoolReservation[] = [];
const childReservationTokens = new Map<string, string>();
const poolDemotions = new Map<string, DemotionRecord>();
let reservationSequence = 0;
let inFlightPoolUsageReports: Promise<unknown> | undefined;
let inFlightAgyUsageReports: Promise<UsageReport[]> | undefined;
let agyRefreshBackoffUntil = 0;
const RESERVATION_SAFETY_MS = 2 * 60 * 60 * 1000;
const AGY_REFRESH_STALE_MS = 5 * 60 * 1000;
const AGY_REFRESH_BACKOFF_MS = 5 * 60 * 1000;
const AGY_REFRESH_TIMEOUT_MS = 15_000;

type AgyQuotaIo = {
	readText?: () => string | undefined;
	writeText?: (content: string) => void;
	runAgy?: () => Promise<{ code: number; stdout: string }>;
	now?: () => number;
};
let agyQuotaIoOverride: AgyQuotaIo | undefined;

export function setAgyQuotaIoForTests(io?: AgyQuotaIo): void {
	agyQuotaIoOverride = io;
}

export function resetSpeedPoolStateForTests(): void {
	poolReservations.length = 0;
	childReservationTokens.clear();
	poolDemotions.clear();
	reservationSequence = 0;
	inFlightPoolUsageReports = undefined;
	inFlightAgyUsageReports = undefined;
	agyRefreshBackoffUntil = 0;
	catalogOverride = undefined;
	experimentAgentDirOverride = undefined;
	inProcessExperimentCounters.clear();
	accountPinIoOverride = undefined;
	agyQuotaIoOverride = undefined;
}

export function setCatalogForTests(next: Catalog | undefined): void {
	catalogOverride = next;
}

export function setExperimentAgentDirForTests(dir: string | undefined): void {
	experimentAgentDirOverride = dir;
}

const PIN_FILES = ["account-pin.yml", "account-pin.yaml", "account-pin.json"] as const;
const LABEL_FILES = ["account-labels.yml", "account-labels.yaml", "account-labels.json"] as const;

type AccountPinIo = {
	pinText?: () => string | undefined;
	labelsText?: () => string | undefined;
};
let accountPinIoOverride: AccountPinIo | undefined;

export function setAccountPinIoForTests(io?: AccountPinIo): void {
	accountPinIoOverride = io;
}

function readOptionalText(filePath: string): string | undefined {
	try {
		return readFileSync(filePath, "utf8");
	} catch {
		return undefined;
	}
}

function firstExistingText(override: string | undefined, dir: string, names: readonly string[]): string | undefined {
	if (override?.trim()) return readOptionalText(override.trim());
	for (const name of names) {
		const text = readOptionalText(path.join(dir, name));
		if (text !== undefined) return text;
	}
	return undefined;
}

function loadWorkerAccountPinState(): {
	pins: WorkerAccountPins | undefined;
	labels: AccountLabelTable;
} {
	const pinText = accountPinIoOverride?.pinText
		? accountPinIoOverride.pinText()
		: firstExistingText(process.env.OMP_ACCOUNT_PIN, path.join(os.homedir(), ".omp", "agent"), PIN_FILES);
	const labelsText = accountPinIoOverride?.labelsText
		? accountPinIoOverride.labelsText()
		: firstExistingText(process.env.OMP_ACCOUNT_LABELS, path.join(os.homedir(), ".omp", "agent"), LABEL_FILES);
	let pins: WorkerAccountPins | undefined;
	if (pinText) {
		try {
			pins = parseWorkerAccountPins(pinText);
		} catch {
			pins = undefined;
		}
	}
	let labels = parseAccountLabels("");
	if (labelsText) {
		try {
			labels = parseAccountLabels(labelsText);
		} catch {
			labels = parseAccountLabels("");
		}
	}
	return { pins, labels };
}

type WorkerAuthStorage = {
	listOAuthAccounts?: (provider: string, sessionId?: string) => readonly {
		provider: string;
		credentialId: number;
		email?: string;
		accountId?: string;
		orgId?: string;
		orgName?: string;
	}[];
	pinSessionOAuthAccount?: (provider: string, sessionId: string, credentialId: number) => boolean;
};

function pinWorkerOAuthAccounts(ctx: ExtensionContext): void {
	try {
		if (ctx.agent?.kind === "main") return;
		const { pins, labels } = loadWorkerAccountPinState();
		if (!pins) return;
		const sessionId = ctx.sessionManager?.getSessionId?.();
		if (typeof sessionId !== "string" || !sessionId) return;
		const auth = (ctx.modelRegistry as { authStorage?: WorkerAuthStorage } | undefined)?.authStorage;
		if (!auth || typeof auth.pinSessionOAuthAccount !== "function") return;
		const listAccounts = (provider: string) => {
			try {
				return [...(auth.listOAuthAccounts?.(provider, sessionId) ?? [])];
			} catch {
				return [];
			}
		};
		for (const choice of planWorkerAccountPins(pins, listAccounts, labels)) {
			auth.pinSessionOAuthAccount(choice.provider, sessionId, choice.credentialId);
		}
	} catch {
		// A missing login or pin file must not block the worker.
	}
}

function experimentAgentDir(): string {
	if (experimentAgentDirOverride) return experimentAgentDirOverride;
	const override = process.env.PI_CODING_AGENT_DIR;
	if (override) return path.resolve(override);
	return path.join(os.homedir(), process.env.PI_CONFIG_DIR || ".omp", "agent");
}

type ExperimentRouteReport = {
	name: string;
	slot: string;
	rotation: number;
	candidate?: string;
	effort?: Effort;
	unavailable: string[];
	fellBack: boolean;
};

function advanceExperimentCounter(name: string, slot: string): number {
	const key = `${name}/${slot}`;
	const file = path.join(
		experimentAgentDir(),
		"intelligent-auto-agents",
		"experiments",
		name,
		slot.replaceAll("/", "--"),
	);
	try {
		mkdirSync(path.dirname(file), { recursive: true });
		let size = 0;
		try {
			size = statSync(file).size;
		} catch {
			size = 0;
		}
		appendFileSync(file, "x");
		return size;
	} catch {
		const next = inProcessExperimentCounters.get(key) ?? 0;
		inProcessExperimentCounters.set(key, next + 1);
		return next;
	}
}
type PoolRouteReport = {
	status?: string;
	active?: string;
	order?: string[];
	skipped?: string[];
	demoted?: string[];
	verdicts?: Record<string, PoolVerdict>;
};
type RouteOption = {
	slot: string;
	model: ModelRef;
	exact: string;
	effort?: Effort;
};
function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function poolUsageRegistry(ctx: ExtensionContext): PoolUsageRegistry | undefined {
	const candidateValue: unknown = ctx.modelRegistry;
	if (!record(candidateValue) || !record(candidateValue.authStorage)) return undefined;
	const authStorageValue = candidateValue.authStorage;
	if (!record(authStorageValue) || !record(authStorageValue.usage) || !record(authStorageValue.credentials)) return undefined;
	const usageValue = authStorageValue.usage;
	const credentialsValue = authStorageValue.credentials;
	if (typeof usageValue.reports !== "function" || typeof credentialsValue.credentials !== "function") return undefined;
	const candidate = candidateValue as unknown as PoolUsageRegistry;
	return candidate;
}

function isUsageReport(value: unknown): value is UsageReport {
	if (!record(value) || typeof value.provider !== "string" || !Number.isFinite(value.fetchedAt) || !Array.isArray(value.limits))
		return false;
	return value.limits.every(limit => {
		if (!record(limit) || typeof limit.id !== "string" || !record(limit.amount) || !record(limit.scope)) return false;
		return limit.window === undefined || record(limit.window);
	});
}

function isUsableOAuthCredential(value: unknown): boolean {
	let credential: unknown = value;
	if (record(value) && "credential" in value) {
		if (value.disabled === true || (value.disabledCause !== undefined && value.disabledCause !== null)) return false;
		credential = value.credential;
	}
	return record(credential) && credential.type === "oauth" && credential.disabled !== true;
}

function sharedPoolUsageReports(registry: PoolUsageRegistry): Promise<unknown> {
	if (!inFlightPoolUsageReports) {
		const timeoutSignal = AbortSignal.timeout(catalog.poolLimits.usageTimeoutMs);
		const pending = registry.authStorage.usage.reports({
			baseUrlResolver: provider => registry.getProviderBaseUrl?.(provider),
			signal: timeoutSignal,
		});
		inFlightPoolUsageReports = pending;
		void pending
			.finally(() => {
				if (inFlightPoolUsageReports === pending) inFlightPoolUsageReports = undefined;
			})
			.catch(() => {});
	}
	return inFlightPoolUsageReports;
}

async function awaitOwnSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T | undefined> {
	if (!signal) return await promise;
	if (signal.aborted) return undefined;
	const aborted = Promise.withResolvers<undefined>();
	const onAbort = () => aborted.resolve(undefined);
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		const outcome = await Promise.race([
			promise.then(value => ({ ok: true as const, value })),
			aborted.promise.then(() => ({ ok: false as const })),
		]);
		return outcome.ok ? outcome.value : undefined;
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

function agyUsageFilePath(): string {
	const fromEnv = process.env.XDG_STATE_HOME?.trim();
	const root = fromEnv || path.join(os.homedir(), ".local", "state");
	return path.join(root, "agy-subagents", "usage.json");
}

function writeAtomicText(filePath: string, content: string): void {
	mkdirSync(path.dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, filePath);
}

function agyResetMillis(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const parsed = Date.parse(value);
	if (!Number.isFinite(parsed) || parsed < 86_400_000) return undefined;
	return parsed;
}

function parseAgyUsageStdout(text: string, now: number): UsageReport[] {
	const trimmed = text.trim();
	if (!trimmed) return [];
	const limits: UsageLimit[] = [];
	for (const rawLine of trimmed.split("\n")) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const cols = line.split("\t").map(part => part.trim()).filter(Boolean);
		if (cols.length < 3) continue;
		const group = cols[0]!;
		const windowLabel = cols[1]!;
		const pct = cols[2]!.match(/(\d+(?:\.\d+)?)\s*%/);
		if (!pct) continue;
		const remainingFraction = Number(pct[1]) / 100;
		if (!Number.isFinite(remainingFraction)) continue;
		const usedFraction = Math.min(1, Math.max(0, 1 - remainingFraction));
		const resetsAt = agyResetMillis(cols[3]);
		const windowId = /week/i.test(windowLabel) ? "weekly" : /hour|five/i.test(windowLabel) ? "five-hour" : "window";
		const durationMs = windowId === "weekly" ? 7 * 86_400_000 : windowId === "five-hour" ? 5 * 3_600_000 : undefined;
		const gemini = /gemini/i.test(group);
		const slug = group.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agy";
		limits.push({
			id: `${slug}-${windowId}`,
			label: `${group} ${windowLabel}`,
			scope: { provider: "agy", shared: true, modelId: gemini ? undefined : "claude-gpt" },
			window: { id: windowId, label: windowLabel, durationMs, resetsAt },
			amount: { usedFraction, remainingFraction, unit: "percent" },
			status: usedFraction >= 1 ? "exhausted" : "ok",
		});
	}
	if (limits.length === 0) return [];
	return [
		{
			provider: "agy",
			fetchedAt: now,
			limits,
			metadata: { email: "Antigravity (via agy)" },
			raw: text,
		},
	];
}

function isAgyGeminiLimit(limit: UsageLimit): boolean {
	const modelId = limit.scope.modelId?.toLowerCase();
	if (modelId && (modelId.includes("claude") || modelId.includes("gpt"))) return false;
	if (modelId && (modelId.includes("gemini") || modelId.includes("helium") || modelId.includes("neon") || modelId.includes("carbon")))
		return true;
	const descriptor = `${limit.id} ${limit.label}`.toLowerCase();
	if (descriptor.includes("claude") || descriptor.includes("gpt")) return false;
	return modelId === undefined || descriptor.includes("gemini");
}

function remapAgyReportsForProvider(reports: readonly UsageReport[], provider: string): UsageReport[] {
	const mapped: UsageReport[] = [];
	for (const report of reports) {
		const limits = report.limits
			.filter(isAgyGeminiLimit)
			.map(limit => ({
				...limit,
				scope: { ...limit.scope, provider },
			}));
		if (limits.length === 0) continue;
		mapped.push({
			...report,
			provider,
			limits,
		});
	}
	return mapped;
}

async function defaultRunAgyUsage(): Promise<{ code: number; stdout: string }> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const proc = Bun.spawn(["agy", "-p", "/usage"], { stdout: "pipe", stderr: "ignore" });
		const stdoutPromise = proc.stdout && typeof proc.stdout !== "number"
			? new Response(proc.stdout).text().catch(() => "")
			: Promise.resolve("");
		const timedOut = Promise.withResolvers<{ code: number; stdout: string }>();
		timer = setTimeout(() => {
			try {
				proc.kill();
			} catch {}
			timedOut.resolve({ code: 1, stdout: "" });
		}, AGY_REFRESH_TIMEOUT_MS);
		const finished = proc.exited.then(async code => ({ code, stdout: await stdoutPromise }));
		return await Promise.race([finished, timedOut.promise]);
	} catch {
		return { code: 1, stdout: "" };
	} finally {
		clearTimeout(timer);
	}
}

function readAgyUsageCache(): {
	raw: Record<string, unknown>;
	reports: UsageReport[];
	nextAllowedAt?: number;
} {
	const text = agyQuotaIoOverride?.readText
		? agyQuotaIoOverride.readText()
		: readOptionalText(agyUsageFilePath());
	if (!text) return { raw: {}, reports: [] };
	try {
		const parsed: unknown = JSON.parse(text);
		if (!record(parsed)) return { raw: {}, reports: [] };
		const reports = Array.isArray(parsed.reports) ? parsed.reports.filter(isUsageReport) : [];
		const nextAllowedAt = typeof parsed.nextAllowedAt === "number" ? parsed.nextAllowedAt : undefined;
		return { raw: parsed, reports, nextAllowedAt };
	} catch {
		return { raw: {}, reports: [] };
	}
}

function writeAgyUsageCache(existing: Record<string, unknown>, reports: UsageReport[], now: number): void {
	const next = {
		...existing,
		reports,
		fetchedAt: now,
		ledger: Array.isArray(existing.ledger) ? existing.ledger : [],
	};
	delete (next as Record<string, unknown>).nextAllowedAt;
	const content = `${JSON.stringify(next, null, 2)}\n`;
	try {
		if (agyQuotaIoOverride?.writeText) agyQuotaIoOverride.writeText(content);
		else writeAtomicText(agyUsageFilePath(), content);
	} catch {
		// Cache write failures must not block routing.
	}
}

function sharedAgyUsageReports(maxAgeMs: number): Promise<UsageReport[]> {
	if (!inFlightAgyUsageReports) {
		const pending = (async (): Promise<UsageReport[]> => {
			const now = agyQuotaIoOverride?.now?.() ?? Date.now();
			const cache = readAgyUsageCache();
			const refreshThreshold = Math.min(AGY_REFRESH_STALE_MS, maxAgeMs);
			const isFresh =
				cache.reports.length > 0 &&
				cache.reports.every(report => Number.isFinite(report.fetchedAt) && now - report.fetchedAt < refreshThreshold);
			if (isFresh) return cache.reports;
			if (now < agyRefreshBackoffUntil || (cache.nextAllowedAt !== undefined && now < cache.nextAllowedAt)) {
				return cache.reports;
			}
			const run = agyQuotaIoOverride?.runAgy ?? defaultRunAgyUsage;
			const result = await run();
			if (result.code !== 0) {
				agyRefreshBackoffUntil = now + AGY_REFRESH_BACKOFF_MS;
				return cache.reports;
			}
			const freshNow = agyQuotaIoOverride?.now?.() ?? Date.now();
			const parsed = parseAgyUsageStdout(result.stdout, freshNow);
			if (parsed.length === 0) {
				agyRefreshBackoffUntil = freshNow + AGY_REFRESH_BACKOFF_MS;
				return cache.reports;
			}
			agyRefreshBackoffUntil = 0;
			// A job may have updated the token ledger while /usage was running.
			writeAgyUsageCache(readAgyUsageCache().raw, parsed, freshNow);
			return parsed;
		})();
		inFlightAgyUsageReports = pending;
		void pending
			.finally(() => {
				if (inFlightAgyUsageReports === pending) inFlightAgyUsageReports = undefined;
			})
			.catch(() => {});
	}
	return inFlightAgyUsageReports;
}

async function fetchPoolUsage(ctx: ExtensionContext, signal: AbortSignal | undefined): Promise<PoolUsage | undefined> {
	const registry = poolUsageRegistry(ctx);
	if (signal?.aborted) return undefined;
	let rawReports: unknown;
	try {
		if (registry) rawReports = await awaitOwnSignal(sharedPoolUsageReports(registry), signal);
	} catch {
		// The CLI cache is independent of OMP provider telemetry.
	}
	if (signal?.aborted) return undefined;
	let reports = Array.isArray(rawReports) ? rawReports.filter(isUsageReport).filter(report => report.provider !== "google-ai-ultra") : [];
	const providers = new Set(reports.map(report => report.provider));
	const credentialCounts: Record<string, number> = {};
	for (const provider of providers) {
		if (!registry || provider === "agy") continue;
		try {
			const credentials = registry.authStorage.credentials.credentials(provider);
			credentialCounts[provider] = credentials.filter(isUsableOAuthCredential).length;
		} catch {
			continue;
		}
	}
	const ignoredProviders = new Set(catalog.poolLimits.ignoreQuota ?? []);
	const agyProviders = (catalog.poolLimits.agyQuotaProviders ?? []).filter(provider => provider === "agy" && !ignoredProviders.has(provider));
	const missingAgyProviders = agyProviders.filter(
		provider => !reports.some(report => report.provider === provider && report.limits.length > 0),
	);
	if (missingAgyProviders.length > 0) {
		const agyReports = await awaitOwnSignal(sharedAgyUsageReports(catalog.poolLimits.maxReportAgeMs), signal);
		if (signal?.aborted) return undefined;
		if (agyReports && agyReports.length > 0) {
			for (const provider of missingAgyProviders) {
				const remapped = remapAgyReportsForProvider(agyReports, provider);
				if (remapped.length === 0) continue;
				reports = [...reports.filter(report => report.provider !== provider), ...remapped];
				delete credentialCounts[provider];
			}
		}
	}
	return reports.length || Array.isArray(rawReports) ? { reports, credentialCounts } : undefined;
}

function counterForModel(model: ModelRef): string | undefined {
	if (model.provider === "xai-oauth") return "xai-oauth:aggregate";
	if (model.provider === "anthropic") return "anthropic:shared";
	if (model.provider === "agy") return "agy:shared";
	return `${model.provider}:${model.id}`;
}

function isAggregateCreditReport(report: UsageReport): boolean {
	return report.limits.some(limit => limit.id.startsWith("xai-oauth:credits:"));
}

function reservationMatchesReport(reservation: PoolReservation, report: UsageReport): boolean {
	const separator = reservation.member.indexOf("/");
	if (separator <= 0) return false;
	const model: ModelRef = {
		provider: reservation.member.slice(0, separator),
		id: reservation.member.slice(separator + 1),
	};
	if (report.provider !== model.provider) return false;
	if (model.provider === "xai-oauth")
		return reservation.counter === "xai-oauth:aggregate" && isAggregateCreditReport(report);
	if (model.provider === "anthropic") return reservation.counter === "anthropic:shared";
	if (model.provider === "agy") return reservation.counter === "agy:shared";
	return false;
}

function matchingReservationReports(
	reservation: PoolReservation,
	reports: readonly UsageReport[],
	credentialCounts: Readonly<Record<string, number>> | undefined,
): readonly UsageReport[] | undefined {
	const matching = reports.filter(report => reservationMatchesReport(reservation, report));
	const provider = reservation.member.slice(0, reservation.member.indexOf("/"));
	const expected = credentialCounts?.[provider];
	if (expected !== undefined && matching.length < expected) return undefined;
	return matching;
}
function removeReservation(index: number): void {
	const [reservation] = poolReservations.splice(index, 1);
	if (
		reservation?.claimedSessionId !== undefined &&
		childReservationTokens.get(reservation.claimedSessionId) === reservation.token
	)
		childReservationTokens.delete(reservation.claimedSessionId);
}

function pruneReservations(
	reports: readonly UsageReport[],
	credentialCounts: Readonly<Record<string, number>> | undefined,
	nowMs: number,
): void {
	for (let index = poolReservations.length - 1; index >= 0; index--) {
		const reservation = poolReservations[index];
		if (nowMs - reservation.startedAt >= RESERVATION_SAFETY_MS) {
			removeReservation(index);
			continue;
		}
		if (reservation.endedAt === undefined) continue;
		const matchingReports = matchingReservationReports(reservation, reports, credentialCounts);
		if (matchingReports !== undefined && matchingReports.length > 0 && matchingReports.every(report => report.fetchedAt > reservation.endedAt!))
			removeReservation(index);
	}
}

function poolPenalties(members: readonly PoolMember[], usage: PoolUsage, nowMs: number): ReadonlyMap<string, number> {
	pruneReservations(usage.reports, usage.credentialCounts, nowMs);
	const penalties = new Map<string, number>();
	for (const member of members) {
		const counter = member.counter ?? counterForModel(member.model);
		if (counter === undefined) {
			penalties.set(member.id, 0);
			continue;
		}
		const reservation: PoolReservation = {
			token: "",
			agent: "",
			member: `${member.model.provider}/${member.model.id}`,
			counter,
			startedAt: nowMs,
		};
		const matchingReports = matchingReservationReports(reservation, usage.reports, usage.credentialCounts);
		const oldestReport =
			matchingReports === undefined || matchingReports.length === 0
				? Number.NEGATIVE_INFINITY
				: matchingReports.reduce(
						(oldest, report) => Math.min(oldest, report.fetchedAt),
						Number.POSITIVE_INFINITY,
					);
		const reservations = poolReservations.filter(candidate => {
			if (candidate.counter !== counter) return false;
			if (candidate.endedAt === undefined) return true;
			return candidate.endedAt > oldestReport;
		});
		penalties.set(counter, reservations.length * catalog.poolLimits.burstPenalty);
	}
	return penalties;
}

function activeDemotions(nowMs: number): ReadonlySet<string> {
	const active = new Set<string>();
	for (const [member, state] of poolDemotions) {
		if (state.demotedUntil !== undefined && state.demotedUntil <= nowMs) {
			state.failures = 0;
			state.demotedUntil = undefined;
		}
		if (state.demotedUntil !== undefined) active.add(member);
	}
	return active;
}

function reservationToken(agent: string, member: string, counter: string, startedAt: number): PoolReservation {
	const reservation: PoolReservation = {
		token: `pool-${++reservationSequence}`,
		agent,
		member,
		counter,
		startedAt,
	};
	poolReservations.push(reservation);
	return reservation;
}

function childSessionId(ctx: ExtensionContext): string | undefined {
	const manager = ctx.sessionManager as unknown as { getSessionId?: () => string };
	const id = manager.getSessionId?.();
	return typeof id === "string" && id.length > 0 ? id : undefined;
}

function claimChildReservation(ctx: ExtensionContext): void {
	if (ctx.agent.kind !== "sub") return;
	const sessionId = childSessionId(ctx);
	if (!sessionId || childReservationTokens.has(sessionId)) return;
	const reservation = poolReservations
		.filter(candidate => candidate.claimedSessionId === undefined && !candidate.member.startsWith("agy/") && candidate.agent === ctx.agent.name)
		.sort((left, right) => left.startedAt - right.startedAt)[0];
	if (!reservation) return;
	reservation.claimedSessionId = sessionId;
	childReservationTokens.set(sessionId, reservation.token);
}

function memberFromReservation(reservation: PoolReservation): ModelRef {
	const separator = reservation.member.indexOf("/");
	return {
		provider: reservation.member.slice(0, separator),
		id: reservation.member.slice(separator + 1),
	};
}

function settleChildReservation(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	event: { messages: readonly unknown[]; willContinue?: boolean },
): void {
	if (ctx.agent.kind !== "sub" || event.willContinue === true) return;
	const sessionId = childSessionId(ctx);
	if (!sessionId) return;
	const token = childReservationTokens.get(sessionId);
	if (!token) return;
	const reservation = poolReservations.find(candidate => candidate.token === token);
	if (!reservation || reservation.endedAt !== undefined) return;
	const lastAssistant = [...event.messages]
		.reverse()
		.find(message => record(message) && message.role === "assistant");
	const member = memberFromReservation(reservation);
	const reason = !lastAssistant || !record(lastAssistant) ? "no-assistant"
		: lastAssistant.stopReason === "aborted" ? "aborted"
		: lastAssistant.stopReason === "error" ? "error"
		: lastAssistant.provider !== member.provider || lastAssistant.model !== member.id ? "rollover" : "completed";
	settleReservation(pi, reservation, reason);
}

function settleReservation(pi: ExtensionAPI, reservation: PoolReservation, reason: string): void {
	if (reservation.endedAt !== undefined) return;
	const endedAt = Date.now();
	reservation.endedAt = endedAt;
	let outcome: "success" | "failure" | "unchanged" = "unchanged";
	let state = poolDemotions.get(reservation.member);
	if (reason === "error" || reason === "rollover") {
		outcome = "failure";
		if (!state || (state.demotedUntil !== undefined && state.demotedUntil <= endedAt)) state = { failures: 0 };
		state.failures++;
		if (state.failures >= catalog.poolLimits.failureDemoteAfter) state.demotedUntil = endedAt + catalog.poolLimits.demoteForMs;
		poolDemotions.set(reservation.member, state);
	} else if (reason === "completed") {
		outcome = "success";
		poolDemotions.delete(reservation.member);
	}
	const current = poolDemotions.get(reservation.member);
	pi.appendEntry("intelligent-auto-agents-pool", {
		token: reservation.token,
		member: reservation.member,
		outcome,
		reason,
		failureStreak: current?.failures ?? 0,
		...(current?.demotedUntil !== undefined ? { demotedUntil: current.demotedUntil } : {}),
	});
}


function thinkingLevel(effort: string): ThinkingLevel | undefined {
	return Object.values(ThinkingLevel).find(level => level === effort);
}
function formatUsage(usage: UsageSummary | undefined): string {
	if (!usage) return "";
	const tokens = usage.totalTokens === undefined ? "" : ` · ${usage.totalTokens} tok`;
	const cost = usage.cost === undefined ? "" : ` · $${usage.cost.toFixed(4)}`;
	return `${tokens}${cost}`;
}

function mergeUsage(...usages: Array<UsageSummary | undefined>): UsageSummary | undefined {
	const merged: UsageSummary = {};
	let hasUsage = false;
	for (const usage of usages) {
		if (!usage) continue;
		if (usage.inputTokens !== undefined) {
			merged.inputTokens = (merged.inputTokens ?? 0) + usage.inputTokens;
			hasUsage = true;
		}
		if (usage.outputTokens !== undefined) {
			merged.outputTokens = (merged.outputTokens ?? 0) + usage.outputTokens;
			hasUsage = true;
		}
		if (usage.totalTokens !== undefined) {
			merged.totalTokens = (merged.totalTokens ?? 0) + usage.totalTokens;
			hasUsage = true;
		}
		if (usage.cost !== undefined) {
			merged.cost = (merged.cost ?? 0) + usage.cost;
			hasUsage = true;
		}
	}
	return hasUsage ? merged : undefined;
}

function callerDetails(ctx: ExtensionContext): { callerAgent?: string; callerDepth?: number } {
	return ctx.agent.kind === "sub" ? { callerAgent: ctx.agent.name, callerDepth: ctx.agent.depth } : {};
}

function routingLabel(ctx: ExtensionContext): string {
	return ctx.agent.kind === "sub"
		? `Jev routing (from ${ctx.agent.name}, depth ${ctx.agent.depth})`
		: "Jev routing";
}
function retrySelector(model: { provider: string; id: string }, effort: string | undefined): string {
	return `${model.provider}/${model.id}${effort ? `:${effort}` : ""}`;
}

function selectorSuppressed(
	ctx: ExtensionContext,
	model: { provider: string; id: string },
	effort: string | undefined,
): boolean {
	const registry = ctx.modelRegistry as unknown as {
		isSelectorSuppressed?: (selector: string) => boolean;
	};
	return registry.isSelectorSuppressed?.(retrySelector(model, effort)) ?? false;
}

/** On-disk root of the session's `local://` protocol, mirroring OMP's own resolution. */
function localRoot(ctx: ExtensionContext): string {
	const options = ctx.localProtocolOptions;
	const artifacts = options?.getArtifactsDir?.();
	if (artifacts) return path.resolve(artifacts, "local");
	const raw = options?.getSessionId?.() ?? "session";
	const safe = raw.replace(/[^a-zA-Z0-9_.-]/g, "_") || "session";
	return path.join(os.tmpdir(), "omp-local", safe);
}

/** The plan document a plan-review brief names: a `local://` path, else an `.md` path in the brief. */
function planDocumentPath(ctx: ExtensionContext, brief: string): string | undefined {
	const local = brief.match(/local:\/\/[^\s)"'`]+/);
	if (local) {
		const root = path.resolve(localRoot(ctx));
		const resolved = path.resolve(root, local[0].slice("local://".length));
		return resolved.startsWith(root) ? resolved : undefined;
	}
	const relative = brief.match(/(?:^|[\s(])([\w./~-]*[\w-]\.md)\b/);
	if (!relative) return undefined;
	return path.isAbsolute(relative[1]) ? relative[1] : path.resolve(ctx.cwd, relative[1]);
}

/** Read a plan document's front matter, or undefined when it cannot be located or parsed. */
function readPlanProvenance(ctx: ExtensionContext, brief: string): PlanProvenance | undefined {
	const file = planDocumentPath(ctx, brief);
	if (!file) return undefined;
	try {
		return planProvenance(readFileSync(file, "utf8"), catalog.planMetadata);
	} catch {
		return undefined;
	}
}

export function register(pi: ExtensionAPI): void {
	catalog = loadCatalog();
	const guidance = parseGuidance(guidanceData, process.env[guidanceData.overridesEnv]);
	registerSubagentGuidance(pi, guidance);
	registerReviewNotes(
		pi,
		parseReviewNotes(reviewNotesData, guidance.families, process.env[reviewNotesData.overridesEnv]),
	);
	let enabled = catalog.enabled;
	let lastLine: string | undefined;

	function restore(ctx: ExtensionContext): void {
		catalog = loadCatalog();
		enabled = catalog.enabled;
		lastLine = undefined;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (
				entry.type === "custom" &&
				entry.customType === STATE_ENTRY &&
				entry.data &&
				typeof entry.data === "object" &&
				"enabled" in entry.data &&
				typeof entry.data.enabled === "boolean"
			)
				enabled = entry.data.enabled;
		}
		ctx.ui.setStatus("auto-agents", enabled ? "Auto-agents: on" : "Auto-agents: off");
	}
	function evaluator(ctx: ExtensionContext): Evaluate {
		return async (request, signal) => {
			const apiKey =
				(await ctx.modelRegistry.getApiKeyForProvider("typesafe", undefined, { signal })) ??
				process.env.TYPESAFE_API_KEY;
			if (!apiKey) throw new RoutingAuthenticationError();
			return new NativeJudge({ apiKey, model: catalog.jevModel, timeoutMs: catalog.timeoutMs }).judge(request, {
				signal,
			});
		};
	}

	function setActivity(ctx: ExtensionContext, message: string): void {
		if (ctx.hasUI) ctx.ui.setStatus("auto-agents", message);
	}

	function reportSkipped(ctx: ExtensionContext, agent: string, reason: string, message: string): void {
		pi.appendEntry("intelligent-auto-agents-decision", {
			source: "baseline",
			reason,
			agent,
			...callerDetails(ctx),
			catalogVersion: catalog.version,
			jevModel: catalog.jevModel,
		});
		lastLine = message;
		setActivity(ctx, message);
	}

	async function withJevActivity<T>(
		ctx: ExtensionContext,
		activity: string,
		run: () => Promise<T>,
	): Promise<{ result: T; latencyMs: number }> {
		const startedAt = performance.now();
		if (ctx.hasUI) {
			ctx.ui.setWorkingMessage(`🧠 Jev: ${activity}…`);
			setActivity(ctx, `Jev ${activity} · 0s`);
		}
		const timer = ctx.hasUI
			? setInterval(() => {
					setActivity(ctx, `Jev ${activity} · ${Math.floor((performance.now() - startedAt) / 1000)}s`);
				}, 1000)
			: undefined;
		let result: T;
		try {
			result = await run();
		} finally {
			clearInterval(timer);
			if (ctx.hasUI) {
				ctx.ui.setWorkingMessage();
				setActivity(ctx, enabled ? "Auto-agents: on" : "Auto-agents: off");
			}
		}
		return { result, latencyMs: Math.round(performance.now() - startedAt) };
	}

	function reportDecision(
		ctx: ExtensionContext,
		decision: Decision,
		agent: string,
		route: {
			slot?: string;
			model?: string;
			thinking?: string;
			difficulty?: Difficulty;
			directive?: string;
			backups?: Array<{ slot: string; model: string; thinking: string }>;
			rollover?: { from: string; to: string };
			pool?: PoolRouteReport;
			experiment?: ExperimentRouteReport;
			/** Persona handed to session-persona after the catalog ceiling; overrides Jev's raw pick. */
			persona?: Persona;
		},
		latencyMs: number,
	): string {
		// Persist only routing metadata; task text, credentials, and provider errors stay transient.
		pi.appendEntry("intelligent-auto-agents-decision", {
			...decision,
			agent,
			...route,
			// `route.slot` is the model spec; the coding slot keeps its own key.
			...(decision.slot !== undefined ? { codingSlot: decision.slot } : {}),
			latencyMs,
			...callerDetails(ctx),
			catalogVersion: catalog.version,
			jevModel: catalog.jevModel,
		});
		const latency = `${latencyMs}ms`;
		const usage = formatUsage(decision.usage);
		// A suggestion only: an explicit parent persona still wins in session-persona.
		const persona = route.persona === "brute" ? " · suggests brute persona" : "";
		if (decision.source !== "baseline") {
			const slot = route.slot ?? decision.choice;
			const target = route.model || route.thinking ? ` · ${route.model ?? "bound model"}:${route.thinking ?? "default"}` : "";
			const difficulty = route.difficulty === undefined ? "" : ` · ${route.difficulty}`;
			const codingSlot =
				decision.slot === undefined
					? ""
					: ` · slot ${decision.slot}${decision.slotReason === "classified" ? "" : ` (${decision.slotReason?.replaceAll("-", " ")})`}`;
			const confidence =
				decision.confidence === undefined ? "" : ` · ${Math.round(decision.confidence * 100)}%`;
			const source = decision.source === "catalog" ? " · fixed" : "";
			const backup = route.backups?.length ? ` · backup ${route.backups.map(entry => entry.slot).join(" > ")}` : "";
			const rollover = route.rollover ? ` · ${route.rollover.from} cooling down → ${route.rollover.to}` : "";
			const pool =
				route.pool?.status === "no-usage"
					? " · pool: no-usage"
					: route.pool?.active
						? ` · pool ${route.pool.active}`
						: "";
			const split = route.experiment ? ` · split test ${route.experiment.slot}` : "";
			lastLine = `${routingLabel(ctx)}: ${agent}: ${slot ?? "effort"}${target}${codingSlot}${difficulty}${confidence}${source}${backup}${rollover}${pool}${split}${persona} · ${latency}${usage}`;
			return lastLine;
		}
		const reason = decision.reason.replaceAll("-", " ");
		lastLine = `${routingLabel(ctx)}: fallback · ${reason} · baseline kept${persona} · ${latency}${usage}`;
		setActivity(ctx, lastLine);
		return lastLine;
	}

	pi.on("session_start", (_event, ctx) => {
		restore(ctx);
		claimChildReservation(ctx);
		pinWorkerOAuthAccounts(ctx);
	});
	pi.on("before_agent_start", (_event, ctx) => {
		pinWorkerOAuthAccounts(ctx);
	});
	pi.on("agent_end", (event, ctx) => settleChildReservation(pi, ctx, event));
	pi.on("session_shutdown", (_event, _ctx) => pruneReservations([], Date.now()));
	pi.on("session_switch", (_event, ctx) => restore(ctx));
	pi.on("session_tree", (_event, ctx) => restore(ctx));
	pi.registerCommand("auto-agents", {
		description: "Show routing status or set on/off for this session; never changes the chat model",
		handler: async (args, ctx) => {
			catalog = loadCatalog();
			const action = args.trim();
			if (action === "on" || action === "off") {
				enabled = action === "on";
				pi.appendEntry(STATE_ENTRY, { enabled });
				ctx.ui.setStatus("auto-agents", enabled ? "Auto-agents: on" : "Auto-agents: off");
			} else if (action && action !== "status") {
				ctx.ui.notify("Usage: /auto-agents [on|off|status]", "warning");
				return;
			}
			ctx.ui.notify(
				`Auto-agents ${enabled ? "on" : "off"} · catalog v${catalog.version} · Jev ${catalog.jevModel}; ${lastLine ?? "no routing decision yet"}. Chat model unchanged.`,
				"info",
			);
		},
	});

	pi.on("before_subagent_spawn", async (event, ctx) => {
		// Core's own list; replaced below when routing picks a different one.
		if (event.spawnKey !== undefined) rememberSpawnChain(ctx.agent.id, event.spawnKey, event.patterns);
		catalog = loadCatalog();
		const available = ctx.models.list();
		const resolveModel = (spec: string): ModelRef | undefined => {
			const explicit = /^(?:agy|google-ai-ultra)\/([^:]+)(?::.*)?$/.exec(spec);
			const model = explicit ? { provider: "agy", id: explicit[1] } : ctx.models.resolve(spec);
			if (model?.provider === "google-ai-ultra" || model?.provider === "agy") {
				if (event.invocationKind === "eval" || ctx.agent.kind !== "main") return undefined;
				return /^(?:gemini-helium|gemini-4-(?:neon|carbon))$/.test(model.id) ? { provider: "agy", id: model.id } : undefined;
			}
			return model && available.some(candidate => candidate.provider === model.provider && candidate.id === model.id)
				? model
				: undefined;
		};
		const supportedEfforts = (model: ModelRef) => model.provider === "agy"
			? catalog.models[`agy/${model.id}`]?.supports ?? []
			: getSupportedEfforts(model);
		// An explicit `Directive: use <model>` always wins over automatic routing; only OMP core's own locks can stop it.
		const directive = parseDirective(event.assignment);
		let directiveModel: string | undefined;
		let directiveEffort: Effort | undefined;
		let directiveTaskType: string | undefined;
		if (directive) {
			const alias = Object.hasOwn(catalog.directiveTargets, directive.target) ? catalog.directiveTargets[directive.target] : undefined;
			if (alias) directiveModel = alias;
			else if (isLiteralModel(directive.target)) directiveModel = directive.target;
			else if (Object.hasOwn(catalog.taskTypes, directive.target)) directiveTaskType = directive.target;
			directiveEffort = directive.effort;
			const target = directiveModel ? resolveModel(directiveModel) : undefined;
			if (target?.provider === "agy" && directiveEffort && !supportedEfforts(target).includes(directiveEffort)) {
				return { block: true, reason: `Unsupported Antigravity effort ${directiveEffort} for ${target.id}` };
			}
			if ((!directiveModel && !directiveTaskType) || (directiveModel && !target)) {
				return {
					block: true,
					reason: `[JEV Intercept] Unknown directive target "${directive.target}". Use a known model, catalog alias, or task type.`,
				};
			}
		}
		let readinessUsage: UsageSummary | undefined;
		if (directiveModel === undefined && catalog.planningReadiness.agents.includes(event.agent) && ctx.agent.kind === "main") {
			const { result: readiness, latencyMs } = await withJevActivity(ctx, "checking planning readiness", () =>
				evaluatePlanningReadiness(event.assignment, catalog, evaluator(ctx), event.signal),
			);
			readinessUsage = readiness.usage;
			if (readiness.route === "discuss-with-user") {
				const reason = `[JEV Intercept] Planning request was not cleared for autonomous planning (${readiness.reason}). Clarify tradeoffs with the user in main chat before delegating to an autonomous planner.`;
				const decision: Decision = {
					source: "jev",
					choice: readiness.route,
					confidence: readiness.confidence,
					reason: readiness.reason,
					...(readiness.usage ? { usage: readiness.usage } : {}),
				};
				pi.appendEntry("intelligent-auto-agents-decision", {
					...decision,
					agent: event.agent,
					latencyMs,
					...callerDetails(ctx),
					catalogVersion: catalog.version,
					jevModel: catalog.jevModel,
				});
				lastLine = `${routingLabel(ctx)}: planning paused · clarify with user · ${latencyMs}ms${formatUsage(readiness.usage)}`;
				if (ctx.hasUI) ctx.ui.notify(`${lastLine}. ${reason}`, "warning");
				return { block: true, reason };
			}
		}
		if (!enabled && directiveModel === undefined) {
			reportSkipped(ctx, event.agent, "routing-off", `Jev routing off · ${event.agent} · baseline kept`);
			return;
		}
		if (event.modelLocked || event.effortLocked) {
			const lock = event.modelLocked ? "model locked" : "effort locked";
			reportSkipped(
				ctx,
				event.agent,
				event.modelLocked ? "model-locked" : "effort-locked",
				`Jev skipped · ${event.agent} · ${lock} · baseline kept`,
			);
			return;
		}
		const pinned = catalog.agents.pinned.includes(event.agent);
		const covered = catalog.agents.covered.includes(event.agent);
		if (!pinned && !covered && directiveModel === undefined) {
			reportSkipped(ctx, event.agent, "unknown-agent", `Jev skipped · ${event.agent} · unknown agent · baseline kept`);
			return;
		}
		if (directiveModel === undefined && isAutomaticPinnedAgent(event.agent)) {
			const reason = `[JEV Intercept] ${event.agent} is chat-only; choose a supported worker job instead.`;
			reportSkipped(ctx, event.agent, "chat-only-selector", `Jev declined · ${event.agent} · chat-only selector · spawn blocked`);
			if (ctx.hasUI) ctx.ui.notify(reason, "warning");
			return { block: true, reason };
		}
		const solutionSpace = "solutionSpace" in event ? event.solutionSpace : undefined;
		const state = [
			JSON.stringify({
				agent: event.agent,
				task: event.assignment,
				context: event.context ?? "",
				...(typeof solutionSpace === "string" && solutionSpace.trim().length > 0 ? { solutionSpace } : {}),
			}),
			"",
			"Routing guidance:",
			...catalog.nuances,
		].join("\n");
		const withReadiness = (decision: Decision): Decision => {
			const usage = mergeUsage(readinessUsage, decision.usage);
			return usage ? { ...decision, usage } : decision;
		};

		// Pinned agents keep their bound model. Catalog pinnedEffort skips Jev and the difficulty map.
		if (pinned && directiveModel === undefined) {
			const pattern = event.patterns[0] ?? (event.modelRole ? `@${event.modelRole}` : undefined);
			const model = pattern ? resolveModel(pattern) : undefined;
			const supported = model ? supportedEfforts(model) : [];
			if (!model || !supported.length) {
				reportSkipped(
					ctx,
					event.agent,
					"no-routable-effort",
					`Jev skipped · ${event.agent} · bound model has no routable effort · baseline kept`,
				);
				return;
			}
			const bound = `${model.provider}/${model.id}`;
			const fixedEffort = catalog.agents.pinnedEffort[event.agent];
			if (fixedEffort !== undefined) {
				const effort = fitEffort(fixedEffort, supported);
				if (!effort) {
					reportSkipped(
						ctx,
						event.agent,
						"no-routable-effort",
						`Jev skipped · ${event.agent} · bound model has no routable effort · baseline kept`,
					);
					return;
				}
				return {
					thinkingLevel: thinkingLevel(effort),
					note: reportDecision(
						ctx,
						{ source: "catalog", reason: "fixed" },
						event.agent,
						{ slot: "pinned", model: bound, thinking: effort },
						0,
					),
				};
			}
			const { result: decision, latencyMs } = await withJevActivity(ctx, `rating ${event.agent} difficulty`, () =>
				choose(state, [], true, false, catalog, evaluator(ctx), event.signal),
			);
			const merged = withReadiness(decision);
			const difficulty = merged.difficulty ?? ORDINARY;
			const effort =
				merged.source === "baseline"
					? undefined
					: effortForModel(catalog, bound, difficulty, undefined, supported);
			if (!effort) {
				reportDecision(ctx, merged, event.agent, { slot: "pinned" }, latencyMs);
				return;
			}
			return {
				thinkingLevel: thinkingLevel(effort),
				note: reportDecision(
					ctx,
					merged,
					event.agent,
					{ slot: "pinned", model: bound, thinking: effort, difficulty: merged.difficulty },
					latencyMs,
				),
			};
		}

		// Covered agents: directive model > directive task type / pool > fixed task-type model > bound model.

		// A directive task type wins over the agent's fixed task type; a directive model skips both.
		let taskTypeName = directiveTaskType ?? (directiveModel === undefined ? catalog.agents.taskTypes[event.agent] : undefined);
		const needsTaskChoice = directiveModel === undefined && taskTypeName === undefined;
		const candidates = needsTaskChoice
			? Object.keys(catalog.taskTypes).filter(name => catalog.taskTypes[name].fixedOnly !== true)
			: [];
		if (needsTaskChoice && candidates.length === 1) taskTypeName = candidates[0];

		let decision: Decision = { source: "catalog", reason: "fixed" };
		let latencyMs = 0;
		const offered =
			needsTaskChoice && candidates.length > 1
				? candidates.map(name => ({ id: name, description: catalog.taskTypes[name].description }))
				: [];
		const rateDifficulty = directiveModel
			? directiveEffort === undefined && enabled
			: taskTypeName !== undefined
				? taskTypeEffortVaries(catalog, taskTypeName)
				: candidates.some(name => taskTypeEffortVaries(catalog, name));
		// The coding slot rides in the same Jev call whenever the spawn can land on a task type that asks it.
		const askSlot = directiveModel
			? false
			: taskTypeName !== undefined
				? catalog.taskTypes[taskTypeName]?.slot === ASK_SLOT
				: candidates.some(name => catalog.taskTypes[name].slot === ASK_SLOT);
		// The child's agent id is the spawn key for task and workpool spawns; without one the child cannot claim a suggestion.
		const personaKey =
			ctx.agent.id !== undefined && event.spawnKey !== undefined && catalog.personas.agents.includes(event.agent)
				? { parent: ctx.agent.id, child: event.spawnKey }
				: undefined;
		if (offered.length > 1 || rateDifficulty || personaKey || askSlot) {
			({ result: decision, latencyMs } = await withJevActivity(
				ctx,
				offered.length > 1 ? `classifying ${event.agent} task type` : `rating ${event.agent} difficulty`,
				() =>
					choose(state, offered, rateDifficulty, personaKey !== undefined, catalog, evaluator(ctx), event.signal, {
						askSlot,
					}),
			));
		}
		decision = withReadiness(decision);
		const persona = personaKey ? cappedPersona(decision) : undefined;
		if (personaKey && persona) suggestPersona(personaKey.parent, personaKey.child, persona);
		const personaRoute = persona ? { persona } : {};
		if (needsTaskChoice && candidates.length > 1) {
			if (decision.source === "baseline") {
				const reason = event.agent === "scout" ? scoutClarificationReason(decision) : parentClarificationReason(event.agent, decision);
				const note = reportDecision(ctx, decision, event.agent, personaRoute, latencyMs);
				if (ctx.hasUI) ctx.ui.notify(reason, "warning");
				return { block: true, reason, note };
			}
			taskTypeName = decision.choice;
		}
		if (taskTypeName === undefined && directiveModel === undefined) {
			const reason = event.agent === "scout" ? scoutClarificationReason(decision) : parentClarificationReason(event.agent, decision);
			const note = reportDecision(ctx, decision, event.agent, personaRoute, latencyMs);
			if (ctx.hasUI) ctx.ui.notify(reason, "warning");
			return { block: true, reason, note };
		}
		const automaticClassification = directiveModel === undefined;
		// A slot task type never goes back to the parent: its slot always resolves and difficulty is not used.
		const slotSpec = directiveModel === undefined && taskTypeName !== undefined ? catalog.taskTypes[taskTypeName]?.slot : undefined;
		if (
			(event.agent === "scout" && directiveModel === undefined && decision.source === "baseline") ||
			(automaticClassification &&
				rateDifficulty &&
				slotSpec === undefined &&
				decision.source === "baseline")
		) {
			const reason = event.agent === "scout" ? scoutClarificationReason(decision) : parentClarificationReason(event.agent, decision);
			const note = reportDecision(ctx, decision, event.agent, personaRoute, latencyMs);
			if (ctx.hasUI) ctx.ui.notify(reason, "warning");
			return { block: true, reason, note };
		}
		const difficulty = decision.difficulty ?? ORDINARY;
		const boundPattern = event.patterns[0] ?? (event.modelRole ? `@${event.modelRole}` : undefined);
		const boundModel = boundPattern ? resolveModel(boundPattern) : undefined;
		// A scout stays on its dedicated scout pool or the lowest slot's bounded work unless a directive names a model.
		const scoutBoundedTask = taskTypeName === catalog.agents.taskTypes.scout || slotSpec === catalog.slots.order[0];
		if (
			event.agent === "scout" &&
			directiveModel === undefined &&
			(!scoutBoundedTask ||
				(decision.difficulty !== undefined && DIFFICULTY_NAMES.indexOf(decision.difficulty) > DIFFICULTY_NAMES.indexOf(ORDINARY)))
		) {
			const reason = scoutClarificationReason(decision);
			const note = reportDecision(ctx, decision, event.agent, personaRoute, latencyMs);
			if (ctx.hasUI) ctx.ui.notify(reason, "warning");
			return { block: true, reason, note };
		}
		const attempts: RouteOption[] = [];
		let poolMembers: PoolMember[] = [];
		let poolRoute: PoolRouteReport | undefined;
		let experimentRoute: ExperimentRouteReport | undefined;
		let planNote = "";
		// An explicit directive effort is never capped by the catalog and a directive model is kept even without a routable effort; only the model's own supported efforts apply.
		const optionForModel = (spec: string, range: EffortRange | undefined, pinnedEffort?: Effort, explicit = false): RouteOption | undefined => {
			const model = resolveModel(spec);
			if (!model) return undefined;
			const exact = `${model.provider}/${model.id}`;
			const supported = supportedEfforts(model);
			const effort = pinnedEffort
				? fitEffort(explicit ? pinnedEffort : capEffort(catalog, exact, pinnedEffort), supported)
				: effortForModel(catalog, exact, difficulty, range, supported);
			if (explicit) return { slot: spec, model, exact, ...(effort ? { effort } : {}) };
			return effort ? { slot: spec, model, exact, effort } : undefined;
		};
		const pushUnique = (option: RouteOption | undefined) => {
			if (option && !attempts.some(existing => existing.exact === option.exact)) attempts.push(option);
		};

		if (directiveModel) {
			pushUnique(optionForModel(directiveModel, undefined, directiveEffort, true));
		} else {
			const taskType = catalog.taskTypes[taskTypeName as string];
			// A slot task type uses its slot's pool in the catalog's mode; `ask` takes Jev's slot or the highest.
			const slot = slotSpec === ASK_SLOT ? (decision.slot ?? highestSlot(catalog)) : slotSpec;
			const poolName = slot !== undefined ? slotPoolName(catalog, slot) : taskType.pool;
			if (poolName) {
				const pool = catalog.pools[poolName];
				const experimentNow = Date.now();
				const experimentSlot = activeExperimentSlot(catalog, poolName, difficulty, experimentNow);
				if (experimentSlot && catalog.experiment) {
					const experimentName = catalog.experiment.name;
					const slotKey = `${poolName}/${difficulty}`;
					const candidateMembers: PoolMember[] = experimentSlot.candidates.flatMap(candidate => {
						const model = resolveModel(candidate.model);
						if (!model) return [];
						const counter = counterForModel(model);
						return [
							{
								id: `${model.provider}/${model.id}`,
								model,
								effort: candidate.effort,
								...(counter !== undefined ? { counter } : {}),
								penaltyKind:
									catalog.poolLimits.burstPenaltyWindow[model.provider] ??
									catalog.poolLimits.burstPenaltyWindow["*"],
							} satisfies PoolMember,
						];
					});
					const usage = await fetchPoolUsage(ctx, event.signal);
					const rank = usage
						? rankPool(
								candidateMembers,
								usage,
								poolPenalties(candidateMembers, usage, experimentNow),
								activeDemotions(experimentNow),
								catalog.poolLimits,
								experimentNow,
								{ skipWithoutGates: true },
							)
						: undefined;
					const unavailableIds = new Set([...(rank?.skipped ?? []), ...(rank?.demoted ?? [])]);
					const rotation = advanceExperimentCounter(experimentName, slotKey);
					const unavailable = candidateMembers
						.filter(member => unavailableIds.has(member.id))
						.map(member => member.id);
					const rotated = rotateCandidates(candidateMembers, rotation).filter(
						member => !unavailableIds.has(member.id),
					);
					experimentRoute = {
						name: experimentName,
						slot: slotKey,
						rotation,
						unavailable,
						fellBack: rotated.length === 0,
					};
					if (rotated.length > 0) {
						poolMembers = candidateMembers;
						poolRoute = rank
							? { order: [], skipped: rank.skipped, demoted: rank.demoted, verdicts: rank.verdicts }
							: { status: "no-usage" };
						for (const member of rotated) {
							const modelId = `${member.model.provider}/${member.model.id}`;
							const supported = supportedEfforts(member.model);
							const effort = member.effort ? fitEffort(member.effort, supported) : undefined;
							if (effort) pushUnique({ slot: member.id, model: member.model, exact: modelId, effort });
						}
						if (!attempts.length) {
							experimentRoute = { ...experimentRoute, fellBack: true };
							poolMembers = [];
							poolRoute = undefined;
						}
					}
				}
				if (!attempts.length) {
				poolMembers = pool.members.flatMap(spec => {
					const model = resolveModel(spec.model);
					if (!model) return [];
					const effortBase = spec.effortFrom === undefined ? undefined :
						optionForModel(spec.effortFrom, taskType.effort)?.effort;
					if (spec.effortFrom !== undefined && effortBase === undefined) return [];
					const counter = counterForModel(model);
					return [
						{
							id: spec.id ?? `${model.provider}/${model.id}`,
							model,
							...(spec.effort !== undefined ? { effort: spec.effort } : {}),
							...(effortBase !== undefined ? { effortBase } : {}),
							...(spec.effortStep !== undefined ? { effortStep: spec.effortStep } : {}),
							...(spec.difficulties !== undefined ? { difficulties: spec.difficulties } : {}),
							...(spec.maxShortUsed !== undefined ? { maxShortUsed: spec.maxShortUsed } : {}),
							...(spec.minWeeklyHeadroom !== undefined ? { minWeeklyHeadroom: spec.minWeeklyHeadroom } : {}),
							...(spec.minMonthlyHeadroom !== undefined ? { minMonthlyHeadroom: spec.minMonthlyHeadroom } : {}),
							...(counter !== undefined ? { counter } : {}),
							penaltyKind:
								catalog.poolLimits.burstPenaltyWindow[model.provider] ??
								catalog.poolLimits.burstPenaltyWindow["*"],
						} satisfies PoolMember,
					];
				});
				const scoped = poolMembers.filter(
					member => member.difficulties === undefined || member.difficulties.includes(difficulty),
				);
				let ordered = scoped;
				if (pool.excludePlanAuthors) {
					const provenance = readPlanProvenance(ctx, event.assignment);
					const preference = preferPlanReviewMembers(scoped, provenance);
					ordered = preference.members;
					if (preference.unknown) planNote = " · plan author unknown";
					else if (preference.excluded.length)
						planNote = ` · plan authors excluded ${preference.excluded.join(", ")}`;
				}
				const usage = await fetchPoolUsage(ctx, event.signal);
				const byId = new Map(ordered.map(member => [member.id, member]));
				const nowMs = Date.now();
				const rank = usage
					? rankPool(ordered, usage, poolPenalties(scoped, usage, nowMs), activeDemotions(nowMs), catalog.poolLimits, nowMs, {
							// Plan review puts models that have not reviewed the plan first; a reset sprint must not undo that.
							keepOrder: pool.keepOrder === true || pool.excludePlanAuthors === true,
						})
					: undefined;
				poolRoute = rank
					? { order: [], skipped: rank.skipped, demoted: rank.demoted, verdicts: rank.verdicts }
					: { status: "no-usage" };
				const orderIds = rank ? rank.order : ordered.map(member => member.id);
				for (const id of orderIds) {
					const member = byId.get(id);
					if (!member) continue;
					const modelId = `${member.model.provider}/${member.model.id}`;
					const supported = supportedEfforts(member.model);
					let effort: Effort | undefined;
					if (member.effort !== undefined) {
						effort = fitEffort(capEffort(catalog, modelId, member.effort), supported);
					} else if (member.effortBase !== undefined || member.effortStep !== undefined) {
						const base = member.effortBase ??
							effortForModel(catalog, modelId, difficulty, taskType.effort, supported);
						if (base !== undefined) {
							const wanted = stepEffort(base, member.effortStep ?? 0, taskType.effort);
							effort = fitEffort(capEffort(catalog, modelId, wanted), supported);
						}
					} else {
						effort = effortForModel(catalog, modelId, difficulty, taskType.effort, supported);
					}
					if (effort) pushUnique({ slot: id, model: member.model, exact: modelId, effort });
				}
				if (!attempts.length) pushUnique(optionForModel(pool.fallback.model, taskType.effort, pool.fallback.effort));
				}
			} else if (taskType.model) {
				pushUnique(optionForModel(taskType.model, taskType.effort));
				for (const backup of taskType.backups ?? []) pushUnique(optionForModel(backup, taskType.effort));
			} else if (boundModel) {
				pushUnique(optionForModel(`${boundModel.provider}/${boundModel.id}`, taskType.effort));
			}
		}
		if (!attempts.length) {
			reportDecision(
				ctx,
				decision,
				event.agent,
				{ ...personaRoute, ...(experimentRoute ? { experiment: experimentRoute } : {}) },
				latencyMs,
			);
			return;
		}
		const firstUnblocked = selectorSuppressed(ctx, attempts[0].model, attempts[0].effort)
			? Math.max(0, attempts.findIndex(option => !selectorSuppressed(ctx, option.model, option.effort)))
			: 0;
		const rolledOver = firstUnblocked > 0;
		const active = attempts[firstUnblocked];
		const rest = rolledOver ? attempts.slice(firstUnblocked + 1) : attempts.slice(1);
		const model = [active.exact, ...rest.map(option => `${option.exact}:${option.effort}`)];
		if (experimentRoute && !experimentRoute.fellBack) {
			experimentRoute = {
				...experimentRoute,
				candidate: active.exact,
				...(active.effort ? { effort: active.effort } : {}),
			};
		}
		if (poolRoute) {
			poolRoute.active = active.exact;
			poolRoute.order = attempts.map(option => option.exact);
		}
		const activePoolMember = poolMembers.find(member => `${member.model.provider}/${member.model.id}` === active.exact);
		let onWorkerEnd: ((reason: "completed" | "aborted" | "error") => void) | undefined;
		if (activePoolMember) {
			const counter = activePoolMember.counter ?? counterForModel(activePoolMember.model);
			if (counter !== undefined) {
				const reservation = reservationToken(event.agent, active.exact, counter, Date.now());
				if (active.model.provider === "agy") onWorkerEnd = reason => settleReservation(pi, reservation, reason);
			}
		}
		if (event.spawnKey !== undefined) rememberSpawnChain(ctx.agent.id, event.spawnKey, model);
		return {
			model,
			...(onWorkerEnd ? { onWorkerEnd } : {}),
			thinkingLevel: active.effort ? thinkingLevel(active.effort) : ThinkingLevel.Off,
			note:
				reportDecision(
					ctx,
					decision,
					event.agent,
					{
						slot: taskTypeName ?? "bound",
						model: active.exact,
						thinking: active.effort ?? "off",
						difficulty: decision.difficulty,
						...(directive ? { directive: directive.span } : {}),
						...(poolRoute ? { pool: poolRoute } : {}),
						...(experimentRoute ? { experiment: experimentRoute } : {}),
						...(rolledOver ? { rollover: { from: attempts[0].exact, to: active.slot } } : {}),
						...personaRoute,
					},
					latencyMs,
				) + planNote,
		};
	});
}
