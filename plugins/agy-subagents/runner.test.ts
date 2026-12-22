import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { describe, expect, test } from "bun:test";
import { AgyHost, buildAgyWorkerGuardrail, type HostOptions, type TurnResult } from "./runner";
import { envNamesAllowed, flagsAllowed } from "./safety";

const AGY = join(import.meta.dir, "fixtures/agy");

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
		idleTimeoutMs: 30_000,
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
	over: { assignment?: string; mode?: "implement" | "review"; secrets?: boolean; jsonSchema?: unknown; silent?: boolean } = {},
): Promise<string> {
	const started = await host.start({
		family: "helium",
		effort: "low",
		assignment: over.assignment ?? "do the work",
		cwd,
		mode: over.mode ?? "implement",
		parentSessionId: "sess-1",
		secrets: over.secrets,
		silent: over.silent,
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

	test("an ordinary wait cannot steal task output, and a follow-up reaches the parent", async () => {
		const { host, cwd } = makeHost();
		const id = await startJob(host, cwd, { silent: true });
		expect((await host.wait(undefined, "sess-1")).status).toBe("failed");
		expect((await host.wait([id], "sess-1", undefined, undefined, true)).response).toContain("turn 1");
		await host.send(id, "follow");
		expect((await host.wait([id], "sess-1")).response).toContain("turn 2");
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
});
const started = await host.start({
  family: "helium",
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

	test("two busy workers in another process do not block a new job", async () => {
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
  extraEnv: { AGY_DELAY_MS: "20000" },
});
async function go(assignment) {
  const started = await host.start({
    family: "helium",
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
try {
  if (!host.get(a)?.proc || !host.get(b)?.proc) throw Error("workers did not start");
  writeFileSync(${JSON.stringify(readyFile)}, "holding");
  await Bun.stdin.text();
} finally {
  await Promise.all([host.cancel(a), host.cancel(b)]);
}
`;
		const child = Bun.spawn(["bun", "-e", holder], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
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
				extraEnv: { AGY_DELAY_MS: "50" },
			});
			const started = await waiter.start({
				family: "helium",
				effort: "low",
				assignment: "waiter",
				cwd,
				mode: "implement",
				parentSessionId: "sess-1",
			});
			if ("error" in started) throw new Error(started.error);
			const result = await waiter.wait([started.id], "sess-1", undefined, 3);
			await waiter.cancel(started.id);
			expect(result.status).toBe("done");
		} finally {
			child.stdin.end();
			expect(await child.exited).toBe(0);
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
				family: "helium",
				effort: "low",
				model: "gemini-helium-low",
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
				family: "helium",
				effort: "low",
				model: "gemini-helium-low",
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
				family: "helium",
				effort: "low",
				model: "gemini-helium-low",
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
			readOwner: pid => owners.get(pid),
		});
		const failed = loaded.reap();
		expect(loaded.get("agy-live")?.record.state).toBe("idle");
		expect(failed.sort()).toEqual(["agy-dead", "agy-recycled"]);
		expect(loaded.get("agy-dead")?.record.state).toBe("failed");
		expect(loaded.get("agy-recycled")?.record.state).toBe("failed");
	});

	test("spawn argv uses sandbox settings and never skip-permissions", async () => {
		const argvFile = join(scratch(), "argv");
		const { host, cwd, home, stateDir } = makeHost({
			extraEnv: { AGY_ARGV_FILE: argvFile },
		});
		mkdirSync(join(home, ".ssh"), { recursive: true });
		writeFileSync(join(home, ".ssh", "id_test"), "secret\n");
		const id = await startJob(host, cwd, { jsonSchema: { type: "object" } });
		await host.wait([id], "sess-1");
		const spawn = host.lastSpawn(id);
		expect(spawn).toBeDefined();
		expect(spawn!.argv[0]).toBe(AGY);
		const agyArgs = spawn!.argv.slice(1);
		expect(flagsAllowed(agyArgs)).toBe(true);
		expect(agyArgs.includes("--sandbox")).toBe(true);
		expect(agyArgs.includes("--settings")).toBe(true);
		expect(agyArgs.includes("--json-schema")).toBe(true);
		expect(agyArgs.includes("--dangerously-skip-permissions")).toBe(false);
		expect(agyArgs.includes("--mode")).toBe(false);
		expect(agyArgs.includes("gemini-helium-low")).toBe(true);
		expect(envNamesAllowed(spawn!.env)).toBe(true);
		expect(spawn!.env.npm_config_cache).toContain(id);
		const settingsPath = agyArgs[agyArgs.indexOf("--settings") + 1]!;
		expect(settingsPath.startsWith(join(stateDir, "jobs", id))).toBe(true);
		const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
			permissions: { deny: string[]; allow: string[] };
		};
		expect(settings.permissions.deny).toContain("command(git -C)");
		expect(settings.permissions.deny).toContain(`read_file(${join(home, ".ssh")})`);
		expect(settings.permissions.allow).toContain("read_url(*)");

		const reviewId = await startJob(host, cwd, { mode: "review" });
		await host.wait([reviewId], "sess-1");
		const reviewArgv = host.lastSpawn(reviewId)?.argv ?? [];
		expect(reviewArgv.includes("--mode")).toBe(true);
		expect(reviewArgv[reviewArgv.indexOf("--mode") + 1]).toBe("plan");
		const reviewSettings = JSON.parse(
			readFileSync(reviewArgv[reviewArgv.indexOf("--settings") + 1]!, "utf8"),
		) as { permissions: { deny: string[] } };
		expect(reviewSettings.permissions.deny).toContain("write_file(*)");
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
			family: "helium",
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



	test("a full legacy hour does not block three simultaneous workers", async () => {
		const now = Date.now();
		const { host, cwd, stateDir } = makeHost({ now: () => now });
		writeFileSync(join(stateDir, "usage.json"), JSON.stringify({ reports: [], ledger: [], starts: Array(12).fill(now) }));
		const ids: string[] = [];
		try {
			for (const family of ["neon", "helium", "carbon"] as const) {
				const job = await host.start({
					family, effort: "medium", assignment: "SLOW haiku", cwd, mode: "review", parentSessionId: "sess-1",
				});
				if ("error" in job) throw new Error(job.error);
				ids.push(job.id);
			}
			expect(ids.map(id => host.get(id)?.record.state)).toEqual(["running", "running", "running"]);
			const results = await Promise.all(ids.map(id => host.wait([id], "sess-1", undefined, 3)));
			expect(results.map(result => result.status)).toEqual(["done", "done", "done"]);
		} finally {
			await Promise.all(ids.map(id => host.cancel(id)));
		}
	});

	test("a provider-reported exhausted Gemini allowance still prevents launch", async () => {
		const { host, cwd } = makeHost({
			usageRunner: async () => ({ code: 0, stderr: "", stdout: "Gemini Models\tWeekly Limit Remaining\t0%\n" }),
		});
		const result = await host.start({
			family: "neon", effort: "medium", assignment: "haiku", cwd, mode: "review", parentSessionId: "sess-1",
		});
		expect(result).toMatchObject({ error: expect.stringContaining("quota") });
	});

	test("an idle worker can resume alongside other jobs", async () => {
		const { host, cwd } = makeHost({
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
		await host.send(a, "continue");
		expect((await host.wait([a], "sess-1")).response).toContain("turn 2");
		await Promise.all([a, b, c].map(id => host.cancel(id)));
	});

	test("a wait timeout leaves the running job available for a later wait", async () => {
		const { host, cwd } = makeHost();
		const id = await startJob(host, cwd, { assignment: "SLOW job" });
		try {
			const result = await host.wait([id], "sess-1", undefined, 0.01);
			expect(result.status).toBe("waiting");
			expect(result.error).toBe("running");
			expect((await host.wait([id], "sess-1")).status).toBe("done");
		} finally {
			await host.cancel(id);
		}
	});

	test("cancelling during asynchronous launch preparation prevents the process starting", async () => {
		const ready = Promise.withResolvers<void>();
		const { host, cwd } = makeHost({
			secretsCommand: "fake-secrets",
			commandRunner: async () => {
				await ready.promise;
				return { stdout: "{}", stderr: "", code: 0 };
			},
		});
		writeFileSync(join(cwd, "secretspec.toml"), `[secrets.TEST_NAME]\n`);
		const id = await startJob(host, cwd, { secrets: true });
		await host.cancel(id);
		ready.resolve();
		// Let the pending launch finish processing the resolved secrets command.
		await setImmediate();
		expect(host.get(id)?.record.state).toBe("cancelled");
		expect(host.lastSpawn(id)).toBeUndefined();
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

describe("agy sandbox runner", () => {
	test("cancel kills the worker process group including its child", async () => {
		const childPidFile = join(scratch(), "child.pid");
		const { host, cwd } = makeHost({
			extraEnv: {
				AGY_SPAWN_CHILD: "1",
				AGY_CHILD_PID_FILE: childPidFile,
				AGY_DELAY_MS: "20000",
			},
		});
		const id = await startJob(host, cwd);
		const readyDeadline = Date.now() + 4000;
		while (!existsSync(childPidFile) && Date.now() < readyDeadline) {
			await new Promise(resolve => setTimeout(resolve, 20));
		}
		expect(existsSync(childPidFile)).toBe(true);
		const childPid = Number(readFileSync(childPidFile, "utf8").trim());
		expect(childPid).toBeGreaterThan(0);
		process.kill(childPid, 0);
		await host.cancel(id);
		const goneDeadline = Date.now() + 5000;
		let gone = false;
		while (Date.now() < goneDeadline) {
			try {
				process.kill(childPid, 0);
			} catch {
				gone = true;
				break;
			}
			await new Promise(resolve => setTimeout(resolve, 20));
		}
		expect(gone).toBe(true);
		expect(host.get(id)?.proc).toBeUndefined();
	}, 15_000);

	test("TOOL_ERROR deny events appear as refused lines on the turn", async () => {
		const { host, cwd } = makeHost({ extraEnv: { AGY_SCENARIO: "deny" } });
		const id = await startJob(host, cwd);
		const result = await host.wait([id], "sess-1");
		expect(result.response).toContain("refused: command(git commit --allow-empty -m probe)");
		expect(result.response).toContain("refused: write_file()");
	});

	test("worker prompt includes flat execution guard and host heavy.sh rule unless in FSR_VM", () => {
		const hostGuard = buildAgyWorkerGuardrail({});
		expect(hostGuard).toContain("invoke_subagent");
		expect(hostGuard).toContain("swarm");
		expect(hostGuard).toContain("~/.omp/agent/_harness/heavy.sh");

		const vmGuard = buildAgyWorkerGuardrail({ FSR_VM: "1" });
		expect(vmGuard).toContain("invoke_subagent");
		expect(vmGuard).not.toContain("heavy.sh");
	});
});

