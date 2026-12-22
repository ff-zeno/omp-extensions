import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, mock, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

// Bun shares module mocks with the routing plugin when both suites run in one process.
const stockApi = {
	SUBAGENT_EXECUTION_API_VERSION: undefined,
	getSupportedEfforts: (model: { thinking: { efforts: string[] } }) => model.thinking.efforts,
};
mock.module("@oh-my-pi/pi-coding-agent", () => stockApi);

mock.module("@oh-my-pi/pi-tui", () => ({
	jsx(type: string, props: Record<string, unknown> = {}) {
		const kids = props.children;
		return {
			kind: type,
			props: () => {
				const { children: _children, ...rest } = props;
				return rest;
			},
			children: () => {
				if (kids == null) return [];
				return (Array.isArray(kids) ? kids : [kids]).flat().filter(child => child != null && child !== false);
			},
		};
	},
}));

const { register, resetHost, getHost, openInTerminal, terminalArgv } = await import("./index");


type Tool = {
	name: string;
	defaultInactive?: boolean;
	loadMode?: string;
	execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
	renderCall?: (args: unknown, options: unknown, theme: unknown) => unknown;
	renderResult?: (result: unknown, options: unknown, theme: unknown) => unknown;
};

type NodeLike = {
	kind?: string;
	props?: (() => Record<string, unknown>) | Record<string, unknown>;
	children?: (() => unknown[]) | unknown[];
};

function propsOf(node: NodeLike): Record<string, unknown> {
	return typeof node.props === "function" ? node.props() : (node.props ?? {});
}

function childrenOf(node: NodeLike): unknown[] {
	if (typeof node.children === "function") return [...node.children()];
	if (Array.isArray(node.children)) return node.children;
	const kids = propsOf(node).children;
	if (kids == null) return [];
	return Array.isArray(kids) ? kids : [kids];
}

function dump(node: unknown): { text: string; md: string; styles: string[] } {
	const texts: string[] = [];
	const md: string[] = [];
	const styles: string[] = [];
	const walk = (value: unknown): void => {
		if (value == null || value === false) return;
		if (Array.isArray(value)) {
			for (const child of value) walk(child);
			return;
		}
		if (typeof value !== "object") return;
		const n = value as NodeLike;
		const kind = n.kind ?? "";
		const p = propsOf(n);
		if (kind === "spinner") texts.push("spinner");
		if (kind === "md") md.push(String(p.text ?? ""));
		if (kind === "text") {
			const spans = (p.spans as Array<{ t?: string; s?: string }> | undefined) ?? [];
			texts.push(spans.map(span => span.t ?? "").join("") || String(p.text ?? ""));
			for (const span of spans) if (span.s) styles.push(span.s);
		}
		for (const child of childrenOf(n)) walk(child);
	};
	walk(node);
	return { text: texts.join("\n"), md: md.join("\n"), styles };
}

function fakeZod() {
	const optional = () => ({});
	return {
		string: () => ({ optional }),
		boolean: () => ({ optional }),
		number: () => ({ optional }),
		any: () => ({ optional }),
		array: () => ({ optional }),
		enum: () => ({}),
		object: (shape: unknown) => shape,
	};
}

function mockPi(): {
	pi: ExtensionAPI;
	tools: Map<string, Tool>;
	active: string[];
	hooks: Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void> | void>;
} {
	const tools = new Map<string, Tool>();
	const hooks = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void> | void>();
	let active: string[] = [];
	const pi = {
		zod: fakeZod(),
		registerTool(tool: Tool) {
			tools.set(tool.name, tool);
		},
		registerCommand() {},
		on(name: string, handler: (event: unknown, ctx: ExtensionContext) => void) {
			hooks.set(name, handler);
		},
		getActiveTools() {
			return active;
		},
		async setActiveTools(names: string[]) {
			active = names;
		},
		sendMessage() {},
	} as unknown as ExtensionAPI;
	return { pi, tools, get active() { return active; }, hooks };
}

function ctx(over: {
	kind?: "main" | "subagent";
	programmatic?: boolean;
	plan?: "inactive" | "active" | "paused";
} = {}): ExtensionContext {
	return {
		cwd: process.cwd(),
		hasUI: false,
		agent: { kind: over.kind ?? "main", id: "a", name: "main", depth: 0 },
		programmatic: over.programmatic === true,
		sessionManager: {
			getSessionId: () => "sess-1",
			getSessionName: () => "main",
			getSessionFile: () => "/tmp/s.jsonl",
		},
		sessionModes: {
			getState: () => ({
				plan: { status: over.plan ?? "inactive" },
				vibe: { status: "inactive" },
				goal: { status: "inactive" },
				loop: { status: "inactive" },
			}),
			set: async () => ({ ok: true, changed: false, state: { plan: { status: "inactive" } } }),
		},
	} as unknown as ExtensionContext;
}
describe("agy tools activation", () => {
	test("case: OHA-005: native tasks own Gemini launches and results without standalone tools or inline messages", async () => {
		mock.module("@oh-my-pi/pi-coding-agent", () => ({ ...stockApi, SUBAGENT_EXECUTION_API_VERSION: 1 }));
		resetHost();
		const { pi, tools, hooks } = mockPi();
		const messages: unknown[] = [];
		pi.sendMessage = message => { messages.push(message); };
		await pi.setActiveTools(["task", "wait"]);
		const stateDir = mkdtempSync(join(tmpdir(), "agy-idx-"));
		const host = register(pi, {
			stateDir,
			home: mkdtempSync(join(tmpdir(), "agy-home-")),
			agyPath: join(import.meta.dir, "fixtures/agy"),
			usageRunner: async () => ({ stdout: "Gemini Models\tWeekly Limit Remaining\t99%\n", stderr: "", code: 0 }),
		});
		const jobs: string[] = [];
		const activity: string[] = [];
		try {
			await hooks.get("session_start")?.({}, ctx());
			expect(pi.getActiveTools()).toEqual(["task", "wait"]);
			expect([...tools.keys()].filter(name => name.startsWith("agy_"))).toEqual([]);
			const execute = hooks.get("execute_subagent")!;
			const results = await Promise.all(["neon", "helium", "carbon"].map(name => execute({
				taskId: name, provider: "agy", model: name === "helium" ? "gemini-helium" : `gemini-4-${name}`, thinkingLevel: "low",
				assignment: "Return one haiku.", cwd: stateDir, readOnly: true, executedToolCount: 0,
				onStarted: (id: string) => jobs.push(id),
				onToolActivity: (step: { tool: string; status: string }) => activity.push(`${name}:${step.tool}:${step.status}`),
			}, ctx())));
			expect(jobs.map(id => host.get(id)?.record.family).sort()).toEqual(["carbon", "helium", "neon"]);
			// case: OHA-006: even a tool that finishes in one update belongs to its own worker.
			expect(activity.sort()).toEqual(["carbon:run_command:done", "helium:run_command:done", "neon:run_command:done"]);
			for (const result of results) {
				expect(result).toMatchObject({ action: "recovered", output: expect.stringContaining("ok turn 1") });
			}
			expect(messages).toEqual([]);
			const usage = JSON.parse(readFileSync(join(stateDir, "usage.json"), "utf8"));
			expect(usage.reports[0].limits[0].amount.remainingFraction).toBe(0.99);
		} finally {
			mock.module("@oh-my-pi/pi-coding-agent", () => stockApi);
			await Promise.all(jobs.map(id => host.cancel(id)));
			resetHost();
		}
	});

	test("stock OMP activates standalone tools only for the main session", async () => {
		resetHost();
		const { pi, tools, hooks } = mockPi();
		register(pi, {
			stateDir: mkdtempSync(join(tmpdir(), "agy-idx-")),
			home: mkdtempSync(join(tmpdir(), "agy-home-")),
		});
		expect([...tools.keys()].sort()).toEqual(["agy_cancel", "agy_send", "agy_start", "agy_status", "agy_wait"]);
		for (const tool of tools.values()) {
			expect(tool.defaultInactive).toBe(true);
			expect(tool.loadMode).toBe("essential");
		}
		await hooks.get("session_start")?.({}, ctx({ kind: "subagent" }));
		expect(pi.getActiveTools()).toEqual([]);
		await hooks.get("session_start")?.({}, ctx({ kind: "main" }));
		expect(pi.getActiveTools()).toEqual(expect.arrayContaining(["agy_start", "agy_wait"]));
	});

	test("execute refuses subagent, programmatic, and plan-mode implement", async () => {
		resetHost();
		const { pi, tools } = mockPi();
		register(pi, {
			stateDir: mkdtempSync(join(tmpdir(), "agy-idx-")),
			home: mkdtempSync(join(tmpdir(), "agy-home-")),
		});
		const start = tools.get("agy_start")!;
		const sub = await start.execute("1", { model: "helium", effort: "low", assignment: "x", mode: "implement" }, undefined, undefined, ctx({ kind: "subagent" }));
		expect(sub.isError).toBe(true);
		expect(sub.content[0]?.text).toContain("main agent");
		const prog = await start.execute("1", { model: "helium", effort: "low", assignment: "x", mode: "implement" }, undefined, undefined, ctx({ programmatic: true }));
		expect(prog.isError).toBe(true);
		expect(prog.content[0]?.text).toContain("programmatic");
		const plan = await start.execute("1", { model: "helium", effort: "low", assignment: "x", mode: "implement" }, undefined, undefined, ctx({ plan: "active" }));
		expect(plan.isError).toBe(true);
		expect(plan.content[0]?.text).toContain("plan mode");
	});

	test("after_subagent_failure refuses nested and programmatic contexts without starting agy", async () => {
		resetHost();
		let started = 0;
		const { pi, hooks } = mockPi();
		register(pi, {
			stateDir: mkdtempSync(join(tmpdir(), "agy-idx-")),
			home: mkdtempSync(join(tmpdir(), "agy-home-")),
			commandRunner: async () => {
				started += 1;
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		});
		const event = {
			taskId: "Scout1",
			assignment: "review src/parser.ts",
			provider: "google-ai-ultra",
			model: "gemini-4-neon",
			effort: "medium",
			cwd: import.meta.dir,
			readOnly: true,
			isolated: false,
			planActive: false,
			error:
				"[google-ai-ultra/gemini-4-neon] You've reached your monthly Google AI Ultra allowance in third-party apps. Every Gemini model on the plan shares it: use a Gemini API key (GEMINI_API_KEY), or keep working in Antigravity (https://antigravity.google/) on your weekly Google AI Ultra limits.",
			executedToolCount: 0,
			customTools: false,
			restrictToolNames: false,
			allowRestrictedExtensionTools: false,
			inheritedSecrets: false,
			perCallModel: false,
			offline: false,
		};
		const hook = hooks.get("after_subagent_failure");
		expect(hook).toBeDefined();
		expect(await hook?.(event, ctx({ kind: "subagent" }))).toBeUndefined();
		expect(await hook?.(event, ctx({ programmatic: true }))).toBeUndefined();
		expect(started).toBe(0);
	});

	test("case: OMR-007: parent plan active or paused recovers as review, not implement", async () => {
		resetHost();
		const { pi, hooks } = mockPi();
		register(pi, {
			stateDir: mkdtempSync(join(tmpdir(), "agy-idx-")),
			home: mkdtempSync(join(tmpdir(), "agy-home-")),
		});
		const host = getHost();
		expect(host).toBeDefined();
		const started: Array<{ mode?: string }> = [];
		host!.start = async params => {
			started.push(params);
			return { id: "job-1" };
		};
		host!.wait = async () => ({
			jobId: "job-1",
			status: "done",
			response: "{\"ok\":true}",
			structuredOutput: { ok: true },
		});
		host!.cancel = async () => ({ ok: true as const });
		const event = {
			taskId: "Scout1",
			assignment: "review src/parser.ts",
			provider: "google-ai-ultra",
			model: "gemini-4-neon",
			effort: "medium",
			cwd: import.meta.dir,
			readOnly: false,
			isolated: false,
			planActive: false,
			error:
				"[google-ai-ultra/gemini-4-neon] You've reached your monthly Google AI Ultra allowance in third-party apps. Every Gemini model on the plan shares it: use a Gemini API key (GEMINI_API_KEY), or keep working in Antigravity (https://antigravity.google/) on your weekly Google AI Ultra limits.",
			executedToolCount: 0,
			customTools: false,
			restrictToolNames: false,
			allowRestrictedExtensionTools: false,
			inheritedSecrets: false,
			perCallModel: false,
			offline: false,
		};
		const hook = hooks.get("after_subagent_failure");
		expect(hook).toBeDefined();
		expect((await hook?.(event, ctx({ plan: "paused" })))).toMatchObject({ action: "recovered" });
		expect(started[0]?.mode).toBe("review");
		started.length = 0;
		expect((await hook?.(event, ctx({ plan: "active" })))).toMatchObject({ action: "recovered" });
		expect(started[0]?.mode).toBe("review");
		started.length = 0;
		expect((await hook?.(event, ctx({ plan: "inactive" })))).toMatchObject({ action: "recovered" });
		expect(started[0]?.mode).toBe("implement");
		const execute = hooks.get("execute_subagent")!;
		const { error: _error, ...request } = event;
		const jobIds: string[] = [];
		const target = { ...request, provider: "agy", thinkingLevel: "xhigh", onStarted: (id: string) => jobIds.push(id) };
		// case: OHA-001
		expect(await execute(target, ctx({ plan: "active" }))).toMatchObject({ action: "recovered", data: { ok: true } });
		expect(started[1]).toMatchObject({ mode: "review", family: "neon", effort: "xhigh", parentSessionId: "sess-1", secrets: false });
		expect(jobIds).toEqual(["job-1"]);
		// case: OHA-004
		for (const blocked of [{ model: "gemini-4-carbon" }, { model: "gemini-4-helium" }, { inheritedSecrets: true }, { customTools: true }, { offline: true }]) {
			expect(await execute({ ...target, ...blocked }, ctx({}))).toMatchObject({ action: "terminal" });
		}
		expect(await execute(target, ctx({ kind: "subagent" }))).toMatchObject({ action: "terminal" });
		expect(await execute(target, ctx({ programmatic: true }))).toMatchObject({ action: "terminal" });
		expect(started).toHaveLength(2);
	});

	test("agy_start renderer uses the friendly model name and assignment head", () => {
		resetHost();
		const { pi, tools } = mockPi();
		register(pi, {
			agyPath: join(import.meta.dir, "fixtures/agy"),
			stateDir: mkdtempSync(join(tmpdir(), "agy-idx-")),
			home: mkdtempSync(join(tmpdir(), "agy-home-")),
		});
		const view = tools.get("agy_start")!.renderCall!(
			{
				model: "helium",
				effort: "low",
				mode: "implement",
				cwd: "/tmp/hello-repo",
				assignment: "Ship the widget. Then do more.",
			},
			{ expanded: false },
			{},
		);
		const shown = dump(view);
		expect(shown.text).toContain("Gemini Helium");
		expect(shown.text).not.toContain("Gemini 4 Helium");
		expect(shown.text).not.toContain("gemini-helium-low");
		expect(shown.text).toContain("implement");
		expect(shown.text).toContain("hello-repo");
		expect(shown.text).toContain("Ship the widget.");
		expect(shown.text).not.toContain("Then do more");
		expect(shown.styles).toContain("thinkingLow");
		expect(shown.text).not.toContain("spinner");
		const partial = dump(
			tools.get("agy_start")!.renderCall!(
				{
					model: "helium",
					effort: "low",
					mode: "implement",
					cwd: "/tmp/hello-repo",
					assignment: "Ship the widget.",
				},
				{ isPartial: true },
				{},
			),
		);
		expect(partial.text).toContain("spinner");
		expect(partial.text).toContain("Gemini Helium");
		expect(tools.get("agy_start")!.renderResult!({ content: [{ text: "started agy-1" }] }, { expanded: false }, {})).toBeUndefined();
	});

	test("agy_wait renderer omits the assignment and renders markdown, not tokens", async () => {
		resetHost();
		const { pi, tools } = mockPi();
		const agy = join(import.meta.dir, "fixtures/agy");
		register(pi, {
			agyPath: agy,
			stateDir: mkdtempSync(join(tmpdir(), "agy-idx-")),
			home: mkdtempSync(join(tmpdir(), "agy-home-")),
		});
		const cwd = mkdtempSync(join(tmpdir(), "agy-cwd-"));
		const started = await tools.get("agy_start")!.execute(
			"1",
			{ model: "helium", effort: "low", assignment: "Review the widget", mode: "review", cwd },
			undefined,
			undefined,
			ctx(),
		);
		expect(started.isError).toBeFalsy();
		const id = started.content[0]!.text.replace("started ", "");
		const call = dump(tools.get("agy_wait")!.renderCall!({ ids: [id] }, { expanded: false }, {}));
		expect(call.text).toContain("Gemini Helium");
		expect(call.text).not.toContain("gemini-helium-low");
		expect(call.text).toContain("review");
		expect(call.text).toContain(id);
		expect(call.text).not.toContain("Review the widget");
		const result = dump(
			tools.get("agy_wait")!.renderResult!(
				{
					content: [
						{
							type: "text",
							text: `agy ${id} done\n**Files:** [hello](file:///tmp/hello)\nchanged during this turn: hello.txt\ntokens 12118`,
						},
					],
				},
				{ expanded: false },
				{},
			),
		);
		expect(result.text).toContain("done");
		expect(result.text).not.toContain("tokens");
		expect(result.text).not.toContain("12118");
		expect(result.md).toContain("**Files:**");
		expect(result.md).toContain("[hello](file:///tmp/hello)");
		expect(result.text).toContain("changed during this turn: hello.txt");
		expect(result.md).not.toContain("changed during this turn");
	});

	test("agy_wait renderer spins while partial and shows a status icon when settled", () => {
		resetHost();
		const { pi, tools } = mockPi();
		register(pi, {
			agyPath: join(import.meta.dir, "fixtures/agy"),
			stateDir: mkdtempSync(join(tmpdir(), "agy-idx-")),
			home: mkdtempSync(join(tmpdir(), "agy-home-")),
		});
		const wait = tools.get("agy_wait")!;
		const args = { ids: ["agy-x"] };
		const running = dump(wait.renderCall!(args, { isPartial: true }, {}));
		expect(running.text).toContain("spinner");
		expect(running.text).toContain("agy-x");
		const partialResult = dump(
			wait.renderResult!({ content: [{ type: "text", text: "" }] }, { isPartial: true }, {}, args),
		);
		expect(partialResult.text).toContain("spinner");
		expect(partialResult.text).toContain("agy-x");
		const settled = dump(
			wait.renderResult!(
				{ content: [{ type: "text", text: "agy agy-x done\n**ok**" }] },
				{ isPartial: false },
				{},
				args,
			),
		);
		expect(settled.text).not.toContain("spinner");
		expect(settled.text.startsWith("✔ ")).toBe(true);
		expect(settled.text).toContain("done");
		const failed = dump(
			wait.renderResult!(
				{ content: [{ type: "text", text: "agy agy-x failed\nbad" }], isError: true },
				{ expanded: false },
				{},
				args,
			),
		);
		expect(failed.text.startsWith("✘ ")).toBe(true);
	});


	test("agy_send renderer shows friendly model and message head; unknown id does not throw", () => {
		resetHost();
		const { pi, tools } = mockPi();
		register(pi, {
			agyPath: join(import.meta.dir, "fixtures/agy"),
			stateDir: mkdtempSync(join(tmpdir(), "agy-idx-")),
			home: mkdtempSync(join(tmpdir(), "agy-home-")),
		});
		const view = tools.get("agy_send")!.renderCall!(
			{ id: "agy-missing", message: "Continue the work\nsecret extra" },
			{ expanded: false },
			{},
		);
		const shown = dump(view);
		expect(shown.text).toContain("agy-missing");
		expect(shown.text).toContain("Continue the work");
		expect(shown.text).not.toContain("secret extra");
	});

	test("agy_status and agy_cancel renderers stay plain text", () => {
		resetHost();
		const { pi, tools } = mockPi();
		register(pi, {
			agyPath: join(import.meta.dir, "fixtures/agy"),
			stateDir: mkdtempSync(join(tmpdir(), "agy-idx-")),
			home: mkdtempSync(join(tmpdir(), "agy-home-")),
		});
		expect(dump(tools.get("agy_status")!.renderCall!({ id: "agy-1" }, { expanded: false }, {})).text).toBe("agy-1");
		expect(dump(tools.get("agy_cancel")!.renderCall!({ id: "agy-1" }, { expanded: false }, {})).text).toBe("agy-1");
		expect(
			dump(
				tools.get("agy_cancel")!.renderResult!(
					{ content: [{ type: "text", text: "cancelled agy-1" }] },
					{ expanded: false },
					{},
				),
			).text,
		).toBe("cancelled agy-1");
	});

	test("the plugin ships no agy-* agent files", () => {
		const root = import.meta.dir;
		expect(existsSync(join(root, "agents"))).toBe(false);
		const names = readdirSync(root);
		expect(names.some(name => name.startsWith("agy-") && name.endsWith(".md"))).toBe(false);
	});

	test("terminal opener prints the command unless AGY_TERMINAL_COMMAND is set", async () => {
		expect(terminalArgv("fake-terminal --title {title} --command {command}", "agy one", "agy --conversation x")).toEqual([
			"fake-terminal",
			"--title",
			"agy one",
			"--command",
			"agy --conversation x",
		]);
		expect(await openInTerminal("agy --conversation x", "agy one", "")).toBe("agy --conversation x");
		const argvFile = join(mkdtempSync(join(tmpdir(), "agy-term-")), "argv");
		const fake = join(import.meta.dir, "fixtures/fake-terminal");
		const opened = await openInTerminal(
			"agy --conversation x",
			"agy one",
			`${fake} --write ${argvFile} --title {title} --command {command}`,
		);
		expect(opened).toBe("opened terminal: agy one");
		expect(readFileSync(argvFile, "utf8")).toBe("--title\nagy one\n--command\nagy --conversation x\n");
	});
});
