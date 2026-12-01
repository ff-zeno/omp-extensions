import {
	closeSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dlopen, FFIType } from "bun:ffi";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";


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
	"--input-format",
	"--output-format",
	"--disable-slash-commands",
	"--dangerously-skip-permissions",
	"--model",
	"--json-schema",
	"--conversation",
]);

export const DEFAULT_MAX_WORKERS = 2;
export const DEFAULT_MAX_STARTS_PER_HOUR = 12;

export type SandboxProfile = {
	ro?: string[];
	rw?: string[];
	toolchain?: string[];
	devices?: string[];
	sockets?: string[];
	commands?: string[];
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

export type SpawnPlan = {
	bwrapArgs: string[];
	agyArgs: string[];
	env: Record<string, string>;
	chdir: string;
};

const DEFAULT_TOOLCHAIN = ["~/.bun", "~/.local/bin", "~/.cargo", "~/.nvm"];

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

export function bwrapAvailable(bwrapPath: string): boolean {
	try {
		return existsSync(bwrapPath) && statSync(bwrapPath).isFile();
	} catch {
		return false;
	}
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
}): string[] {
	const args = [
		"--input-format",
		"stream-json",
		"--output-format",
		"stream-json",
		"--disable-slash-commands",
		"--dangerously-skip-permissions",
		"--model",
		modelSlug(opts.family, opts.effort),
	];
	if (opts.jsonSchemaPath) args.push("--json-schema", opts.jsonSchemaPath);
	if (opts.conversationId) args.push("--conversation", opts.conversationId);
	return args;
}

export function flagsAllowed(args: string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!arg.startsWith("--")) return false;
		if (!AGY_FLAG_ALLOWLIST.has(arg)) return false;
		if (
			arg === "--disable-slash-commands" ||
			arg === "--dangerously-skip-permissions"
		) {
			continue;
		}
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

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

function libc(): {
	flock: (fd: number, op: number) => number;
	fcntl: (fd: number, cmd: number, arg: number) => number;
} {
	const path = [
		"/lib/x86_64-linux-gnu/libc.so.6",
		"/lib64/libc.so.6",
		"/usr/lib/libSystem.B.dylib",
	].find(candidate => existsSync(candidate));
	if (!path) throw new Error("libc not found for flock");
	const lib = dlopen(path, {
		flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
		fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
	});
	return {
		flock: (fd, op) => lib.symbols.flock(fd, op),
		fcntl: (fd, cmd, arg) => lib.symbols.fcntl(fd, cmd, arg),
	};
}

let libcFns: ReturnType<typeof libc> | undefined;

function flock(fd: number, op: number): number {
	libcFns ??= libc();
	return libcFns.flock(fd, op);
}

const F_SETFD = 2;
const FD_CLOEXEC = 1;

export function setCloexec(fd: number): void {
	libcFns ??= libc();
	libcFns.fcntl(fd, F_SETFD, FD_CLOEXEC);
}

export type FileLock = { release: () => void };

export function tryFlock(path: string): FileLock | undefined {
	mkdirp(dirname(path));
	const fd = openSync(path, "w");
	setCloexec(fd);
	if (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
		closeSync(fd);
		return undefined;
	}
	let released = false;
	return {
		release() {
			if (released) return;
			released = true;
			flock(fd, LOCK_UN);
			closeSync(fd);
		},
	};
}

export async function withFlock<T>(path: string, fn: () => Promise<T> | T): Promise<T> {
	mkdirp(dirname(path));
	const fd = openSync(path, "w");
	setCloexec(fd);
	const started = Date.now();
	while (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
		if (Date.now() - started > 30_000) {
			closeSync(fd);
			throw new Error(`timeout waiting for lock ${path}`);
		}
		await sleep(15);
	}
	try {
		return await fn();
	} finally {
		flock(fd, LOCK_UN);
		closeSync(fd);
	}
}

export function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

export function buildSandbox(opts: {
	cwd: string;
	home: string;
	profile: SandboxProfile;
	agyPath: string;
	jobDir: string;
	cacheDir: string;
	runtimeDir: string;
	extraRo?: string[];
	extraRw?: string[];
	cwdWritable?: boolean;
}): { args: string[]; path: string } {
	const cwd = resolve(opts.cwd);
	const home = resolve(opts.home);
	const args: string[] = [
		"--die-with-parent",
		"--unshare-pid",
		"--as-pid-1",
		"--proc",
		"/proc",
		"--dev",
		"/dev",
		"--tmpfs",
		"/tmp",
		"--tmpfs",
		home,
		"--dir",
		join(home, ".gemini"),
		"--dir",
		join(home, ".gemini", "antigravity-cli"),
		"--dir",
		join(home, ".local"),
		"--dir",
		join(home, ".local", "state"),
	];
	bindRo(args, "/usr");
	symlinkOrRo(args, "/bin", "usr/bin");
	symlinkOrRo(args, "/lib", "usr/lib");
	symlinkOrRo(args, "/lib64", "usr/lib64");
	bindRo(args, "/etc");
	bindResolvConf(args);
	bindRo(args, "/opt");
	if (opts.cwdWritable === false) bindRo(args, cwd);
	else bindRw(args, cwd);
	mkdirp(opts.runtimeDir);
	bindRw(args, opts.runtimeDir);
	mkdirp(opts.jobDir);
	mkdirp(opts.cacheDir);
	bindRw(args, opts.jobDir);
	bindRw(args, opts.cacheDir);
	const gitconfig = join(home, ".gitconfig");
	if (existsSync(gitconfig)) bindRo(args, gitconfig);
	const toolchain = [...DEFAULT_TOOLCHAIN, ...(opts.profile.toolchain ?? [])];
	for (const raw of toolchain) {
		const path = expandHome(raw, home);
		if (existsSync(path)) bindRo(args, path);
	}
	for (const raw of opts.profile.ro ?? []) {
		const path = expandHome(raw, home);
		if (existsSync(path)) bindRo(args, path);
	}
	for (const raw of opts.profile.rw ?? []) {
		const path = expandHome(raw, home);
		if (existsSync(path)) bindRw(args, path);
	}
	for (const path of opts.extraRo ?? []) {
		if (existsSync(path)) bindRo(args, resolve(path));
	}
	for (const path of opts.extraRw ?? []) {
		if (existsSync(path)) bindRw(args, resolve(path));
	}
	if (opts.cwdWritable === false) bindRo(args, cwd);
	for (const raw of opts.profile.devices ?? []) {
		const path = expandHome(raw, home);
		if (existsSync(path)) args.push("--dev-bind", path, path);
	}
	for (const raw of opts.profile.sockets ?? []) {
		const path = expandHome(raw, home);
		if (existsSync(path)) bindRw(args, path);
	}
	bindRo(args, resolve(opts.agyPath));
	let pathEnv = process.env.PATH ?? "/usr/bin:/bin";
	if (opts.profile.commands && opts.profile.commands.length > 0) {
		const binDir = join(opts.jobDir, "bin");
		mkdirp(binDir);
		for (const command of opts.profile.commands) {
			const resolved = which(command);
			if (!resolved) continue;
			bindRo(args, resolved);
			try {
				const dest = join(binDir, basename(resolved));
				try {
					unlinkSync(dest);
				} catch {
					/* ignore */
				}
				symlinkSync(resolved, dest);
			} catch {
				/* ignore */
			}
		}
		bindRw(args, binDir);
		pathEnv = binDir;
	}
	args.push("--chdir", cwd);
	return { args, path: pathEnv };
}

function bindRo(args: string[], path: string): void {
	if (!existsSync(path)) return;
	ensureParentDirArgs(args, path);
	args.push("--ro-bind", path, path);
}

function bindResolvConf(args: string[]): void {
	const link = "/etc/resolv.conf";
	if (!existsSync(link)) return;
	let target: string;
	try {
		target = realpathSync(link);
	} catch {
		return;
	}
	const etc = resolve("/etc");
	if (target === etc || target.startsWith(`${etc}${sep}`)) return;
	bindRo(args, dirname(target));
}

function bindRw(args: string[], path: string): void {
	if (!existsSync(path)) return;
	ensureParentDirArgs(args, path);
	args.push("--bind", path, path);
}

function ensureParentDirArgs(args: string[], path: string): void {
	const parent = dirname(path);
	if (!parent || parent === sep || parent === ".") return;
	args.push("--dir", parent);
}

function symlinkOrRo(args: string[], path: string, target: string): void {
	if (!existsSync(path)) return;
	try {
		if (lstatSync(path).isSymbolicLink()) {
			args.push("--symlink", target, path);
			return;
		}
	} catch {
		/* fall through */
	}
	bindRo(args, path);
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
