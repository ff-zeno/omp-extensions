import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
	familyExhausted,
	parseUsageStdout,
	readUsageFile,
	recordStart,
	recordTurnLedger,
	refreshUsage,
	usedFractionOf,
	type UsageReport,
} from "./usage";

const fixture = readFileSync(join(import.meta.dir, "fixtures/usage.txt"), "utf8");

describe("usage parse", () => {
	test("fixtures parse into UsageReport; drop no-amount; keep exhausted without reset", async () => {
		const reports = parseUsageStdout(fixture, Date.parse("2026-12-01T00:00:00Z"));
		expect(reports).toHaveLength(1);
		expect(reports[0]!.limits).toHaveLength(4);
		const geminiWeekly = reports[0]!.limits.find(limit => limit.id === "gemini-models-weekly");
		expect(geminiWeekly?.amount.usedFraction).toBeCloseTo(0.01);
		expect(geminiWeekly?.amount.remainingFraction).toBeCloseTo(0.99);
		expect(geminiWeekly?.window?.resetsAt).toBe(Date.parse("2026-12-08T06:06:40Z"));
		expect(geminiWeekly?.scope.shared).toBe(true);
		expect(geminiWeekly?.scope.modelId).toBeUndefined();
		const claudeFive = reports[0]!.limits.find(limit => limit.id === "claude-and-gpt-models-five-hour");
		expect(claudeFive?.amount.usedFraction).toBe(0);
		expect(claudeFive?.window?.resetsAt).toBeUndefined();
		expect(familyExhausted(reports, "hydrogen")).toBe(false);
		expect(familyExhausted(reports, "neon")).toBe(false);
	});

	test("family exhausted when a matching limit is used up", () => {
		const reports: UsageReport[] = [
			{
				provider: "agy",
				fetchedAt: 1,
				limits: [
					{
						id: "h",
						label: "hydrogen",
						scope: { provider: "agy", modelId: "hydrogen" },
						amount: { usedFraction: 1, unit: "percent" },
						status: "exhausted",
					},
				],
			},
		];
		expect(familyExhausted(reports, "hydrogen")).toBe(true);
		expect(familyExhausted(reports, "neon")).toBe(false);
	});

	test("a used-up Gemini pool exhausts every Gemini family", () => {
		const reports = parseUsageStdout("Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-08T06:06:40Z");
		expect(familyExhausted(reports, "hydrogen")).toBe(true);
		expect(familyExhausted(reports, "neon")).toBe(true);
		expect(familyExhausted(reports, "carbon")).toBe(true);
	});
});

describe("usage ledger", () => {
	test("two turns record deltas; replay writes nothing; concurrent writers keep both", async () => {
		const stateDir = mkdtempSync(join(tmpdir(), "agy-usage-"));
		const first = {
			jobId: "j1",
			processNumber: 1,
			turnNumber: 1,
			input: 30384,
			output: 4,
			thinking: 0,
			cacheRead: 0,
			total: 30388,
		};
		const second = { ...first, turnNumber: 2, total: 282 };
		expect(await recordTurnLedger(stateDir, first)).toBe(true);
		expect(await recordTurnLedger(stateDir, second)).toBe(true);
		expect(await recordTurnLedger(stateDir, first)).toBe(false);
		const extraA = { ...first, jobId: "j2", turnNumber: 1, total: 11 };
		const extraB = { ...first, jobId: "j3", turnNumber: 1, total: 22 };
		const [a, b] = await Promise.all([recordTurnLedger(stateDir, extraA), recordTurnLedger(stateDir, extraB)]);
		expect(a).toBe(true);
		expect(b).toBe(true);
	});
});

describe("usage reader", () => {
	test("stale reading triggers a new call; two sessions share one agy process", async () => {
		const stateDir = mkdtempSync(join(tmpdir(), "agy-read-"));
		let calls = 0;
		const runner = async () => {
			calls += 1;
			await new Promise(resolve => setTimeout(resolve, 40));
			return { stdout: fixture, stderr: "", code: 0 };
		};
		let now = 1_000;
		const opts = { stateDir, runner, agyPath: "agy", now: () => now };
		const [one, two] = await Promise.all([refreshUsage(opts), refreshUsage(opts)]);
		expect(calls).toBe(1);
		expect(one[0]?.limits.length).toBeGreaterThan(0);
		expect(two[0]?.limits.length).toBe(one[0]?.limits.length);
		now = 1_000 + 11 * 60 * 1000;
		await refreshUsage(opts);
		expect(calls).toBe(2);
	});

	test("refresh keeps ledger rows written during the usage call", async () => {
		const stateDir = mkdtempSync(join(tmpdir(), "agy-refresh-"));
		await recordTurnLedger(stateDir, {
			jobId: "j1",
			processNumber: 1,
			turnNumber: 1,
			input: 1,
			output: 0,
			thinking: 0,
			cacheRead: 0,
			total: 1,
		});
		let release!: () => void;
		const gate = new Promise<void>(resolve => {
			release = resolve;
		});
		const runner = async () => {
			await gate;
			return { stdout: fixture, stderr: "", code: 0 };
		};
		const pending = refreshUsage({ stateDir, runner, agyPath: "agy", now: () => 1_000 });
		await recordTurnLedger(stateDir, {
			jobId: "j2",
			processNumber: 1,
			turnNumber: 1,
			input: 2,
			output: 0,
			thinking: 0,
			cacheRead: 0,
			total: 2,
		});
		release();
		await pending;
		const file = readUsageFile(stateDir);
		expect(file.ledger.map(row => row.jobId).sort()).toEqual(["j1", "j2"]);
	});

	test("two processes cannot exceed the hourly start cap", async () => {
		const stateDir = mkdtempSync(join(tmpdir(), "agy-hourly-"));
		writeFileSync(
			join(stateDir, "usage.json"),
			JSON.stringify({ reports: [], ledger: [], starts: Array.from({ length: 11 }, () => 1_000_000) }),
		);
		const script = `
import { recordStart } from ${JSON.stringify(join(import.meta.dir, "usage.ts"))};
const result = await recordStart(${JSON.stringify(stateDir)}, 1_000_000, 12);
console.log(JSON.stringify(result));
`;
		const run = () => Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "ignore" });
		const a = run();
		const b = run();
		const [outA, outB] = await Promise.all([new Response(a.stdout).text(), new Response(b.stdout).text()]);
		await Promise.all([a.exited, b.exited]);
		const parsed = [JSON.parse(outA), JSON.parse(outB)];
		expect(parsed.filter(row => row.error).length).toBe(1);
		expect(parsed.filter(row => row.starts).length).toBe(1);
		expect(readUsageFile(stateDir).starts).toHaveLength(12);
	});
});
