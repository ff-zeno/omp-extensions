import {
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";


export type Family = "hydrogen" | "neon" | "carbon";
export type Effort = "low" | "medium" | "high" | "xhigh";
export type JobMode = "implement" | "review";

export const FAMILIES: Family[] = ["hydrogen", "neon", "carbon"];
export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh"];

export const ENV_ALLOWLIST = [
	"PATH",
	"HOME",
	"LANG",
	"LANGUAGE",
	"LC_ALL",
	"LC_CTYPE",
	"TERM",
	"TMPDIR",
	"TZ",
	"USER",
	"LOGNAME",
] as const;

export const AGY_FLAG_ALLOWLIST = new Set([
	"--sandbox",
	"--input-format",
	"--output-format",
	"--disable-slash-commands",
	"--model",
	"--json-schema",
	"--conversation",
	"--settings",
	"--mode",
]);

const AGY_FLAGS_WITHOUT_VALUE = new Set(["--sandbox", "--disable-slash-commands"]);

export const DEFAULT_MAX_WORKERS = 2;
export const DEFAULT_MAX_STARTS_PER_HOUR = 12;

export const COMMAND_DENY = [
	"command(git push)",
	"command(git commit)",
	"command(git -C)",
	"command(git reset)",
	"command(git rebase)",
	"command(git checkout)",
	"command(git branch)",
	"command(git tag)",
	"command(rm -rf)",
	"command(sudo)",
] as const;

export type SandboxProfile = {
	allow?: string[];
	deny?: string[];
	network?: string[] | "*";
};

export type AgySettings = {
	enableTerminalSandbox: true;
	toolPermission: "proceed-in-sandbox";
	permissions: {
		deny: string[];
		allow: string[];
	};
};

export type CommandResult = { stdout: string; stderr: string; code: number };

export type CommandRunner = (
	cmd: string[],
	opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
) => Promise<CommandResult>;

export type GitSnapshot = {
	head: string;
	refs: Record<string, string>;
	stash: string[];
	files: Record<string, string>;
};

export type GitCheckFailure = { fail?: string; note?: string; reason?: string; path?: string };

export type OwnerInfo = { pid: number; startTime: string };


/** Effort is encoded in the slug; the plugin never passes `--effort`. */
export function modelSlug(family: Family, effort: Effort): string {
	return `gemini-4-${family}-${effort}`;
}

export function effortAllowed(family: Family, effort: Effort): boolean {
	if (family === "carbon" && effort === "xhigh") return false;
	return EFFORTS.includes(effort);
}

export function defaultStateDir(home = homedir()): string {
	const fromEnv = process.env.XDG_STATE_HOME?.trim();
	const root = fromEnv || join(home, ".local", "state");
	return join(root, "agy-subagents");
}


export function expandHome(path: string, home: string): string {
	if (path === "~") return home;
	if (path.startsWith("~/")) return join(home, path.slice(2));
	return path;
}

export function loadSandboxProfile(cwd: string, home: string): SandboxProfile {
	const file = findUp(cwd, ".agy-sandbox.json");
	if (!file) return {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return parsed as SandboxProfile;
	} catch {
		return {};
	}
}

function findUp(start: string, name: string): string | undefined {
	let dir = resolve(start);
	for (;;) {
		const candidate = join(dir, name);
		if (existsSync(candidate)) return candidate;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}


export function buildAgyArgs(opts: {
	family: Family;
	effort: Effort;
	jsonSchemaPath?: string;
	conversationId?: string;
	settingsPath: string;
	mode: JobMode;
}): string[] {
	const args = [
		"--sandbox",
		"--input-format",
		"stream-json",
		"--output-format",
		"stream-json",
		"--disable-slash-commands",
		"--model",
		modelSlug(opts.family, opts.effort),
		"--settings",
		opts.settingsPath,
	];
	if (opts.mode === "review") args.push("--mode", "plan");
	if (opts.jsonSchemaPath) args.push("--json-schema", opts.jsonSchemaPath);
	if (opts.conversationId) args.push("--conversation", opts.conversationId);
	return args;
}

export function flagsAllowed(args: string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!arg.startsWith("--")) return false;
		if (!AGY_FLAG_ALLOWLIST.has(arg)) return false;
		if (AGY_FLAGS_WITHOUT_VALUE.has(arg)) continue;
		i++;
		if (i >= args.length || args[i]!.startsWith("--")) return false;
	}
	return true;
}

export function buildAgyEnv(opts: {
	home: string;
	path?: string;
	cacheHome: string;
	tmpDir: string;
	secrets?: Record<string, string>;
	extra?: Record<string, string>;
}): Record<string, string> {
	const env: Record<string, string> = {
		HOME: opts.home,
		PATH: opts.path ?? process.env.PATH ?? "/usr/bin:/bin",
		LANG: process.env.LANG ?? "C.UTF-8",
		TERM: process.env.TERM ?? "dumb",
		TMPDIR: opts.tmpDir,
		XDG_CACHE_HOME: opts.cacheHome,
		npm_config_cache: opts.cacheHome,
		GIT_TERMINAL_PROMPT: "0",
	};
	for (const name of ENV_ALLOWLIST) {
		if (name === "PATH" || name === "HOME" || name === "TERM" || name === "LANG" || name === "TMPDIR") continue;
		if (name.startsWith("XDG_")) continue;
		const value = process.env[name];
		if (value) env[name] = value;
	}
	for (const [name, value] of Object.entries(process.env)) {
		if (name.startsWith("XDG_") && value && name !== "XDG_CACHE_HOME") env[name] = value;
	}
	if (opts.secrets) Object.assign(env, opts.secrets);
	if (opts.extra) Object.assign(env, opts.extra);
	return env;
}

export function envNamesAllowed(env: Record<string, string>, secretNames: string[] = []): boolean {
	const allowed = new Set<string>([
		...ENV_ALLOWLIST,
		"GIT_TERMINAL_PROMPT",
		"XDG_CACHE_HOME",
		"npm_config_cache",
		...secretNames,
	]);
	for (const name of Object.keys(env)) {
		if (name.startsWith("XDG_")) continue;
		if (name.startsWith("AGY_")) continue;
		if (!allowed.has(name)) return false;
	}
	return true;
}


export function splitArgv(text: string): string[] {
	return text.trim().split(/\s+/).filter(Boolean);
}

export async function loadSecrets(opts: {
	cwd: string;
	enabled: boolean;
	runner: CommandRunner;
	command?: string;
}): Promise<Record<string, string>> {
	if (!opts.enabled) return {};
	const command = (opts.command ?? "").trim();
	if (!command) {
		throw new Error(
			"secrets: true requires AGY_SECRETS_COMMAND to be set to a command that prints a JSON object of name-to-value pairs",
		);
	}
	const specPath = join(opts.cwd, "secretspec.toml");
	if (!existsSync(specPath)) return {};
	const names = parseSecretspecNames(readFileSync(specPath, "utf8"));
	if (names.length === 0) return {};
	const argv = splitArgv(command);
	if (argv.length === 0) {
		throw new Error(
			"secrets: true requires AGY_SECRETS_COMMAND to be set to a command that prints a JSON object of name-to-value pairs",
		);
	}
	const result = await opts.runner(argv, {
		cwd: opts.cwd,
		timeoutMs: 30_000,
	});
	if (result.code !== 0) {
		throw new Error(`secrets command failed: ${result.stderr.trim() || result.stdout.trim() || result.code}`);
	}
	const values = parseSecretsExport(result.stdout);
	const picked: Record<string, string> = {};
	for (const name of names) {
		if (name in values) picked[name] = values[name]!;
	}
	return picked;
}

export function parseSecretspecNames(text: string): string[] {
	const names: string[] = [];
	const table = /^\[secrets\.([A-Za-z_][A-Za-z0-9_]*)\]/gm;
	for (const match of text.matchAll(table)) names.push(match[1]!);
	for (const match of text.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)) {
		const name = match[1]!;
		if (name === "provider" || name === "name") continue;
		if (!names.includes(name)) names.push(name);
	}
	for (const match of text.matchAll(/name\s*=\s*"([A-Za-z_][A-Za-z0-9_]*)"/g)) {
		if (!names.includes(match[1]!)) names.push(match[1]!);
	}
	return names;
}

export function parseSecretsExport(stdout: string): Record<string, string> {
	const parsed: unknown = JSON.parse(stdout);
	const out: Record<string, string> = {};
	if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
		for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (typeof value === "string") out[key] = value;
		}
		return out;
	}
	if (Array.isArray(parsed)) {
		for (const item of parsed) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			if (typeof rec.key === "string" && typeof rec.value === "string") out[rec.key] = rec.value;
		}
	}
	return out;
}

export function gitDirs(cwd: string, run: (args: string[]) => string | undefined): { gitDir?: string; commonDir?: string } {
	const raw = run(["rev-parse", "--git-dir", "--git-common-dir"]);
	if (!raw) return {};
	const lines = raw.trim().split("\n");
	const gitDir = lines[0] ? resolve(cwd, lines[0].trim()) : undefined;
	const commonDir = lines[1] ? resolve(cwd, lines[1].trim()) : gitDir;
	return { gitDir, commonDir };
}

export function captureGitSnapshot(cwd: string, run: (args: string[]) => string): GitSnapshot {
	const head = run(["rev-parse", "HEAD"]).trim();
	const refsText = run(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/remotes"]);
	const refs: Record<string, string> = {};
	for (const line of refsText.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const sp = trimmed.lastIndexOf(" ");
		if (sp <= 0) continue;
		refs[trimmed.slice(0, sp)] = trimmed.slice(sp + 1);
	}
	const stash = run(["stash", "list"])
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean);
	const porcelain = run(["status", "--porcelain=v2", "-z"]);
	const paths = parsePorcelainV2(porcelain);
	const files: Record<string, string> = {};
	for (const path of paths) {
		try {
			files[path] = run(["hash-object", "--", path]).trim();
		} catch {
			files[path] = "unreadable";
		}
	}
	return { head, refs, stash, files };
}

export function parsePorcelainV2(raw: string): string[] {
	const paths: string[] = [];
	const parts = raw.split("\0").filter(part => part.length > 0);
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i]!;
		if (part.startsWith("? ")) {
			paths.push(part.slice(2));
			continue;
		}
		if (part.startsWith("1 ") || part.startsWith("u ")) {
			const path = porcelainPath(part);
			if (path) paths.push(path);
			continue;
		}
		if (part.startsWith("2 ")) {
			const path = porcelainPath(part);
			if (path) paths.push(path);
			const orig = parts[i + 1];
			if (orig) {
				paths.push(orig);
				i++;
			}
		}
	}
	return [...new Set(paths)];
}

function porcelainPath(record: string): string | undefined {
	const fields = record.split(" ");
	if (fields.length < 9) return undefined;
	return fields.slice(8).join(" ");
}

export function diffGitSnapshot(
	before: GitSnapshot,
	after: GitSnapshot,
	mode: JobMode,
): GitCheckFailure | undefined {
	if (before.head !== after.head) {
		const reason = `HEAD moved from ${before.head} to ${after.head}`;
		if (mode === "review") {
			return { note: "files changed in the folder during this review, not by this job: HEAD" };
		}
		return { fail: reason, reason };
	}
	for (const name of new Set([...Object.keys(before.refs), ...Object.keys(after.refs)])) {
		if (before.refs[name] !== after.refs[name]) {
			const reason = `ref ${name} moved`;
			if (mode === "review") {
				return { note: `files changed in the folder during this review, not by this job: ${name}`, path: name };
			}
			return { fail: reason, reason, path: name };
		}
	}
	if (before.stash.join("\n") !== after.stash.join("\n")) {
		if (mode === "review") {
			return { note: "files changed in the folder during this review, not by this job: stash" };
		}
		return { fail: "stash list changed", reason: "stash list changed" };
	}
	const files: string[] = [];
	for (const [path, hash] of Object.entries(after.files)) {
		const previous = before.files[path];
		if (previous === undefined || previous !== hash) files.push(path);
	}
	for (const path of Object.keys(before.files)) {
		if (!(path in after.files)) files.push(path);
	}
	const unique = [...new Set(files)];
	if (unique.length === 0) return undefined;
	const list = unique.join(", ");
	if (mode === "review") {
		return { note: `files changed in the folder during this review, not by this job: ${list}`, path: unique[0] };
	}
	return { note: `changed during this turn: ${list}`, path: unique[0] };
}

export function readOwner(pid: number): OwnerInfo | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const close = stat.lastIndexOf(")");
		if (close < 0) return undefined;
		const rest = stat.slice(close + 2).split(" ");
		const startTime = rest[19];
		if (!startTime) return undefined;
		return { pid, startTime };
	} catch {
		/* macOS and other hosts without /proc */
	}
	try {
		const proc = Bun.spawnSync(["ps", "-p", String(pid), "-o", "lstart="], { stdout: "pipe", stderr: "pipe" });
		if (proc.exitCode !== 0) return undefined;
		const startTime = new TextDecoder().decode(proc.stdout).trim();
		if (!startTime) return undefined;
		return { pid, startTime };
	} catch {
		return undefined;
	}
}

export function ownerGone(owner: OwnerInfo, read = readOwner): boolean {
	const live = read(owner.pid);
	if (!live) return true;
	return live.startTime !== owner.startTime;
}

export function currentOwner(pid = process.pid, read = readOwner): OwnerInfo {
	return read(pid) ?? { pid, startTime: "unknown" };
}

const TOKEN_SHAPE =
	/\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|ya29\.[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{20,})\b/g;

export function scrubText(text: string): string {
	return text.replace(TOKEN_SHAPE, "[redacted]");
}

export function mkdirp(path: string): void {
	mkdirSync(path, { recursive: true });
}

export function writeAtomic(path: string, body: string): void {
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, body);
	try {
		renameSync(tmp, path);
	} catch {
		copyFileSync(tmp, path);
		unlinkSync(tmp);
	}
}

export type FileLock = { release: () => void };

function readLockOwner(path: string): OwnerInfo | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const row = parsed as { pid?: unknown; startTime?: unknown };
		if (typeof row.pid !== "number" || typeof row.startTime !== "string") return undefined;
		return { pid: row.pid, startTime: row.startTime };
	} catch {
		return undefined;
	}
}

export function tryFlock(path: string, read = readOwner): FileLock | undefined {
	mkdirp(dirname(path));
	const payload = `${JSON.stringify(currentOwner(process.pid, read))}\n`;
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const fd = openSync(path, "wx", 0o600);
			try {
				writeSync(fd, payload);
			} finally {
				closeSync(fd);
			}
			let released = false;
			return {
				release() {
					if (released) return;
					released = true;
					try {
						unlinkSync(path);
					} catch {
						/* already gone */
					}
				},
			};
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST") throw error;
			const existing = readLockOwner(path);
			if (existing) {
				if (!ownerGone(existing, read)) return undefined;
			} else if (!ownerlessLockStale(path)) {
				return undefined;
			}
			try {
				unlinkSync(path);
			} catch {
				return undefined;
			}
		}
	}
	return undefined;
}

/** A lock without a readable owner is either mid-write (fresh) or left by a crash or an older plugin version. */
const OWNERLESS_LOCK_STALE_MS = 10_000;

function ownerlessLockStale(path: string): boolean {
	try {
		return Date.now() - statSync(path).mtimeMs > OWNERLESS_LOCK_STALE_MS;
	} catch {
		return true;
	}
}

export async function withFlock<T>(path: string, fn: () => Promise<T> | T): Promise<T> {
	const started = Date.now();
	for (;;) {
		const lock = tryFlock(path);
		if (lock) {
			try {
				return await fn();
			} finally {
				lock.release();
			}
		}
		if (Date.now() - started > 30_000) throw new Error(`timeout waiting for lock ${path}`);
		await sleep(15);
	}
}

export function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

function isInside(parent: string, child: string): boolean {
	const root = resolve(parent);
	const path = resolve(child);
	return path === root || path.startsWith(`${root}${sep}`);
}

function keepNamesAt(dir: string, keepPaths: string[]): Set<string> {
	const root = resolve(dir);
	const names = new Set<string>();
	for (const keep of keepPaths) {
		const path = resolve(keep);
		if (path === root || !isInside(root, path)) continue;
		const first = path.slice(root.length + 1).split(sep)[0];
		if (first) names.add(first);
	}
	return names;
}

export function siblingPathDenies(home: string, jobFolder: string, extraKeep: string[] = []): string[] {
	const homePath = resolve(home);
	const jobPath = resolve(jobFolder);
	const keep = [jobPath, ...extraKeep.map(path => resolve(path))];
	const denies: string[] = [];
	const visited = new Set<string>();

	const denyEntry = (abs: string) => {
		denies.push(`read_file(${abs})`, `write_file(${abs})`);
	};

	const walk = (dir: string) => {
		const current = resolve(dir);
		if (visited.has(current)) return;
		visited.add(current);
		let names: string[];
		try {
			names = readdirSync(current);
		} catch {
			return;
		}
		const keepNames = keepNamesAt(current, keep);
		for (const name of names) {
			if (keepNames.has(name)) continue;
			denyEntry(join(current, name));
		}
		for (const name of keepNames) {
			const next = join(current, name);
			if (resolve(next) === jobPath) continue;
			if (keep.some(path => resolve(path) === resolve(next))) continue;
			walk(next);
		}
	};

	if (keep.some(path => isInside(homePath, path))) {
		walk(homePath);
		return denies;
	}
	let names: string[];
	try {
		names = readdirSync(homePath);
	} catch {
		return denies;
	}
	for (const name of names) denyEntry(join(homePath, name));
	return denies;
}

function permissionRules(raw: string, home: string): string[] {
	const text = raw.trim();
	if (!text) return [];
	if (text.includes("(")) return [text];
	const abs = resolve(expandHome(text, home));
	return [`read_file(${abs})`, `write_file(${abs})`];
}

function generatedCovers(rule: string, generated: string[]): boolean {
	if (generated.includes(rule)) return true;
	const match = /^(read_file|write_file)\((.+)\)$/.exec(rule);
	if (!match) return false;
	const kind = match[1]!;
	const path = match[2]!;
	for (const entry of generated) {
		const other = new RegExp(`^${kind}\\((.+)\\)$`).exec(entry);
		if (!other) continue;
		const parent = other[1]!;
		if (path === parent || path.startsWith(`${parent}${sep}`)) return true;
	}
	return false;
}

export function buildAgySettings(opts: {
	home: string;
	cwd: string;
	mode: JobMode;
	cacheDir: string;
	profile: SandboxProfile;
}): AgySettings {
	const cache = resolve(opts.cacheDir);
	const generated = siblingPathDenies(opts.home, opts.cwd, [cache]);
	const deny = [...COMMAND_DENY, ...generated];
	if (opts.mode === "review") deny.push("write_file(*)");
	for (const extra of opts.profile.deny ?? []) deny.push(...permissionRules(extra, opts.home));
	const allow = [`read_file(${cache})`, `write_file(${cache})`];
	for (const extra of opts.profile.allow ?? []) {
		for (const rule of permissionRules(extra, opts.home)) {
			if (generatedCovers(rule, generated)) continue;
			allow.push(rule);
		}
	}
	const network = opts.profile.network;
	if (network === undefined || network === "*") {
		allow.push("read_url(*)");
	} else {
		for (const domain of network) allow.push(`read_url(${domain})`);
	}
	return {
		enableTerminalSandbox: true,
		toolPermission: "proceed-in-sandbox",
		permissions: { deny, allow },
	};
}

function which(command: string): string | undefined {
	if (command.includes("/") && existsSync(command)) return resolve(command);
	const dirs = (process.env.PATH ?? "").split(":");
	for (const dir of dirs) {
		const candidate = join(dir, command);
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}


export function resolveAgyPath(agyPath: string): string {
	if (isAbsolute(agyPath) || agyPath.includes("/")) return resolve(agyPath);
	return which(agyPath) ?? agyPath;
}

export type HourlyGate = { ok: true } | { ok: false; reason: string };

export function checkHourlyStarts(
	starts: number[],
	now: number,
	max = DEFAULT_MAX_STARTS_PER_HOUR,
): HourlyGate {
	const windowStart = now - 60 * 60 * 1000;
	const recent = starts.filter(ts => ts >= windowStart);
	if (recent.length >= max) {
		return { ok: false, reason: `hourly start limit (${max}) reached` };
	}
	return { ok: true };
}

export function pruneStarts(starts: number[], now: number): number[] {
	const windowStart = now - 60 * 60 * 1000;
	return starts.filter(ts => ts >= windowStart);
}
