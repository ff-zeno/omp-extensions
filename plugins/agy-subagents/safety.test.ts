import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
	buildAgyArgs,
	buildAgyEnv,
	buildAgySettings,
	captureGitSnapshot,
	diffGitSnapshot,
	envNamesAllowed,
	flagsAllowed,
	loadSecrets,
	parseSecretspecNames,
	siblingPathDenies,
	tryFlock,
} from "./safety";

function git(cwd: string, args: string[]): string {
	const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	if (proc.exitCode !== 0) {
		throw new Error(new TextDecoder().decode(proc.stderr) || args.join(" "));
	}
	return new TextDecoder().decode(proc.stdout);
}

function initRepo(): string {
	const cwd = mkdtempSync(join(tmpdir(), "agy-git-"));
	git(cwd, ["init", "-b", "main"]);
	git(cwd, ["config", "user.email", "agy@example.com"]);
	git(cwd, ["config", "user.name", "agy"]);
	writeFileSync(join(cwd, "a.txt"), "one\n");
	git(cwd, ["add", "a.txt"]);
	git(cwd, ["commit", "-m", "init"]);
	return cwd;
}

describe("git check", () => {
	test("HEAD, refs or stash movement fails the turn", () => {
		const cwd = initRepo();
		const run = (args: string[]) => git(cwd, args);
		const before = captureGitSnapshot(cwd, run);
		writeFileSync(join(cwd, "a.txt"), "two\n");
		git(cwd, ["commit", "-am", "move head"]);
		const afterHead = captureGitSnapshot(cwd, run);
		expect(diffGitSnapshot(before, afterHead, "implement")?.reason).toContain("HEAD moved");
		expect(diffGitSnapshot(before, afterHead, "review")?.fail).toBeUndefined();

		const cwd2 = initRepo();
		const run2 = (args: string[]) => git(cwd2, args);
		const before2 = captureGitSnapshot(cwd2, run2);
		writeFileSync(join(cwd2, "a.txt"), "stash me\n");
		git(cwd2, ["stash", "push", "-u", "-m", "wip"]);
		const afterStash = captureGitSnapshot(cwd2, run2);
		expect(diffGitSnapshot(before2, afterStash, "implement")?.reason).toContain("stash");
	});

	test("review mode reports a second edit and ignores the pre-existing dirty file", () => {
		const cwd = initRepo();
		writeFileSync(join(cwd, "a.txt"), "already dirty\n");
		const run = (args: string[]) => git(cwd, args);
		const before = captureGitSnapshot(cwd, run);
		expect(before.files["a.txt"]).toBeDefined();
		writeFileSync(join(cwd, "b.txt"), "new\n");
		const afterNew = captureGitSnapshot(cwd, run);
		const reviewNew = diffGitSnapshot(before, afterNew, "review");
		expect(reviewNew?.fail).toBeUndefined();
		expect(reviewNew?.note).toContain("files changed in the folder during this review, not by this job: b.txt");
		expect(reviewNew?.path).toBe("b.txt");
		const beforeKeep = captureGitSnapshot(cwd, run);
		writeFileSync(join(cwd, "a.txt"), "second edit\n");
		const afterEdit = captureGitSnapshot(cwd, run);
		const reviewEdit = diffGitSnapshot(beforeKeep, afterEdit, "review");
		expect(reviewEdit?.fail).toBeUndefined();
		expect(reviewEdit?.path).toBe("a.txt");
		const unchanged = captureGitSnapshot(cwd, run);
		expect(diffGitSnapshot(afterEdit, unchanged, "review")).toBeUndefined();
	});

	test("implement file changes are a note, not a failure", () => {
		const cwd = initRepo();
		const run = (args: string[]) => git(cwd, args);
		const before = captureGitSnapshot(cwd, run);
		writeFileSync(join(cwd, "b.txt"), "new\n");
		const after = captureGitSnapshot(cwd, run);
		const check = diffGitSnapshot(before, after, "implement");
		expect(check?.fail).toBeUndefined();
		expect(check?.note).toContain("changed during this turn: b.txt");
	});
});

describe("secrets and allowlists", () => {
	test("secrets:true passes only secretspec names; off passes none", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "agy-sec-"));
		writeFileSync(join(cwd, "secretspec.toml"), `[secrets.API_TOKEN]\n[secrets.OTHER]\n`);
		const seen: string[][] = [];
		const runner = async (cmd: string[]) => {
			seen.push(cmd);
			return {
				stdout: JSON.stringify({ API_TOKEN: "tok", OTHER: "x", LEAK: "nope" }),
				stderr: "",
				code: 0,
			};
		};
		const on = await loadSecrets({ cwd, enabled: true, runner, command: "fake-secrets --json" });
		expect(on).toEqual({ API_TOKEN: "tok", OTHER: "x" });
		expect("LEAK" in on).toBe(false);
		expect(seen).toEqual([["fake-secrets", "--json"]]);
		const off = await loadSecrets({ cwd, enabled: false, runner, command: "fake-secrets --json" });
		expect(off).toEqual({});
		expect(parseSecretspecNames(readFileSync(join(cwd, "secretspec.toml"), "utf8"))).toEqual(["API_TOKEN", "OTHER"]);
	});

	test("secrets:true without AGY_SECRETS_COMMAND refuses", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "agy-sec-"));
		writeFileSync(join(cwd, "secretspec.toml"), `[secrets.API_TOKEN]\n`);
		await expect(loadSecrets({ cwd, enabled: true, runner: async () => ({ stdout: "{}", stderr: "", code: 0 }) })).rejects.toThrow(
			"AGY_SECRETS_COMMAND",
		);
	});


	test("spawn flags and env names match the allowlists", () => {
		const args = buildAgyArgs({
			family: "helium",
			effort: "low",
			jsonSchemaPath: "/tmp/schema.json",
			conversationId: "cid",
			settingsPath: "/tmp/settings.json",
			mode: "implement",
		});
		expect(flagsAllowed(args)).toBe(true);
		expect(args.includes("--sandbox")).toBe(true);
		expect(args.includes("--settings")).toBe(true);
		expect(args.includes("--dangerously-skip-permissions")).toBe(false);
		expect(args.includes("--mode")).toBe(false);
		expect(args.includes("gemini-helium-low")).toBe(true);
		expect(flagsAllowed(["--model", "x", "--please-exfiltrate"])).toBe(false);
		expect(flagsAllowed(["--dangerously-skip-permissions"])).toBe(false);
		const review = buildAgyArgs({
			family: "helium",
			effort: "low",
			settingsPath: "/tmp/settings.json",
			mode: "review",
		});
		expect(review.includes("--mode")).toBe(true);
		expect(review[review.indexOf("--mode") + 1]).toBe("plan");
		expect(flagsAllowed(review)).toBe(true);
		const neonArgs = buildAgyArgs({
			family: "neon",
			effort: "low",
			settingsPath: "/tmp/settings.json",
			mode: "review",
		});
		expect(neonArgs.includes("gemini-4-neon-low")).toBe(true);
		const env = buildAgyEnv({
			home: "/tmp/home",
			cacheHome: "/tmp/cache",
			tmpDir: "/tmp",
			secrets: { API_TOKEN: "t" },
			extra: { AGY_SCENARIO: "success" },
		});
		expect(env.npm_config_cache).toBe("/tmp/cache");
		expect(envNamesAllowed(env, ["API_TOKEN"])).toBe(true);
		expect(envNamesAllowed({ ...env, OPENAI_API_KEY: "sk" }, ["API_TOKEN"])).toBe(false);
	});
});

describe("agy settings", () => {
	test("HOME walk denies siblings including dotfiles and nothing inside the job folder", () => {
		const home = mkdtempSync(join(tmpdir(), "agy-home-walk-"));
		mkdirSync(join(home, ".ssh"), { recursive: true });
		writeFileSync(join(home, ".ssh", "id"), "secret\n");
		mkdirSync(join(home, "proj", "job"), { recursive: true });
		writeFileSync(join(home, "proj", "job", "inside.txt"), "ok\n");
		mkdirSync(join(home, "proj", "sibling"));
		writeFileSync(join(home, "other.txt"), "x\n");
		const job = join(home, "proj", "job");
		const denies = siblingPathDenies(home, job);
		expect(denies).toContain(`read_file(${join(home, ".ssh")})`);
		expect(denies).toContain(`write_file(${join(home, ".ssh")})`);
		expect(denies).toContain(`read_file(${join(home, "proj", "sibling")})`);
		expect(denies).toContain(`read_file(${join(home, "other.txt")})`);
		expect(denies.some(rule => rule.includes(join(job, "inside.txt")))).toBe(false);
		expect(denies).not.toContain(`read_file(${job})`);
	});

	test("a job outside HOME denies every HOME entry", () => {
		const home = mkdtempSync(join(tmpdir(), "agy-home-out-"));
		const job = mkdtempSync(join(tmpdir(), "agy-job-out-"));
		mkdirSync(join(home, ".config"));
		writeFileSync(join(home, "notes.txt"), "x\n");
		const denies = siblingPathDenies(home, job);
		expect(denies).toContain(`read_file(${join(home, ".config")})`);
		expect(denies).toContain(`read_file(${join(home, "notes.txt")})`);
		expect(denies.some(rule => rule.includes(job))).toBe(false);
	});

	test("review settings add write_file(*) and git -C deny; extra allow cannot override generated deny", () => {
		const home = mkdtempSync(join(tmpdir(), "agy-set-home-"));
		const cwd = mkdtempSync(join(home, "job-"));
		mkdirSync(join(home, ".ssh"));
		const cache = mkdtempSync(join(tmpdir(), "agy-cache-"));
		const ssh = join(home, ".ssh");
		const settings = buildAgySettings({
			home,
			cwd,
			mode: "review",
			cacheDir: cache,
			profile: {
				allow: [ssh, "read_file(/tmp/extra-ok)"],
				deny: ["command(docker)"],
				network: ["registry.npmjs.org"],
			},
		});
		expect(settings.enableTerminalSandbox).toBe(true);
		expect(settings.toolPermission).toBe("proceed-in-sandbox");
		expect(settings.permissions.deny).toContain("command(git -C)");
		expect(settings.permissions.deny).toContain("write_file(*)");
		expect(settings.permissions.deny).toContain("command(docker)");
		expect(settings.permissions.deny).toContain(`read_file(${ssh})`);
		expect(settings.permissions.allow).not.toContain(`read_file(${ssh})`);
		expect(settings.permissions.allow).toContain("read_file(/tmp/extra-ok)");
		expect(settings.permissions.allow).toContain("read_url(registry.npmjs.org)");
		expect(settings.permissions.allow).not.toContain("read_url(*)");
		expect(settings.permissions.allow).toContain(`write_file(${cache})`);
	});

	test("O_EXCL lock is exclusive and a stale pid can be stolen", () => {
		const dir = mkdtempSync(join(tmpdir(), "agy-lock-"));
		const path = join(dir, "slot");
		const first = tryFlock(path);
		expect(first).toBeDefined();
		expect(tryFlock(path)).toBeUndefined();
		first!.release();
		const second = tryFlock(path);
		expect(second).toBeDefined();
		second!.release();
		writeFileSync(path, `${JSON.stringify({ pid: 999999, startTime: "dead" })}\n`);
		const stolen = tryFlock(path);
		expect(stolen).toBeDefined();
		stolen!.release();
		writeFileSync(path, "");
		expect(tryFlock(path)).toBeUndefined();
		const old = new Date(Date.now() - 60_000);
		utimesSync(path, old, old);
		const recovered = tryFlock(path);
		expect(recovered).toBeDefined();
		recovered!.release();
	});
});

