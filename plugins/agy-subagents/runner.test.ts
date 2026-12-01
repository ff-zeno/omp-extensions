import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { AgyHost, type HostOptions, type TurnResult } from "./runner";
import { envNamesAllowed, flagsAllowed } from "./safety";

const AGY = join(import.meta.dir, "fixtures/agy");
const PASS = join(import.meta.dir, "fixtures/bwrap-passthrough");
const REAL_BWRAP = "/usr/bin/bwrap";
const hasBwrap = existsSync(REAL_BWRAP);

function scratch(): string {
	return mkdtempSync(join(tmpdir(), "agy-host-"));
}

function makeHost(over: Partial<HostOptions> = {}): {
	host: AgyHost;
	cwd: string;
	home: string;
	stateDir: string;
	asides: TurnResult[];
} {
	const cwd = scratch();
	const home = scratch();
	const stateDir = scratch();
	mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
	const asides: TurnResult[] = [];
	const host = new AgyHost({
		stateDir,
		home,
		agyPath: AGY,
		bwrapPath: PASS,
		idleTimeoutMs: 30_000,
		extraRo: [AGY, PASS],
		deliver: (_session, result) => {
			asides.push(result);
		},
		...over,
	});
	return { host, cwd, home, stateDir, asides };
}

async function startJob(
	host: AgyHost,
	cwd: string,
	over: { assignment?: string; mode?: "implement" | "review"; secrets?: boolean; jsonSchema?: unknown } = {},
): Promise<string> {
	const started = await host.start({
		family: "hydrogen",
		effort: "low",
		assignment: over.assignment ?? "do the work",
		cwd,
		mode: over.mode ?? "implement",
		parentSessionId: "sess-1",
		secrets: over.secrets,
		jsonSchema: over.jsonSchema,
	});
	if ("error" in started) throw new Error(started.error);
	return started.id;
}

describe("agy runner results", () => {
	test("each documented status, a non-zero exit, and a missing result reach the parent", async () => {
		const cases: Array<{ scenario: string; status: TurnResult["status"] }> = [
			{ scenario: "success", status: "done" },
			{ scenario: "error", status: "failed" },
			{ scenario: "invalid", status: "failed" },
			{ scenario: "waiting", status: "failed" },
			{ scenario: "running", status: "failed" },
			{ scenario: "canceled", status: "cancelled" },
			{ scenario: "interrupted", status: "cancelled" },
			{ scenario: "nonzero", status: "failed" },
			{ scenario: "no-result", status: "failed" },
			{ scenario: "question", status: "needs_input" },
		];
		for (const row of cases) {
			const { host, cwd } = makeHost({ extraEnv: { AGY_SCENARIO: row.scenario } });
			const id = await startJob(host, cwd);
			const result = await host.wait([id], "sess-1");
			expect(result.status).toBe(row.status);
			if (row.scenario === "question") expect(result.question).toBe("which file?");
			if (row.scenario === "no-result") expect(result.error).toContain("without result");
		}
	}, 15_000);

	test("a follow-up sent during a turn waits for result then delivers a second answer", async () => {
		const { host, cwd } = makeHost({ extraEnv: { AGY_DELAY_MS: "120", AGY_SCENARIO: "success,success" } });
		const id = await startJob(host, cwd);
		const until = Date.now() + 2000;
		while (!host.get(id)?.turnBusy && Date.now() < until) {
			await new Promise(resolve => setTimeout(resolve, 5)); // in-flight turn uses real process IO
		}
		const queued = await host.send(id, "follow");
		expect(queued).toEqual({ ok: true, queued: true });
		const first = await host.wait([id], "sess-1");
		expect(first.status).toBe("done");
		expect(first.response).toContain("turn 1");
		const second = await host.wait([id], "sess-1");
		expect(second.response).toContain("turn 2");
	});

	test("agy_wait returns the first finished job and keeps a result after abort", async () => {
		const { host, cwd } = makeHost();
		const slow = await startJob(host, cwd, { assignment: "SLOW please" });
		const fast = await startJob(host, cwd, { assignment: "fast" });
		const first = await host.wait(undefined, "sess-1");
		expect(first.jobId).toBe(fast);
		const ac = new AbortController();
		const waiting = host.wait([slow], "sess-1", ac.signal);
		ac.abort();
		const interrupted = await waiting;
		expect(interrupted.status).toBe("cancelled");
		expect(interrupted.error).toContain("interrupted");
		const kept = await host.wait([slow], "sess-1");
		expect(kept.status).toBe("done");
	});

	test("idle timeout revive uses --conversation and two follow-ups share one process", async () => {
		const { host, cwd } = makeHost({ idleTimeoutMs: 80 });
		const id = await startJob(host, cwd);
		const first = await host.wait([id], "sess-1");
		expect(first.conversationId).toBeTruthy();
		expect(host.get(id)?.record.processNumber).toBe(1);
		await host.send(id, "one");
		await host.send(id, "two");
		const second = await host.wait([id], "sess-1");
		const third = await host.wait([id], "sess-1");
		expect(second.status).toBe("done");
		expect(third.status).toBe("done");
		expect(host.get(id)?.record.processNumber).toBe(1);

		const { host: host2, cwd: cwd2 } = makeHost({ idleTimeoutMs: 50 });
		const id2 = await startJob(host2, cwd2);
		await host2.wait([id2], "sess-1");
		const deadline = Date.now() + 4000;
		while (host2.get(id2)?.proc && Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, 10)); // idle killer uses real setTimeout
		}
		expect(host2.get(id2)?.proc).toBeUndefined();
		await host2.send(id2, "again");
		const revived = await host2.wait([id2], "sess-1");
		expect(revived.status).toBe("done");
		const argv = host2.lastSpawn(id2)?.argv ?? [];
		expect(argv.includes("--conversation")).toBe(true);
		expect(host2.get(id2)?.record.processNumber).toBe(2);
	});

	test("takeover stops the idle process; send during takeover is queued until end", async () => {
		const { host, cwd } = makeHost({ idleTimeoutMs: 30_000 });
		const id = await startJob(host, cwd);
		await host.wait([id], "sess-1");
		const opened = await host.beginTakeover(id);
		if ("error" in opened) throw new Error(opened.error);
		expect(host.get(id)?.proc).toBeUndefined();
		expect(host.get(id)?.record.state).toBe("takeover");
		const sent = await host.send(id, "after open");
		expect(sent).toEqual({ ok: true, queued: true });
		host.endTakeover(id);
		const later = await host.wait([id], "sess-1");
		expect(later.status).toBe("done");
		expect(later.response).toContain("turn");
	});

	test("a second process cannot take the conversation lock of a job that has a conversationId", async () => {
		const cwd = scratch();
		const home = scratch();
		const stateDir = scratch();
		mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
		const readyFile = join(stateDir, "holding");
		const holder = `
import { AgyHost } from ${JSON.stringify(join(import.meta.dir, "runner.ts"))};
import { writeFileSync } from "node:fs";
const host = new AgyHost({
  stateDir: ${JSON.stringify(stateDir)},
  home: ${JSON.stringify(home)},
  agyPath: ${JSON.stringify(AGY)},
  bwrapPath: ${JSON.stringify(PASS)},
  extraRo: [${JSON.stringify(AGY)}, ${JSON.stringify(PASS)}],
});
const started = await host.start({
  family: "hydrogen",
  effort: "low",
  assignment: "lock me",
  cwd: ${JSON.stringify(cwd)},
  mode: "implement",
  parentSessionId: "s",
});
if ("error" in started) throw new Error(started.error);
const first = await host.wait([started.id], "s");
if (!first.conversationId) throw new Error("missing conversationId");
const opened = await host.beginTakeover(started.id);
if ("error" in opened) throw new Error(opened.error);
writeFileSync(${JSON.stringify(readyFile)}, started.id);
await new Promise(() => {});
`;
		const child = Bun.spawn(["bun", "-e", holder], { stdout: "ignore", stderr: "ignore" });
		try {
			const readyDeadline = Date.now() + 8000;
			while (Date.now() < readyDeadline && !existsSync(readyFile)) {
				await new Promise(resolve => setTimeout(resolve, 20));
			}
			expect(existsSync(readyFile)).toBe(true);
			const id = readFileSync(readyFile, "utf8").trim();
			const waiter = new AgyHost({
				stateDir,
				home,
				agyPath: AGY,
				bwrapPath: PASS,
				extraRo: [AGY, PASS],
			});
			expect(waiter.get(id)?.record.conversationId).toBeTruthy();
			const opened = await waiter.beginTakeover(id);
			expect("error" in opened && opened.error.includes("conversation lock")).toBe(true);
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
	}, 15_000);

	test("open during a running turn still delivers the result", async () => {
		const { host, cwd, asides } = makeHost({ extraEnv: { AGY_DELAY_MS: "250" } });
		const id = await startJob(host, cwd);
		const busyDeadline = Date.now() + 2000;
		while (!host.get(id)?.turnBusy && Date.now() < busyDeadline) {
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		expect(host.get(id)?.turnBusy).toBe(true);
		const opened = await host.beginTakeover(id);
		if ("error" in opened) throw new Error(opened.error);
		expect(asides.some(row => row.jobId === id && row.status === "done")).toBe(true);
		expect(host.get(id)?.record.state).toBe("takeover");
	});

	test("two processes share the 2-worker flock", async () => {
		if (!hasBwrap) return;
		const cwd = scratch();
		const home = scratch();
		const stateDir = scratch();
		mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
		const readyFile = join(stateDir, "holding");
		const holder = `
import { AgyHost } from ${JSON.stringify(join(import.meta.dir, "runner.ts"))};
import { writeFileSync } from "node:fs";
const host = new AgyHost({
  stateDir: ${JSON.stringify(stateDir)},
  home: ${JSON.stringify(home)},
  agyPath: ${JSON.stringify(AGY)},
  bwrapPath: ${JSON.stringify(REAL_BWRAP)},
  extraRo: [${JSON.stringify(AGY)}],
  extraEnv: { AGY_DELAY_MS: "20000" },
  maxWorkers: 2,
});
async function go(assignment) {
  const started = await host.start({
    family: "hydrogen",
    effort: "low",
    assignment,
    cwd: ${JSON.stringify(cwd)},
    mode: "implement",
    parentSessionId: "s",
  });
  if ("error" in started) throw new Error(started.error);
  return started.id;
}
const a = await go("SLOW a");
const b = await go("SLOW b");
const deadline = Date.now() + 4000;
while (Date.now() < deadline) {
  if (host.get(a)?.proc && host.get(b)?.proc) break;
  await new Promise(r => setTimeout(r, 20));
}
writeFileSync(${JSON.stringify(readyFile)}, "holding");
await new Promise(() => {});
`;
		const child = Bun.spawn(["bun", "-e", holder], { stdout: "ignore", stderr: "ignore" });
		try {
			const readyDeadline = Date.now() + 8000;
			while (Date.now() < readyDeadline && !existsSync(readyFile)) {
				await new Promise(resolve => setTimeout(resolve, 20));
			}
			expect(existsSync(readyFile)).toBe(true);
			const waiter = new AgyHost({
				stateDir,
				home,
				agyPath: AGY,
				bwrapPath: REAL_BWRAP,
				extraRo: [AGY],
				extraEnv: { AGY_DELAY_MS: "50" },
				maxWorkers: 2,
			});
			const started = await waiter.start({
				family: "hydrogen",
				effort: "low",
				assignment: "waiter",
				cwd,
				mode: "implement",
				parentSessionId: "sess-1",
			});
			if ("error" in started) throw new Error(started.error);
			await new Promise(resolve => setTimeout(resolve, 300));
			expect(waiter.get(started.id)?.proc).toBeUndefined();
			child.kill("SIGKILL");
			await child.exited;
			const result = await waiter.wait([started.id], "sess-1");
			expect(result.status).toBe("done");
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
	}, 15_000);

	test("reaper leaves a live owner and fails a gone or recycled pid", () => {
		const owners = new Map<number, { pid: number; startTime: string }>([
			[11, { pid: 11, startTime: "100" }],
		]);
		const { host, cwd, stateDir } = makeHost({
			readOwner: pid => owners.get(pid),
		});
		writeFileSync(
			join(stateDir, "jobs", "agy-live.json"),
			JSON.stringify({
				id: "agy-live",
				family: "hydrogen",
				effort: "low",
				model: "gemini-4-hydrogen-low",
				cwd,
				mode: "implement",
				state: "idle",
				turns: 1,
				parentSessionId: "sess-1",
				owner: { pid: 11, startTime: "100" },
				createdAt: 1,
				processNumber: 1,
				recentTools: [],
				recentText: "",
				toolCount: 0,
				startedAt: 1,
				secrets: false,
			}),
		);
		writeFileSync(
			join(stateDir, "jobs", "agy-dead.json"),
			JSON.stringify({
				id: "agy-dead",
				family: "hydrogen",
				effort: "low",
				model: "gemini-4-hydrogen-low",
				cwd,
				mode: "implement",
				state: "idle",
				turns: 1,
				parentSessionId: "sess-1",
				owner: { pid: 99, startTime: "1" },
				createdAt: 1,
				processNumber: 1,
				recentTools: [],
				recentText: "",
				toolCount: 0,
				startedAt: 1,
				secrets: false,
			}),
		);
		writeFileSync(
			join(stateDir, "jobs", "agy-recycled.json"),
			JSON.stringify({
				id: "agy-recycled",
				family: "hydrogen",
				effort: "low",
				model: "gemini-4-hydrogen-low",
				cwd,
				mode: "implement",
				state: "running",
				turns: 1,
				parentSessionId: "sess-1",
				owner: { pid: 11, startTime: "old" },
				createdAt: 1,
				processNumber: 1,
				recentTools: [],
				recentText: "",
				toolCount: 0,
				startedAt: 1,
				secrets: false,
			}),
		);
		const loaded = new AgyHost({
			stateDir,
			home: scratch(),
			agyPath: AGY,
			bwrapPath: PASS,
			readOwner: pid => owners.get(pid),
		});
		const failed = loaded.reap();
		expect(loaded.get("agy-live")?.record.state).toBe("idle");
		expect(failed.sort()).toEqual(["agy-dead", "agy-recycled"]);
		expect(loaded.get("agy-dead")?.record.state).toBe("failed");
		expect(loaded.get("agy-recycled")?.record.state).toBe("failed");
	});

	test("without bwrap, start refuses", async () => {
		const { host, cwd } = makeHost({ bwrapPath: join(scratch(), "missing-bwrap") });
		const started = await host.start({
			family: "hydrogen",
			effort: "low",
			assignment: "x",
			cwd,
			mode: "implement",
			parentSessionId: "sess-1",
		});
		expect("error" in started && started.error.includes("bwrap")).toBe(true);
	});

	test("spawn argv is allowlisted and env has only allowlisted names", async () => {
		const argvFile = join(scratch(), "argv");
		const { host, cwd } = makeHost({
			extraEnv: { AGY_ARGV_FILE: argvFile },
		});
		const id = await startJob(host, cwd, { jsonSchema: { type: "object" } });
		await host.wait([id], "sess-1");
		const spawn = host.lastSpawn(id);
		expect(spawn).toBeDefined();
		const dash = spawn!.argv.indexOf("--");
		const agyAt = spawn!.argv.lastIndexOf(AGY);
		expect(agyAt).toBeGreaterThan(dash);
		const agyArgs = spawn!.argv.slice(agyAt + 1);
		expect(flagsAllowed(agyArgs)).toBe(true);
		expect(agyArgs.includes("--json-schema")).toBe(true);
		expect(envNamesAllowed(spawn!.env)).toBe(true);
		expect(spawn!.argv.includes("--die-with-parent")).toBe(true);
		expect(spawn!.argv.includes("--unshare-pid")).toBe(true);
		expect(spawn!.argv.includes("--as-pid-1")).toBe(true);
	});

	test("secrets:true injects only declared names", async () => {
		const { host, cwd } = makeHost({
			secretsCommand: "fake-secrets",
			commandRunner: async () => ({
				stdout: JSON.stringify({ API_TOKEN: "tok", LEAK: "nope" }),
				stderr: "",
				code: 0,
			}),
		});
		writeFileSync(join(cwd, "secretspec.toml"), `[secrets.API_TOKEN]\n`);
		const id = await startJob(host, cwd, { secrets: true });
		await host.wait([id], "sess-1");
		const env = host.lastSpawn(id)?.env ?? {};
		expect(env.API_TOKEN).toBe("tok");
		expect(env.LEAK).toBeUndefined();
	});

	test("secrets:true without a secrets command refuses", async () => {
		const { host, cwd } = makeHost({ secretsCommand: "" });
		writeFileSync(join(cwd, "secretspec.toml"), `[secrets.API_TOKEN]\n`);
		const started = await host.start({
			family: "hydrogen",
			effort: "low",
			assignment: "do the work",
			cwd,
			mode: "implement",
			parentSessionId: "sess-1",
			secrets: true,
		});
		expect("error" in started).toBe(true);
		if ("error" in started) expect(started.error).toContain("AGY_SECRETS_COMMAND");
	});



	test("the third concurrent start waits; the 13th start in an hour is refused", async () => {
		const { host, cwd } = makeHost({
			maxWorkers: 2,
			idleTimeoutMs: 30_000,
			extraEnv: { AGY_DELAY_MS: "250" },
		});
		const a = await startJob(host, cwd, { assignment: "SLOW a" });
		const b = await startJob(host, cwd, { assignment: "SLOW b" });
		const c = await startJob(host, cwd, { assignment: "SLOW c" });
		const deadline = Date.now() + 2000;
		let peak = 0;
		while (Date.now() < deadline) {
			const n = [a, b, c].filter(id => host.get(id)?.proc).length;
			if (n > peak) peak = n;
			if (peak === 2 && n === 2) break;
			await new Promise(resolve => setTimeout(resolve, 5));
		}
		expect(peak).toBe(2);
		await Promise.all([host.wait([a], "sess-1"), host.wait([b], "sess-1")]);
		const third = await host.wait([c], "sess-1");
		expect(third.status).toBe("done");
		expect(host.get(a)?.proc).toBeDefined();

		const now = 1_000_000;
		const limited = makeHost({ maxStartsPerHour: 12, now: () => now });
		writeFileSync(
			join(limited.stateDir, "usage.json"),
			JSON.stringify({ reports: [], ledger: [], starts: Array.from({ length: 12 }, () => now) }),
		);
		const thirteenth = await limited.host.start({
			family: "neon",
			effort: "low",
			assignment: "too many",
			cwd: limited.cwd,
			mode: "review",
			parentSessionId: "sess-1",
		});
		expect("error" in thirteenth && thirteenth.error.includes("hourly")).toBe(true);
	});

	test("a finished turn frees a slot while the process stays idle", async () => {
		const { host, cwd } = makeHost({
			maxWorkers: 2,
			idleTimeoutMs: 30_000,
			extraEnv: { AGY_DELAY_MS: "80" },
		});
		const a = await startJob(host, cwd, { assignment: "SLOW a" });
		const b = await startJob(host, cwd, { assignment: "SLOW b" });
		const c = await startJob(host, cwd, { assignment: "SLOW c" });
		const first = await host.wait([a], "sess-1");
		expect(first.status).toBe("done");
		const third = await host.wait([c], "sess-1");
		expect(third.status).toBe("done");
		expect(host.get(a)?.proc).toBeDefined();
	});

	test("wait timeout reports waiting without failing the job", async () => {
		const { host, cwd } = makeHost({
			maxWorkers: 1,
			extraEnv: { AGY_DELAY_MS: "4000" },
		});
		const a = await startJob(host, cwd, { assignment: "hold slot" });
		const b = await startJob(host, cwd, { assignment: "queued" });
		const until = Date.now() + 2000;
		while (Date.now() < until && host.get(b)?.record.state !== "starting") {
			await new Promise(resolve => setTimeout(resolve, 5));
		}
		const result = await host.wait([b], "sess-1", undefined, 1);
		expect(result.status).toBe("waiting");
		expect(result.error).toContain("starting (waiting for a free worker slot)");
		expect(host.get(b)?.record.state).toBe("starting");
		expect(host.get(b)?.record.lastError).toBeUndefined();
		await host.cancel(b);
		await host.cancel(a);
	});

	test("cancel while waiting for a slot never spawns", async () => {
		const { host, cwd } = makeHost({
			maxWorkers: 1,
			extraEnv: { AGY_DELAY_MS: "400" },
		});
		const a = await startJob(host, cwd, { assignment: "hold slot" });
		const b = await startJob(host, cwd, { assignment: "should not run" });
		const until = Date.now() + 2000;
		while (Date.now() < until && !(host.get(b)?.record.state === "starting" && !host.get(b)?.proc)) {
			await new Promise(resolve => setTimeout(resolve, 5));
		}
		expect(host.get(b)?.record.state).toBe("starting");
		expect(host.get(b)?.proc).toBeUndefined();
		const cancelled = await host.cancel(b);
		expect(cancelled).toEqual({ ok: true });
		await host.wait([a], "sess-1");
		await new Promise(resolve => setTimeout(resolve, 80));
		expect(host.get(b)?.record.state).toBe("cancelled");
		expect(host.get(b)?.record.processNumber).toBe(0);
		expect(host.lastSpawn(b)).toBeUndefined();
	});

	test("token deltas from two turns are 30388 then 282", async () => {
		const { host, cwd } = makeHost();
		const id = await startJob(host, cwd);
		const first = await host.wait([id], "sess-1");
		expect(first.tokens?.total).toBe(30388);
		await host.send(id, "again");
		const second = await host.wait([id], "sess-1");
		expect(second.tokens?.total).toBe(282);
	});
});

describe("sandbox view", () => {
	test("cwd is writable; ssh, sibling repo, and toolchain writes are blocked", async () => {
		if (!hasBwrap) return;
		const cwd = scratch();
		const home = scratch();
		mkdirSync(join(home, ".ssh"), { recursive: true });
		writeFileSync(join(home, ".ssh", "id_test"), "secret\n");
		const sibling = join(home, "sibling-repo");
		mkdirSync(sibling);
		const toolchain = scratch();
		writeFileSync(join(toolchain, "keep"), "x\n");
		writeFileSync(join(cwd, ".agy-sandbox.json"), JSON.stringify({ toolchain: [toolchain] }));
		const { host } = makeHost({
			home,
			bwrapPath: REAL_BWRAP,
			extraEnv: {
				AGY_SCENARIO: "probe",
				AGY_TOOLCHAIN: toolchain,
				AGY_SIBLING: sibling,
			},
			extraRo: [AGY, toolchain],
		});
		const id = await startJob(host, cwd);
		const result = await host.wait([id], "sess-1");
		expect(result.response).toContain("cwd_writable=yes");
		expect(result.response).toContain("ssh=missing");
		expect(result.response).toContain("sibling=missing");
		expect(result.response).toContain("toolchain=readonly");
	});

	test("a review job cannot write in cwd; an implement job can", async () => {
		if (!hasBwrap) return;
		const keep = "keep-original\n";
		const cwdReview = scratch();
		const cwdImpl = scratch();
		writeFileSync(join(cwdReview, "keep.txt"), keep);
		writeFileSync(join(cwdImpl, "keep.txt"), keep);
		const { host: reviewHost } = makeHost({
			bwrapPath: REAL_BWRAP,
			extraEnv: { AGY_SCENARIO: "probe" },
			extraRo: [AGY],
		});
		const reviewId = await startJob(reviewHost, cwdReview, { mode: "review" });
		const reviewed = await reviewHost.wait([reviewId], "sess-1");
		expect(reviewed.response).toContain("cwd_writable=no");
		expect(readFileSync(join(cwdReview, "keep.txt"), "utf8")).toBe(keep);
		const { host: implHost } = makeHost({
			bwrapPath: REAL_BWRAP,
			extraEnv: { AGY_SCENARIO: "probe" },
			extraRo: [AGY],
		});
		const implId = await startJob(implHost, cwdImpl, { mode: "implement" });
		const implemented = await implHost.wait([implId], "sess-1");
		expect(implemented.response).toContain("cwd_writable=yes");
	});

	test("killing the parent kills fake agy and its child inside bwrap", async () => {
		if (!hasBwrap) return;
		const cwd = scratch();
		const home = scratch();
		const stateDir = scratch();
		mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
		const script = `
import { AgyHost } from ${JSON.stringify(join(import.meta.dir, "runner.ts"))};
const host = new AgyHost({
  stateDir: ${JSON.stringify(stateDir)},
  home: ${JSON.stringify(home)},
  agyPath: ${JSON.stringify(AGY)},
  bwrapPath: ${JSON.stringify(REAL_BWRAP)},
  extraRo: [${JSON.stringify(AGY)}],
  extraEnv: { AGY_SPAWN_CHILD: "1", AGY_DELAY_MS: "20000" },
});
const started = await host.start({
  family: "hydrogen",
  effort: "low",
  assignment: "stay",
  cwd: ${JSON.stringify(cwd)},
  mode: "implement",
  parentSessionId: "s",
});
if ("error" in started) throw new Error(started.error);
const deadline = Date.now() + 8000;
while (Date.now() < deadline) {
  if (host.get(started.id)?.proc) {
    console.log("ready " + process.pid);
    break;
  }
  await new Promise(r => setTimeout(r, 20));
}
await new Promise(() => {});
`;
		const child = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
		const decoder = new TextDecoder();
		let out = "";
		const reader = child.stdout.getReader();
		const readyDeadline = Date.now() + 4000;
		while (Date.now() < readyDeadline && !out.includes("ready")) {
			const chunk = await Promise.race([
				reader.read(),
				new Promise<{ done: boolean; value: Uint8Array | undefined }>(resolve =>
					setTimeout(() => resolve({ done: false, value: undefined }), 50),
				),
			]);
			if (chunk.done) break;
			if (chunk.value) out += decoder.decode(chunk.value);
		}
		expect(out).toContain("ready");
		const parentPid = Number(/ready\s+(\d+)/.exec(out)?.[1]);
		expect(parentPid).toBeGreaterThan(0);
		let tree: number[] = [];
		const treeDeadline = Date.now() + 2000;
		while (Date.now() < treeDeadline) {
			tree = descendants(parentPid);
			if (tree.length > 0 && sandboxNeedles(stateDir, parentPid).length > 0) break;
			await new Promise(resolve => setTimeout(resolve, 20)); // wait for bwrap to appear in /proc
		}
		expect(tree.length).toBeGreaterThan(0);
		expect(sandboxNeedles(stateDir, parentPid).length).toBeGreaterThan(0);
		child.kill("SIGKILL");
		await child.exited;
		const goneDeadline = Date.now() + 5000;
		while (Date.now() < goneDeadline && (tree.some(pid => alive(pid) && isSandboxProc(pid)) || sandboxNeedles(stateDir).length > 0)) {
			await new Promise(resolve => setTimeout(resolve, 20)); // wait for fifo close to exit ns pid 1
		}
		const sandboxStill = tree.filter(pid => alive(pid) && isSandboxProc(pid));
		expect(sandboxStill).toEqual([]);
		expect(sandboxNeedles(stateDir)).toEqual([]);
	}, 15_000);
});

function childrenOf(pid: number): number[] {
	try {
		return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
			.trim()
			.split(/\s+/)
			.filter(Boolean)
			.map(Number);
	} catch {
		return [];
	}
}

function descendants(pid: number): number[] {
	const found: number[] = [];
	const queue = [pid];
	while (queue.length > 0) {
		const current = queue.shift()!;
		for (const childPid of childrenOf(current)) {
			if (found.includes(childPid)) continue;
			found.push(childPid);
			queue.push(childPid);
		}
	}
	return found;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function isSandboxProc(pid: number): boolean {
	try {
		const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8");
		return cmd.includes("bwrap") || cmd.includes("agy") || cmd.includes("sleep");
	} catch {
		return false;
	}
}

function procsWithNeedle(needle: string): number[] {
	const found: number[] = [];
	for (const name of readdirSync("/proc")) {
		if (!/^[0-9]+$/.test(name)) continue;
		try {
			const cmd = readFileSync(`/proc/${name}/cmdline`, "utf8");
			if (cmd.includes(needle)) found.push(Number(name));
		} catch {
			/* gone */
		}
	}
	return found;
}

function sandboxNeedles(needle: string, exceptPid?: number): number[] {
	return procsWithNeedle(needle).filter(pid => pid !== exceptPid && isSandboxProc(pid));
}
