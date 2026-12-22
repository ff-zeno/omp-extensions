import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	effortFromEvent,
	familyFromModel,
	isUltraThirdPartyAllowanceError,
	jsonSchemaForAgy,
	recoverSubagentFailure,
	type RecoveryHost,
	type SubagentFailureRecoveryEvent,
	ULTRA_THIRD_PARTY_ALLOWANCE,
} from "./recovery";
import type { StartParams, TurnResult } from "./runner";

const ULTRA_ERROR =
	"[google-ai-ultra/gemini-4-neon] You've reached your monthly Google AI Ultra allowance in third-party apps. Every Gemini model on the plan shares it: use a Gemini API key (GEMINI_API_KEY), or keep working in Antigravity (https://antigravity.google/) on your weekly Google AI Ultra limits.";

function baseEvent(over: Partial<SubagentFailureRecoveryEvent> = {}): SubagentFailureRecoveryEvent {
	return {
		taskId: "Scout1",
		assignment: "review src/parser.ts",
		provider: "google-ai-ultra",
		model: "gemini-4-neon",
		effort: "medium",
		cwd: import.meta.dir,
		readOnly: true,
		isolated: false,
		planActive: false,
		error: ULTRA_ERROR,
		executedToolCount: 0,
		customTools: false,
		restrictToolNames: false,
		allowRestrictedExtensionTools: false,
		inheritedSecrets: false,
		perCallModel: false,
		offline: false,
		...over,
	};
}

function fakeHost(turn: Partial<TurnResult> = {}): RecoveryHost & {
	started: StartParams[];
	cancelled: string[];
	waited: { ids: string[] | undefined; sessionId: string }[];
} {
	const started: StartParams[] = [];
	const cancelled: string[] = [];
	const waited: { ids: string[] | undefined; sessionId: string }[] = [];
	return {
		started,
		cancelled,
		waited,
		async start(params) {
			started.push(params);
			return { id: "job-1" };
		},
		async wait(ids, sessionId) {
			waited.push({ ids, sessionId });
			return {
				jobId: "job-1",
				status: "done",
				response: "{\"ok\":true}",
				structuredOutput: { ok: true },
				...turn,
			};
		},
		async cancel(id) {
			cancelled.push(id);
			return { ok: true as const };
		},
	};
}

describe("agy ultra-cap recovery matching", () => {
	test("recognizes the third-party monthly allowance error", () => {
		expect(isUltraThirdPartyAllowanceError(ULTRA_ERROR)).toBe(true);
		expect(isUltraThirdPartyAllowanceError("rate limit")).toBe(false);
		expect(ULTRA_ERROR.includes(ULTRA_THIRD_PARTY_ALLOWANCE)).toBe(true);
	});

	test("maps gemini family and exact efforts", () => {
		expect(familyFromModel("gemini-helium")).toBe("helium");
		expect(familyFromModel("gemini-helium-medium")).toBe("helium");
		expect(familyFromModel("gemini-4-helium")).toBeUndefined();
		expect(familyFromModel("not-gemini-helium")).toBeUndefined();
		expect(familyFromModel("gemini-4-neon")).toBe("neon");
		expect(familyFromModel("gemini-4-neon-medium")).toBe("neon");
		expect(familyFromModel("not-gemini-4-neon")).toBeUndefined();
		expect(familyFromModel("gpt-5")).toBeUndefined();
		expect(effortFromEvent("high", "lo")).toBe("high");
		expect(effortFromEvent(undefined, "hi")).toBe("high");
		expect(effortFromEvent(undefined, "med")).toBe("medium");
		expect(effortFromEvent("xhigh")).toBe("xhigh");
		expect(effortFromEvent("max")).toBeUndefined();
		expect(effortFromEvent("minimal")).toBeUndefined();
		expect(effortFromEvent("off")).toBeUndefined();
	});

	test("omits null schema, declines missing or non-object type", () => {
		expect(jsonSchemaForAgy(undefined)).toEqual({});
		expect(jsonSchemaForAgy(null)).toEqual({});
		expect(jsonSchemaForAgy({ type: "object", properties: { ok: { type: "boolean" } } }).schema).toEqual({
			type: "object",
			properties: { ok: { type: "boolean" } },
		});
		expect(jsonSchemaForAgy({ properties: { ok: { type: "boolean" } } }).unsupported).toBe(true);
		expect(jsonSchemaForAgy({ type: "string" }).unsupported).toBe(true);
		expect(jsonSchemaForAgy("string").unsupported).toBe(true);
	});
});

describe("recoverSubagentFailure", () => {
	test("case: OMR-006: ultra cap with no tools reruns the same family and effort through agy", async () => {
		const host = fakeHost();
		const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
		const result = await recoverSubagentFailure(
			baseEvent({
				schema,
				context: "batch context",
				agentInstructions: "You may only read parser.ts",
				assignment: "return {ok:true}",
				thinkingLevel: "medium",
			}),
			host,
		);
		expect(result).toEqual({
			action: "recovered",
			data: { ok: true },
			output: "{\"ok\":true}",
		});
		expect(host.started).toHaveLength(1);
		expect(host.started[0]).toMatchObject({
			family: "neon",
			effort: "medium",
			mode: "review",
			silent: true,
			secrets: false,
			jsonSchema: schema,
			assignment:
				"return {ok:true}\n\nAgent instructions:\nYou may only read parser.ts\n\nContext:\nbatch context",
		});
		expect(host.started[0]?.assignment).toContain("Agent instructions:");
		expect(host.started[0]?.assignment).toContain("Context:\nbatch context");
	});

	test("case: OMR-006: preserves helium, neon, and carbon with each exact effort", async () => {
		const families = [
			["gemini-helium", "helium"],
			["gemini-4-neon", "neon"],
			["gemini-4-carbon", "carbon"],
		] as const;
		const efforts = ["low", "medium", "high", "xhigh"] as const;
		for (const [model, family] of families) {
			for (const effort of efforts) {
				const host = fakeHost();
				const result = await recoverSubagentFailure(
					baseEvent({ model, thinkingLevel: effort, effort: "medium" }),
					host,
				);
				if (family === "carbon" && effort === "xhigh") {
					expect(result).toBeUndefined();
					expect(host.started).toHaveLength(0);
					continue;
				}
				expect(result).toEqual({
					action: "recovered",
					data: { ok: true },
					output: "{\"ok\":true}",
				});
				expect(host.started).toHaveLength(1);
				expect(host.started[0]).toMatchObject({
					family,
					effort,
					silent: true,
					secrets: false,
				});
			}
		}
	});

	test("case: OMR-007: non-cap errors do not start agy", async () => {
		const host = fakeHost();
		expect(await recoverSubagentFailure(baseEvent({ error: "429 rate limit" }), host)).toBeUndefined();
		expect(host.started).toHaveLength(0);
	});

	test("case: OMR-007: same cap on a non-agy provider or non-Gemini model does not start agy", async () => {
		const provider = fakeHost();
		expect(await recoverSubagentFailure(baseEvent({ provider: "openai" }), provider)).toBeUndefined();
		expect(provider.started).toHaveLength(0);

		const model = fakeHost();
		expect(await recoverSubagentFailure(baseEvent({ model: "gpt-5" }), model)).toBeUndefined();
		expect(model.started).toHaveLength(0);

		const prefixed = fakeHost();
		expect(await recoverSubagentFailure(baseEvent({ model: "not-gemini-4-neon" }), prefixed)).toBeUndefined();
		expect(prefixed.started).toHaveLength(0);

		const legacyHelium = fakeHost();
		expect(await recoverSubagentFailure(baseEvent({ model: "gemini-4-helium" }), legacyHelium)).toBeUndefined();
		expect(legacyHelium.started).toHaveLength(0);
	});

	test("case: OMR-007: tools, permissions, abort, needs_input, and agy failure do not complete the task", async () => {
		const tools = fakeHost();
		expect(await recoverSubagentFailure(baseEvent({ executedToolCount: 1 }), tools)).toBeUndefined();
		expect(tools.started).toHaveLength(0);

		const custom = fakeHost();
		expect(await recoverSubagentFailure(baseEvent({ customTools: true }), custom)).toBeUndefined();

		const secrets = fakeHost();
		expect(await recoverSubagentFailure(baseEvent({ inheritedSecrets: true }), secrets)).toBeUndefined();

		const perCall = fakeHost();
		expect(await recoverSubagentFailure(baseEvent({ perCallModel: true }), perCall)).toBeUndefined();

		const offline = fakeHost();
		expect(await recoverSubagentFailure(baseEvent({ offline: true }), offline)).toBeUndefined();

		const restrictedExt = fakeHost();
		expect(await recoverSubagentFailure(baseEvent({ allowRestrictedExtensionTools: true }), restrictedExt)).toBeUndefined();
		expect(restrictedExt.started).toHaveLength(0);

		const restrictedTools = fakeHost();
		expect(
			await recoverSubagentFailure(
				baseEvent({ restrictToolNames: true, readOnly: false, planActive: false }),
				restrictedTools,
			),
		).toBeUndefined();
		expect(restrictedTools.started).toHaveLength(0);

		const max = fakeHost();
		expect(await recoverSubagentFailure(baseEvent({ thinkingLevel: "max", effort: "hi" }), max)).toBeUndefined();
		expect(max.started).toHaveLength(0);

		const schema = fakeHost();
		expect(await recoverSubagentFailure(baseEvent({ schema: { properties: { ok: { type: "boolean" } } } }), schema)).toBeUndefined();

		const isolated = fakeHost();
		expect(
			await recoverSubagentFailure(
				baseEvent({ isolated: true, cwd: join(import.meta.dir, "missing-isolation-cwd") }),
				isolated,
			),
		).toBeUndefined();
		expect(isolated.started).toHaveLength(0);

		const failed = fakeHost({ status: "failed", error: "agy quota for neon is exhausted", structuredOutput: undefined });
		expect(await recoverSubagentFailure(baseEvent(), failed)).toEqual({
			action: "terminal",
			error: "agy quota for neon is exhausted",
		});
		expect(failed.cancelled).toEqual(["job-1"]);

		const needsInput = fakeHost({ status: "needs_input", question: "which file?", structuredOutput: { ok: true } });
		expect(await recoverSubagentFailure(baseEvent(), needsInput)).toEqual({
			action: "terminal",
			error: "agy recovery needs input; original task not completed: which file?",
		});
		expect(needsInput.cancelled).toEqual(["job-1"]);

		const aborting = fakeHost();
		const ac = new AbortController();
		ac.abort();
		expect(await recoverSubagentFailure(baseEvent({ abortSignal: ac.signal }), aborting)).toEqual({
			action: "terminal",
			error: "agy recovery cancelled",
		});
		expect(aborting.started).toHaveLength(0);
		expect(aborting.cancelled).toHaveLength(0);
	});

	test("does not recover when wait returns done after abort", async () => {
		const ac = new AbortController();
		const started: StartParams[] = [];
		const cancelled: string[] = [];
		const host: RecoveryHost & { started: StartParams[]; cancelled: string[] } = {
			started,
			cancelled,
			async start(params) {
				started.push(params);
				return { id: "job-1" };
			},
			async wait() {
				ac.abort();
				return {
					jobId: "job-1",
					status: "done",
					response: "{\"ok\":true}",
					structuredOutput: { ok: true },
				};
			},
			async cancel(id) {
				cancelled.push(id);
				return { ok: true as const };
			},
		};
		expect(await recoverSubagentFailure(baseEvent({ abortSignal: ac.signal }), host)).toEqual({
			action: "terminal",
			error: "agy recovery cancelled",
		});
		expect(started).toHaveLength(1);
		expect(cancelled).toEqual(["job-1"]);
	});

	test("uses implement only when the child is allowed to edit", async () => {
		const host = fakeHost();
		await recoverSubagentFailure(baseEvent({ readOnly: false, planActive: false }), host);
		expect(host.started[0]?.mode).toBe("implement");
		const review = fakeHost();
		await recoverSubagentFailure(baseEvent({ readOnly: false, planActive: true }), review);
		expect(review.started[0]?.mode).toBe("review");
		const restrictedPlan = fakeHost();
		const result = await recoverSubagentFailure(
			baseEvent({ restrictToolNames: true, readOnly: false, planActive: true }),
			restrictedPlan,
		);
		expect(result).toEqual({
			action: "recovered",
			data: { ok: true },
			output: "{\"ok\":true}",
		});
		expect(restrictedPlan.started).toHaveLength(1);
		expect(restrictedPlan.started[0]?.mode).toBe("review");
	});

	test("omits jsonSchema when the event has none", async () => {
		const host = fakeHost();
		await recoverSubagentFailure(baseEvent(), host);
		expect(host.started[0] && "jsonSchema" in host.started[0]).toBe(false);
	});

	test("case: OMR-006: isolated existing cwd keeps the original assignment and waits the same parent job", async () => {
		const host = fakeHost();
		const result = await recoverSubagentFailure(baseEvent({ isolated: true, cwd: import.meta.dir }), host);
		expect(result?.action).toBe("recovered");
		expect(host.started).toHaveLength(1);
		expect(host.started[0]?.assignment).toBe("review src/parser.ts");
		expect(host.started[0]?.parentSessionId).toBeTruthy();
		expect(host.waited).toHaveLength(1);
		expect(host.waited[0]?.ids).toEqual(["job-1"]);
		expect(host.waited[0]?.sessionId).toBe(host.started[0]?.parentSessionId);
	});

	test("case: OMR-007: start error is terminal and does not wait", async () => {
		const host = fakeHost();
		host.start = async params => {
			host.started.push(params);
			return { error: "agy unavailable" };
		};
		const result = await recoverSubagentFailure(baseEvent(), host);
		expect(result?.action).toBe("terminal");
		expect(host.started).toHaveLength(1);
		expect(host.waited).toHaveLength(0);
		expect(host.cancelled).toHaveLength(0);
	});

	test("case: OMR-007: wait throw cancels and stays terminal", async () => {
		const host = fakeHost();
		host.wait = async (ids, sessionId) => {
			host.waited.push({ ids, sessionId });
			throw new Error("wait failed");
		};
		const result = await recoverSubagentFailure(baseEvent(), host);
		expect(result?.action).toBe("terminal");
		expect(host.started).toHaveLength(1);
		expect(host.waited).toHaveLength(1);
		expect(host.cancelled).toEqual(["job-1"]);
	});

	test("case: OMR-007: abort during start cancels without waiting", async () => {
		const ac = new AbortController();
		const host = fakeHost();
		host.start = async params => {
			host.started.push(params);
			ac.abort();
			return { id: "job-1" };
		};
		const result = await recoverSubagentFailure(baseEvent({ abortSignal: ac.signal }), host);
		expect(result?.action).toBe("terminal");
		expect(host.started).toHaveLength(1);
		expect(host.cancelled).toEqual(["job-1"]);
		expect(host.waited).toHaveLength(0);
	});

	test("case: OMR-007: abort during pending wait cancels before wait settles", async () => {
		const ac = new AbortController();
		const started: StartParams[] = [];
		const cancelled: string[] = [];
		const waited: { ids: string[] | undefined; sessionId: string }[] = [];
		let markWaiting: () => void = () => {};
		let releaseWait: (turn: TurnResult) => void = () => {};
		const waiting = new Promise<void>(resolve => {
			markWaiting = resolve;
		});
		const waitResult = new Promise<TurnResult>(resolve => {
			releaseWait = resolve;
		});
		const host: RecoveryHost = {
			async start(params) {
				started.push(params);
				return { id: "job-1" };
			},
			async wait(ids, sessionId) {
				waited.push({ ids, sessionId });
				markWaiting();
				return waitResult;
			},
			async cancel(id) {
				cancelled.push(id);
				return { ok: true as const };
			},
		};
		const pending = recoverSubagentFailure(baseEvent({ abortSignal: ac.signal }), host);
		await waiting;
		expect(cancelled).toHaveLength(0);
		ac.abort();
		await Promise.resolve();
		expect(cancelled).toEqual(["job-1"]);
		releaseWait({
			jobId: "job-1",
			status: "done",
			response: "{\"ok\":true}",
			structuredOutput: { ok: true },
		});
		const result = await pending;
		expect(result?.action).toBe("terminal");
		expect(waited).toHaveLength(1);
	});

	test("case: OMR-007: cancelling the parent after delivery cannot cancel the completed job", async () => {
		const ac = new AbortController();
		const host = fakeHost();
		const result = await recoverSubagentFailure(baseEvent({ abortSignal: ac.signal }), host);
		expect(result?.action).toBe("recovered");
		ac.abort();
		expect(host.cancelled).toEqual([]);
	});

	test("case: OMR-007: a cancelled job cannot supply a successful result", async () => {
		for (const error of [undefined, "worker stopped by operator"]) {
			const host = fakeHost({ status: "cancelled", error });
			const result = await recoverSubagentFailure(baseEvent(), host);
			expect(result?.action).toBe("terminal");
			if (result?.action === "terminal") {
				if (error) expect(result.error).toContain(error);
				else expect(result.error).toMatch(/cancel/i);
			}
			expect(host.cancelled).toEqual(["job-1"]);
		}
	});

	test("case: OMR-007: unavailable host, unsupported schema, and unknown effort do not start agy", async () => {
		expect(await recoverSubagentFailure(baseEvent(), undefined)).toBeUndefined();

		const unsupported = fakeHost();
		expect(
			await recoverSubagentFailure(
				baseEvent({ schemaUnsupported: true, schema: { type: "object", properties: { ok: { type: "boolean" } } } }),
				unsupported,
			),
		).toBeUndefined();
		expect(unsupported.started).toHaveLength(0);

		const unknown = fakeHost();
		expect(await recoverSubagentFailure(baseEvent({ thinkingLevel: "unknown" }), unknown)).toBeUndefined();
		expect(await recoverSubagentFailure(baseEvent({ effort: "unknown" }), unknown)).toBeUndefined();
		expect(unknown.started).toHaveLength(0);

		const sessionLo = fakeHost();
		expect(await recoverSubagentFailure(baseEvent({ thinkingLevel: "lo" }), sessionLo)).toBeUndefined();
		expect(sessionLo.started).toHaveLength(0);

		const legacyLo = fakeHost();
		const recovered = await recoverSubagentFailure(baseEvent({ thinkingLevel: "", effort: "lo" }), legacyLo);
		expect(recovered?.action).toBe("recovered");
		expect(legacyLo.started[0]?.effort).toBe("low");
	});
});
