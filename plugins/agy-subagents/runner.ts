import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	NdjsonParser,
	mapResultStatus,
	parseDeniedActions,
	parseToolRefusal,
	questionLine,
	tokenDelta,
	usageTotals,
	type AgyStreamEvent,
	type TokenDelta,
	type TurnStatus,
} from "./ndjson";
import {
	buildAgyArgs,
	buildAgyEnv,
	buildAgySettings,
	captureGitSnapshot,
	currentOwner,
	diffGitSnapshot,
	effortAllowed,
	flagsAllowed,
	loadSandboxProfile,
	loadSecrets,
	mkdirp,
	modelSlug,
	ownerGone,
	readOwner,
	resolveAgyPath,
	scrubText,
	sleep,
	tryFlock,
	type CommandRunner,
	type Effort,
	type Family,
	type GitSnapshot,
	type JobMode,
	type OwnerInfo,
	type SandboxProfile,
} from "./safety";
import { familyExhausted, recordTurnLedger, refreshUsage, type TurnLedgerRecord } from "./usage";

export type JobState = "starting" | "running" | "idle" | "done" | "failed" | "cancelled" | "takeover";

export type TurnResult = {
	jobId: string;
	status: TurnStatus;
	rawStatus?: string;
	response: string;
	structuredOutput?: unknown;
	error?: string;
	question?: string;
	tokens?: TokenDelta;
	durationSeconds?: number;
	conversationId?: string;
};

export type JobRecord = {
	id: string;
	family: Family;
	effort: Effort;
	model: string;
	cwd: string;
	assignment?: string;
	mode: JobMode;
	conversationId?: string;
	state: JobState;
	turns: number;
	parentSessionId: string;
	owner: OwnerInfo;
	createdAt: number;
	processNumber: number;
	currentTool?: string;
	recentTools: string[];
	recentText: string;
	toolCount: number;
	tokens?: TokenDelta;
	startedAt: number;
	jsonSchema?: unknown;
	secrets: boolean;
	lastError?: string;
	silent?: boolean;
};

export type HostOptions = {
	stateDir: string;
	agyPath: string;
	home: string;
	now?: () => number;
	idleTimeoutMs?: number;
	turnTimeoutMs?: number;
	extraEnv?: Record<string, string>;
	commandRunner?: CommandRunner;
	usageRunner?: CommandRunner;
	readOwner?: typeof readOwner;
	gitRunner?: (cwd: string, args: string[]) => string;
	deliver?: (sessionId: string, result: TurnResult) => void;
	onSpawn?: (info: { jobId: string; argv: string[]; env: Record<string, string> }) => void;
	secretsCommand?: string;
	brief?: string;
	overlay?: string;
};


export type StartParams = {
	family: Family;
	effort: Effort;
	assignment: string;
	cwd: string;
	mode: JobMode;
	jsonSchema?: unknown;
	secrets?: boolean;
	parentSessionId: string;
	silent?: boolean;
	onToolActivity?: (activity: { id: number; tool: string; status: "running" | "done" | "error" }) => void;
};

function objectJsonSchema(value: unknown): object | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "object" || Array.isArray(value)) return undefined;
	if ("type" in value && value.type !== undefined && value.type !== "object") return undefined;
	return value;
}

type Waiter = {
	resolve: (result: TurnResult) => void;
	accept: (jobId: string) => boolean;
};

type JobRuntime = {
	record: JobRecord;
	onToolActivity?: StartParams["onToolActivity"];
	queue: string[];
	proc?: ReturnType<typeof Bun.spawn>;
	holdConvLock?: boolean;
	turnBusy: boolean;
	idleTimer?: ReturnType<typeof setTimeout>;
	turnTimer?: ReturnType<typeof setTimeout>;
	lockRelease?: () => void;
	spawning: boolean;
	stderr: string;
	parser: NdjsonParser;
	prevUsage?: TokenDelta;
	gitBefore?: GitSnapshot;
	pendingTurn?: number;
	lastArgv?: string[];
	lastEnv?: Record<string, string>;
	lastResult?: TurnResult;
	cumulative?: TokenDelta;
	refusals: string[];
};

export function buildAgyWorkerGuardrail(env: Record<string, string | undefined> = process.env): string {
	const lines = [
		"Execution guardrails:",
		"- Execute this already-scoped assignment directly; do NOT recursively spawn nested invoke_subagent or swarm workers.",
	];
	if (!env.FSR_VM && !env.FSR_BOAT_VM) {
		lines.push(
			"- On this host, wrap heavy one-shot commands (go build, go test, ./scripts/build-all.sh, ./scripts/test-all.sh, ./scripts/lint-all.sh) with ~/.omp/agent/_harness/heavy.sh because AGY run_command does not pass through OMP heavy-wrap.ts.",
		);
	}
	return lines.join("\n");
}

const DEFAULT_IDLE_MS = 5 * 60 * 1000;
const KILL_WAIT_MS = 10_000;


export class AgyHost {
	readonly opts: HostOptions;
	readonly jobs = new Map<string, JobRuntime>();
	#waiters: Waiter[] = [];
	#idleWaiters: Array<{ jobId: string; resolve: () => void }> = [];
	#seq = 0;

	constructor(opts: HostOptions) {
		this.opts = opts;
		mkdirp(opts.stateDir);
		mkdirp(join(opts.stateDir, "jobs"));
		mkdirp(join(opts.stateDir, "locks"));
		this.#loadFromDisk();
	}

	now(): number {
		return this.opts.now?.() ?? Date.now();
	}

	reap(): string[] {
		const failed: string[] = [];
		const read = this.opts.readOwner ?? readOwner;
		for (const job of this.jobs.values()) {
			if (job.record.state === "done" || job.record.state === "failed" || job.record.state === "cancelled") continue;
			if (!ownerGone(job.record.owner, read)) continue;
			job.record.state = "failed";
			job.record.lastError = "owner process gone";
			this.#persist(job);
			failed.push(job.record.id);
		}
		return failed;
	}

	list(sessionId?: string): JobRecord[] {
		const rows = [...this.jobs.values()].map(job => job.record);
		if (!sessionId) return rows;
		return rows.filter(row => row.parentSessionId === sessionId);
	}

	get(id: string): JobRuntime | undefined {
		return this.jobs.get(id);
	}

	statusText(id?: string, sessionId?: string): string {
		const rows = id ? [this.jobs.get(id)?.record].filter(Boolean) : this.list(sessionId);
		if (rows.length === 0) return "No agy jobs.";
		return rows
			.map(row => {
				const job = row!;
				const elapsed = formatElapsed(this.now() - job.startedAt);
				const tokens = job.tokens ? `${job.tokens.total} tok` : "0 tok";
				const tool = job.currentTool ?? "—";
				return `${job.id}  ${job.family}/${job.effort}  ${job.state}  ${tool}  ${tokens}  ${elapsed}`;
			})
			.join("\n");
	}

	async start(params: StartParams): Promise<{ id: string } | { error: string }> {
		if (!effortAllowed(params.family, params.effort)) {
			return { error: `effort ${params.effort} is not valid for ${params.family}` };
		}
		if (!params.assignment.trim()) return { error: "assignment is required" };
		if (params.secrets === true && !(this.opts.secretsCommand ?? process.env.AGY_SECRETS_COMMAND ?? "").trim()) {
			return {
				error:
					"secrets: true requires AGY_SECRETS_COMMAND to be set to a command that prints a JSON object of name-to-value pairs",
			};
		}
		if (this.opts.usageRunner) {
			try {
				const reports = await refreshUsage({
					stateDir: this.opts.stateDir,
					runner: this.opts.usageRunner,
					agyPath: this.opts.agyPath,
					now: () => this.now(),
				});
				if (familyExhausted(reports, params.family)) {
					return { error: `agy quota for ${params.family} is exhausted` };
				}
			} catch {
				/* a failed reading must not invent a fraction; start proceeds */
			}
		}
		const id = this.#newId();
		const assignment = this.#wrapAssignment(params.assignment, params.cwd);
		const record: JobRecord = {
			id,
			family: params.family,
			effort: params.effort,
			model: modelSlug(params.family, params.effort),
			cwd: params.cwd,
			assignment: params.assignment,
			mode: params.mode,
			state: "starting",
			turns: 0,
			parentSessionId: params.parentSessionId,
			owner: currentOwner(process.pid, this.opts.readOwner ?? readOwner),
			createdAt: this.now(),
			processNumber: 0,
			recentTools: [],
			recentText: "",
			toolCount: 0,
			startedAt: this.now(),
			jsonSchema: objectJsonSchema(params.jsonSchema),
			secrets: params.secrets === true,
			silent: params.silent === true,
		};
		const runtime: JobRuntime = {
			record,
			onToolActivity: params.onToolActivity,
			queue: [assignment],
			turnBusy: false,
			spawning: false,
			stderr: "",
			parser: new NdjsonParser(),
			refusals: [],
		};
		this.jobs.set(id, runtime);
		this.#persist(runtime);
		void this.#pump(runtime);
		return { id };
	}

	async send(id: string, message: string): Promise<{ ok: true; queued?: boolean } | { error: string }> {
		const job = this.jobs.get(id);
		if (!job) return { error: `unknown job ${id}` };
		if (job.record.state === "cancelled") return { error: `job ${id} is cancelled` };
		job.queue.push(message);
		if (job.record.state === "takeover") {
			this.#persist(job);
			return { ok: true, queued: true };
		}
		if (job.idleTimer) {
			clearTimeout(job.idleTimer);
			job.idleTimer = undefined;
		}
		void this.#pump(job);
		return { ok: true, queued: job.turnBusy || job.record.state === "takeover" };
	}

	wait(ids: string[] | undefined, sessionId: string, signal?: AbortSignal, timeoutSeconds?: number, taskOwned = false): Promise<TurnResult> {
		const { promise, resolve } = Promise.withResolvers<TurnResult>();
		const wanted = ids && ids.length > 0 ? new Set(ids) : undefined;
		const accept = (jobId: string) => {
			const job = this.jobs.get(jobId);
			if (job?.record.parentSessionId !== sessionId || !!job.record.silent !== taskOwned) return false;
			return !wanted || wanted.has(jobId);
		};
		const running = [...this.jobs.values()].filter(
			job => accept(job.record.id) && (job.record.state === "running" || job.record.state === "starting"),
		);
		if (running.length === 0) {
			const ready = [...this.jobs.values()].find(job => accept(job.record.id) && job.lastResult);
			if (ready?.lastResult) {
				const result = ready.lastResult;
				ready.lastResult = undefined;
				ready.record.silent = false;
				resolve(result);
				return promise;
			}
			resolve({
				jobId: ids?.[0] ?? "",
				status: "failed",
				response: "",
				error: "no running agy jobs to wait for",
			});
			return promise;
		}
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (result: TurnResult) => {
			if (settled) return;
			settled = true;
			this.#waiters = this.#waiters.filter(row => row !== waiter);
			clearTimeout(timer);
			resolve(result);
		};
		const waiter: Waiter = { resolve: finish, accept };
		this.#waiters.push(waiter);
		const onAbort = () => {
			finish({
				jobId: ids?.[0] ?? running[0]!.record.id,
				status: "cancelled",
				response: "",
				error: "wait interrupted; the turn result is kept for aside delivery or a later wait",
			});
		};
		if (signal?.aborted) {
			onAbort();
			return promise;
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		if (timeoutSeconds && timeoutSeconds > 0) {
			timer = setTimeout(() => {
				const timed = this.jobs.get(ids?.[0] ?? running[0]!.record.id);
				finish({
					jobId: timed?.record.id ?? ids?.[0] ?? running[0]!.record.id,
					status: "waiting",
					response: "",
					error: timed?.record.state ?? `agy_wait timed out after ${timeoutSeconds}s`,
				});
			}, timeoutSeconds * 1000);
		}
		return promise;
	}

	async cancel(id: string): Promise<{ ok: true } | { error: string }> {
		const job = this.jobs.get(id);
		if (!job) return { error: `unknown job ${id}` };
		job.record.state = "cancelled";
		job.onToolActivity = undefined;
		this.#persist(job);
		await this.#stopProcess(job, "cancel");
		return { ok: true };
	}

	async beginTakeover(id: string): Promise<{ command: string; conversationId?: string } | { error: string }> {
		const job = this.jobs.get(id);
		if (!job) return { error: `unknown job ${id}` };
		if (job.turnBusy) {
			await this.#waitUntilIdle(job);
		}
		job.holdConvLock = true;
		await this.#stopProcess(job, "takeover");
		if (!job.lockRelease) {
			const lock = tryFlock(this.#convLockPath(job));
			if (!lock) {
				job.holdConvLock = false;
				return { error: "conversation lock is held" };
			}
			job.lockRelease = () => lock.release();
		}
		job.record.state = "takeover";
		this.#persist(job);
		const cid = job.record.conversationId;
		const agy = resolveAgyPath(this.opts.agyPath);
		const command = cid ? `${agy} --conversation ${cid}` : agy;
		return { command, conversationId: cid };
	}

	endTakeover(id: string): void {
		const job = this.jobs.get(id);
		if (!job || job.record.state !== "takeover") return;
		job.holdConvLock = false;
		job.lockRelease?.();
		job.lockRelease = undefined;
		job.record.state = "idle";
		this.#persist(job);
		void this.#pump(job);
	}

	watchCommand(id: string): { command: string } | { error: string } {
		const job = this.jobs.get(id);
		if (!job) return { error: `unknown job ${id}` };
		const log = join(this.opts.stateDir, "jobs", `${id}.ndjson`);
		return { command: `tail -n +1 -f ${log}` };
	}

	lastSpawn(id: string): { argv: string[]; env: Record<string, string> } | undefined {
		const job = this.jobs.get(id);
		if (!job?.lastArgv || !job.lastEnv) return undefined;
		return { argv: job.lastArgv, env: job.lastEnv };
	}

	#newId(): string {
		this.#seq += 1;
		return `agy-${this.now().toString(36)}-${process.pid.toString(36)}-${this.#seq.toString(36)}`;
	}

	#wrapAssignment(assignment: string, cwd: string): string {
		const env = { ...process.env, ...this.opts.extraEnv };
		const parts = [
			this.opts.brief?.trim(),
			this.opts.overlay?.trim(),
			buildAgyWorkerGuardrail(env),
			`Working directory: ${cwd}`,
			assignment,
		];
		return parts.filter(Boolean).join("\n\n");
	}

	#loadFromDisk(): void {
		const dir = join(this.opts.stateDir, "jobs");
		if (!existsSync(dir)) return;
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			try {
				const record = JSON.parse(readFileSync(join(dir, name), "utf8")) as JobRecord;
				if (!record?.id) continue;
				this.jobs.set(record.id, {
					record,
					queue: [],
					turnBusy: false,
					spawning: false,
					stderr: "",
					parser: new NdjsonParser(),
					refusals: [],
				});
			} catch {
				/* skip corrupt */
			}
		}
	}

	#persist(job: JobRuntime): void {
		const dir = join(this.opts.stateDir, "jobs");
		mkdirp(dir);
		writeFileSync(join(dir, `${job.record.id}.json`), `${JSON.stringify(job.record, null, 2)}\n`);
	}

	#log(job: JobRuntime, line: string): void {
		appendFileSync(join(this.opts.stateDir, "jobs", `${job.record.id}.ndjson`), line.endsWith("\n") ? line : `${line}\n`);
	}

	#convLockPath(job: JobRuntime): string {
		return join(this.opts.stateDir, "locks", `conv-${job.record.id}`);
	}

	async #pump(job: JobRuntime): Promise<void> {
		if (job.record.state === "takeover" || job.record.state === "cancelled") return;
		if (job.spawning) return;
		if (job.turnBusy) return;
		if (job.queue.length === 0) {
			this.#armIdle(job);
			return;
		}
		if (!job.proc) {
			job.record.state = "starting";
			this.#persist(job);
			job.spawning = true;
			try {
				await this.#spawn(job);
			} catch (error) {
				job.record.state = "failed";
				job.record.lastError = error instanceof Error ? error.message : String(error);
				this.#persist(job);
				this.#releaseConvLock(job);
				job.spawning = false;
				return;
			}
			job.spawning = false;
		}
		this.#writeNext(job);
	}

	#armIdle(job: JobRuntime): void {
		if (!job.proc) {
			if (job.record.state === "running" || job.record.state === "starting") {
				job.record.state = "idle";
				this.#persist(job);
			}
			return;
		}
		if (job.idleTimer) return;
		job.record.state = "idle";
		this.#persist(job);
		job.idleTimer = setTimeout(() => {
			job.idleTimer = undefined;
			void this.#stopProcess(job, "idle");
		}, this.opts.idleTimeoutMs ?? DEFAULT_IDLE_MS);
	}

	async #spawn(job: JobRuntime): Promise<void> {
		const profile: SandboxProfile = loadSandboxProfile(job.record.cwd, this.opts.home);
		const jobDir = join(this.opts.stateDir, "jobs", job.record.id);
		const cacheDir = join(jobDir, "cache");
		const tmpDir = join(cacheDir, "tmp");
		mkdirp(cacheDir);
		mkdirp(tmpDir);
		let jsonSchemaPath: string | undefined;
		const schema = objectJsonSchema(job.record.jsonSchema);
		if (schema) {
			jsonSchemaPath = join(jobDir, "schema.json");
			writeFileSync(jsonSchemaPath, `${JSON.stringify(schema)}\n`);
		}
		const settings = buildAgySettings({
			home: this.opts.home,
			cwd: job.record.cwd,
			mode: job.record.mode,
			cacheDir,
			profile,
		});
		const settingsPath = join(jobDir, "settings.json");
		writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
		let secrets: Record<string, string> = {};
		if (job.record.secrets && this.opts.commandRunner) {
			secrets = await loadSecrets({
				cwd: job.record.cwd,
				enabled: true,
				runner: this.opts.commandRunner,
				command: this.opts.secretsCommand ?? process.env.AGY_SECRETS_COMMAND,
			});
			if (job.record.state === "cancelled") return;
		}
		const env = buildAgyEnv({
			home: this.opts.home,
			cacheHome: cacheDir,
			tmpDir,
			secrets,
			extra: this.opts.extraEnv,
		});
		job.record.processNumber += 1;
		const agyPath = resolveAgyPath(this.opts.agyPath);
		const agyArgs = buildAgyArgs({
			family: job.record.family,
			effort: job.record.effort,
			jsonSchemaPath,
			conversationId: job.record.conversationId,
			settingsPath,
			mode: job.record.mode,
		});
		if (!flagsAllowed(agyArgs)) throw new Error("agy flags failed the allowlist");
		const argv = [agyPath, ...agyArgs];
		job.lastArgv = argv;
		job.lastEnv = env;
		this.opts.onSpawn?.({ jobId: job.record.id, argv, env });
		if (!job.lockRelease) {
			const lock = tryFlock(this.#convLockPath(job));
			if (!lock) throw new Error("conversation lock is held");
			job.lockRelease = () => lock.release();
		}
		job.parser = new NdjsonParser();
		job.stderr = "";
		job.prevUsage = undefined;
		job.refusals = [];
		let proc: ReturnType<typeof Bun.spawn>;
		try {
			proc = Bun.spawn(argv, {
				cwd: job.record.cwd,
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				env,
				detached: true,
			});
		} catch (error) {
			throw error;
		}
		job.proc = proc;
		job.record.state = "running";
		this.#persist(job);
		void this.#readStdout(job, proc);
		void this.#readStderr(job, proc);
		void proc.exited.then(code => {
			if (job.proc !== proc) return;
			job.proc = undefined;
			this.#releaseConvLock(job);
			if (job.turnBusy) {
				const result = this.#finishTurn(job, {
					gotResult: false,
					exitCode: code,
				});
				this.#deliver(job, result);
			} else if (job.record.state === "running" || job.record.state === "starting" || job.record.state === "idle") {
				if (job.queue.length === 0) {
					job.record.state = "idle";
					this.#persist(job);
				} else {
					void this.#pump(job);
				}
			}
		});
	}


	async #readStdout(job: JobRuntime, proc: ReturnType<typeof Bun.spawn>): Promise<void> {
		const stdout = proc.stdout;
		if (!stdout || typeof stdout === "number") return;
		const reader = stdout.getReader();
		const decoder = new TextDecoder();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			const text = decoder.decode(value, { stream: true });
			this.#log(job, text);
			const batch = job.parser.push(text);
			if (batch.events.some(event => event.event === "result")) await sleep(20);
			this.#handleEvents(job, batch.events);
		}
		const rest = job.parser.flush();
		this.#handleEvents(job, rest.events);
	}

	async #readStderr(job: JobRuntime, proc: ReturnType<typeof Bun.spawn>): Promise<void> {
		const stderr = proc.stderr;
		if (!stderr || typeof stderr === "number") return;
		const reader = stderr.getReader();
		const decoder = new TextDecoder();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			const text = decoder.decode(value, { stream: true });
			job.stderr += text;
			appendFileSync(join(this.opts.stateDir, "jobs", `${job.record.id}.stderr`), text);
		}
	}

	#handleEvents(job: JobRuntime, events: AgyStreamEvent[]): void {
		for (const event of events) {
			if (event.conversation_id) job.record.conversationId = event.conversation_id;
			if (event.event === "init" && event.conversation_id) job.record.conversationId = event.conversation_id;
			if (event.event === "step_update" && event.step_update) {
				const step = event.step_update;
				if (step.conversation_id) job.record.conversationId = step.conversation_id;
				if (step.step_type === "tool") {
					const name = step.tool_name ?? step.tool_info?.name;
					if (name) {
						job.record.currentTool = name;
						job.record.recentTools = [...job.record.recentTools, name].slice(-8);
						job.record.toolCount += 1;
						// Only send the tool's label, never CLI arguments, output or reasoning.
						if (job.onToolActivity && typeof name === "string" && /^[\w.:-]+$/.test(name)) {
							const state = step.state ?? step.status;
							job.onToolActivity({
								id: step.step_index ?? job.record.toolCount,
								tool: name,
								status: state === "ERROR" ? "error" : state === "DONE" ? "done" : "running",
							});
						}
					}
				}
				if (step.text_delta) {
					job.record.recentText = `${job.record.recentText}${step.text_delta}`.slice(-400);
				}
				const refusal = parseToolRefusal(event);
				if (refusal && !job.refusals.includes(refusal)) job.refusals.push(refusal);
				this.#persist(job);
			}
			if (event.event === "result" && event.result) {
				const result = event.result;
				if (result.conversation_id) job.record.conversationId = result.conversation_id;
				for (const refusal of parseDeniedActions(result.denied_actions)) {
					if (!job.refusals.includes(refusal)) job.refusals.push(refusal);
				}
				const turn = this.#finishTurn(job, {
					gotResult: true,
					status: result.status,
					response: typeof result.response === "string" ? result.response : "",
					error: result.error,
					usage: result.usage,
					durationSeconds: result.duration_seconds,
					structuredOutput: result.structured_output,
				});
				this.#deliver(job, turn);
			}
		}
	}


	#writeNext(job: JobRuntime): void {
		if (!job.proc || job.turnBusy || job.record.state === "cancelled") return;
		const message = job.queue.shift();
		if (message === undefined) {
			this.#armIdle(job);
			return;
		}
		job.turnBusy = true;
		job.record.state = "running";
		job.pendingTurn = job.record.turns + 1;
		job.gitBefore = this.#snapshotGit(job);
		job.stderr = "";
		job.refusals = [];
		const payload = JSON.stringify({ event: "user", message: { content: message } });
		try {
			job.proc.stdin.write(`${payload}\n`);
		} catch (error) {
			job.turnBusy = false;
			job.queue.unshift(message);
			job.record.lastError = error instanceof Error ? error.message : String(error);
			this.#persist(job);
			return;
		}
		this.#persist(job);
		const timeoutMs = this.opts.turnTimeoutMs;
		if (timeoutMs !== undefined && timeoutMs > 0) {
			job.turnTimer = setTimeout(() => {
				void this.#stopProcess(job, "timeout");
			}, timeoutMs);
		}
	}

	#snapshotGit(job: JobRuntime): GitSnapshot | undefined {
		try {
			return captureGitSnapshot(job.record.cwd, args => this.#git(job.record.cwd, args));
		} catch {
			return undefined;
		}
	}

	#git(cwd: string, args: string[]): string {
		if (this.opts.gitRunner) return this.opts.gitRunner(cwd, args);
		const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
		return new TextDecoder().decode(proc.stdout);
	}

	#finishTurn(
		job: JobRuntime,
		opts: {
			gotResult: boolean;
			exitCode?: number;
			status?: string;
			response?: string;
			error?: unknown;
			usage?: { input_tokens?: number; output_tokens?: number; thinking_tokens?: number; cache_read_tokens?: number; total_tokens?: number };
			durationSeconds?: number;
			structuredOutput?: unknown;
		},
	): TurnResult {
		if (job.turnTimer) {
			clearTimeout(job.turnTimer);
			job.turnTimer = undefined;
		}
		job.turnBusy = false;
		let status: TurnStatus = "failed";
		if (opts.gotResult) status = mapResultStatus(opts.status);
		else if (opts.exitCode && opts.exitCode !== 0) status = "failed";
		else status = "failed";
		let response = scrubText(opts.response ?? "");
		if (job.refusals.length > 0) {
			const block = job.refusals.join("\n");
			response = response ? `${response}\n${block}` : block;
			job.refusals = [];
		}
		const question = questionLine(response);
		if (question) status = "needs_input";
		if (job.gitBefore) {
			const after = this.#snapshotGit(job);
			if (after) {
				const check = diffGitSnapshot(job.gitBefore, after, job.record.mode);
				if (check?.fail) {
					status = "failed";
					opts.error = check.fail;
				} else if (check?.note) {
					response = response ? `${response}\n${check.note}` : check.note;
				}
			}
		}
		const tokens = tokenDelta(job.prevUsage, opts.usage);
		if (opts.usage) job.prevUsage = usageTotals(opts.usage);
		job.record.turns += 1;
		job.record.tokens = tokens;
		job.record.currentTool = undefined;
		const result: TurnResult = {
			jobId: job.record.id,
			status,
			rawStatus: opts.status,
			response,
			structuredOutput: opts.structuredOutput,
			error: opts.error !== undefined ? scrubText(String(opts.error)) : status === "failed" && !opts.gotResult ? "stream ended without result" : undefined,
			question,
			tokens,
			durationSeconds: opts.durationSeconds,
			conversationId: job.record.conversationId,
		};
		if (status === "done" || status === "needs_input") {
			job.record.state = "idle";
		} else if (status === "cancelled") {
			job.record.state = "cancelled";
		} else {
			job.record.state = "failed";
			job.record.lastError = result.error;
		}
		this.#persist(job);
		const ledger: TurnLedgerRecord = {
			jobId: job.record.id,
			processNumber: job.record.processNumber,
			turnNumber: job.pendingTurn ?? job.record.turns,
			...tokens,
		};
		void recordTurnLedger(this.opts.stateDir, ledger);
		return result;
	}

	#deliver(job: JobRuntime, result: TurnResult): void {
		job.onToolActivity = undefined;
		job.lastResult = result;
		const waiter = this.#waiters.find(row => row.accept(result.jobId));
		if (waiter) {
			this.#waiters = this.#waiters.filter(row => row !== waiter);
			job.lastResult = undefined;
			job.record.silent = false;
			waiter.resolve(result);
		} else if (!job.record.silent) {
			this.opts.deliver?.(job.record.parentSessionId, result);
		}
		const idle = this.#idleWaiters.filter(row => row.jobId === result.jobId);
		this.#idleWaiters = this.#idleWaiters.filter(row => row.jobId !== result.jobId);
		for (const row of idle) row.resolve();
		if (job.record.state === "cancelled" || job.record.state === "failed") return;
		void this.#pump(job);
	}

	async #stopProcess(job: JobRuntime, reason: string): Promise<void> {
		if (job.idleTimer) {
			clearTimeout(job.idleTimer);
			job.idleTimer = undefined;
		}
		if (job.turnTimer) {
			clearTimeout(job.turnTimer);
			job.turnTimer = undefined;
		}
		const proc = job.proc;
		if (!proc) {
			if (reason !== "takeover") this.#releaseConvLock(job);
			return;
		}
		try {
			proc.stdin.end();
		} catch {
			/* ignore */
		}
		killProcessGroup(proc.pid, "SIGTERM");
		const finished = await Promise.race([
			proc.exited.then(() => true),
			sleep(KILL_WAIT_MS).then(() => false),
		]);
		if (!finished) killProcessGroup(proc.pid, "SIGKILL");
		try {
			await proc.exited;
		} catch {
			/* ignore */
		}
		job.proc = undefined;
		if (reason !== "takeover") this.#releaseConvLock(job);
		if (reason === "idle") {
			job.record.state = "idle";
			this.#persist(job);
		}
	}

	#releaseConvLock(job: JobRuntime): void {
		if (job.holdConvLock) return;
		job.lockRelease?.();
		job.lockRelease = undefined;
	}


	async #waitUntilIdle(job: JobRuntime): Promise<void> {
		if (!job.turnBusy) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#idleWaiters.push({ jobId: job.record.id, resolve });
		await promise;
	}
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
	if (pid === undefined) return;
	try {
		process.kill(-pid, signal);
		return;
	} catch {
		/* not a process-group leader */
	}
	try {
		process.kill(pid, signal);
	} catch {
		/* already gone */
	}
}


function formatElapsed(ms: number): string {
	const sec = Math.max(0, Math.floor(ms / 1000));
	const m = Math.floor(sec / 60);
	const s = sec % 60;
	return m > 0 ? `${m}m${s.toString().padStart(2, "0")}s` : `${s}s`;
}

export function defaultCommandRunner(): CommandRunner {
	return async (cmd, opts) => {
		const proc = Bun.spawn(cmd, {
			cwd: opts.cwd,
			env: opts.env ?? process.env,
			stdout: "pipe",
			stderr: "pipe",
		});
		const timeout = opts.timeoutMs
			? sleep(opts.timeoutMs).then(() => {
					proc.kill("SIGKILL");
				})
			: undefined;
		const code = await proc.exited;
		void timeout;
		return {
			stdout: await new Response(proc.stdout).text(),
			stderr: await new Response(proc.stderr).text(),
			code,
		};
	};
}
