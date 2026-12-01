import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
	buildAgyArgs,
	buildAgyEnv,
	buildSandbox,
	captureGitSnapshot,
	diffGitSnapshot,
	envNamesAllowed,
	flagsAllowed,
	loadSecrets,
	parseSecretspecNames,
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
			family: "hydrogen",
			effort: "low",
			jsonSchemaPath: "/tmp/schema.json",
			conversationId: "cid",
		});
		expect(flagsAllowed(args)).toBe(true);
		expect(args.includes("--mode")).toBe(false);
		expect(args.includes("--settings")).toBe(false);
		expect(args.includes("gemini-4-hydrogen-low")).toBe(true);
		expect(flagsAllowed(["--model", "x", "--please-exfiltrate"])).toBe(false);
		const env = buildAgyEnv({
			home: "/tmp/home",
			cacheHome: "/tmp/cache",
			tmpDir: "/tmp",
			secrets: { API_TOKEN: "t" },
			extra: { AGY_SCENARIO: "success" },
		});
		expect(envNamesAllowed(env, ["API_TOKEN"])).toBe(true);
		expect(envNamesAllowed({ ...env, OPENAI_API_KEY: "sk" }, ["API_TOKEN"])).toBe(false);
	});
});

describe("sandbox dns", () => {
	test("sandbox can read the resolved resolv.conf and cannot see ~/.ssh", async () => {
		if (!existsSync("/usr/bin/bwrap")) return;
		const cwd = mkdtempSync(join(tmpdir(), "agy-dns-cwd-"));
		const home = mkdtempSync(join(tmpdir(), "agy-dns-home-"));
		const jobDir = mkdtempSync(join(tmpdir(), "agy-dns-job-"));
		mkdirSync(join(home, ".ssh"), { recursive: true });
		writeFileSync(join(home, ".ssh", "id_test"), "secret\n");
		const sandbox = buildSandbox({
			cwd,
			home,
			profile: {},
			agyPath: "/usr/bin/bwrap",
			jobDir,
			cacheDir: join(jobDir, "cache"),
			runtimeDir: join(home, ".gemini", "antigravity-cli"),
		});
		expect(sandbox.args.includes("/run")).toBe(false);
		expect(sandbox.args.includes("/run/user")).toBe(false);
		const hostResolv = readFileSync(realpathSync("/etc/resolv.conf"), "utf8");
		const proc = Bun.spawn(
			[
				"/usr/bin/bwrap",
				...sandbox.args,
				"--",
				"/bin/sh",
				"-c",
				"/bin/cat /etc/resolv.conf; printf -- '--ssh--\\n'; /bin/ls \"$HOME/.ssh\" 2>&1; true",
			],
			{ stdout: "pipe", stderr: "pipe", env: { HOME: home, PATH: "/usr/bin:/bin" } },
		);
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(code).toBe(0);
		expect(stderr).toBe("");
		const [resolv, ssh] = stdout.split("--ssh--\n");
		expect(resolv).toBe(hostResolv);
		expect(ssh).toContain("No such file or directory");
	});
});
