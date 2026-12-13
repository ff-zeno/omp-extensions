import { describe, expect, mock, test } from "bun:test";

mock.module("@oh-my-pi/pi-coding-agent", () => ({
	SUBAGENT_ROUTING_API_VERSION: undefined,
	getSupportedEfforts: (model: { thinking: { efforts: string[] } }) => model.thinking.efforts,
}));
// A static import would load the extension before the mocked API version is registered.
const { default: intelligentAutoAgents } = await import("./index.ts");

const unsupportedMessage =
	"intelligent-auto-agents disabled: this OMP needs subagent routing API v2 and execution API v1, so Jev's subagent hook cannot run here. See this plugin's README.md and run core/install-omp.sh to install the patched OMP.";

describe("intelligent auto-agents on stock OMP", () => {
	test("warns the agent at session start, including headless sessions", async () => {
		const warnings: string[] = [];
		const hooks = new Map<string, (event: unknown, ctx: unknown) => void>();
		const messages: Array<{ content: string; display: boolean }> = [];
		const notifications: Array<[string, string]> = [];
		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();

		await intelligentAutoAgents({
			logger: { warn: (message: string) => warnings.push(message) },
			on: (name: string, handler: (event: unknown, ctx: unknown) => void) => hooks.set(name, handler),
			sendMessage: (message: { content: string; display: boolean }, options: { triggerTurn: boolean }) => {
				expect(options.triggerTurn).toBe(false);
				messages.push(message);
			},
			registerCommand: (name: string, command: unknown) =>
				commands.set(name, command as { handler: (args: string, ctx: unknown) => Promise<void> }),
		} as unknown as Parameters<typeof intelligentAutoAgents>[0]);

		expect(warnings).toEqual([unsupportedMessage]);
		expect([...hooks.keys()]).toEqual(["session_start"]);
		const ctx = {
			hasUI: true,
			ui: { notify: (message: string, level: string) => notifications.push([message, level]) },
		};
		const command = commands.get("auto-agents");
		expect(command).toBeDefined();
		expect(notifications).toEqual([]);
		hooks.get("session_start")?.({}, ctx);
		expect(messages).toEqual([expect.objectContaining({ content: unsupportedMessage, display: true })]);
		expect(notifications).toEqual([[unsupportedMessage, "warning"]]);
		hooks.get("session_start")?.({}, { ...ctx, hasUI: false });
		expect(messages.map(message => message.content)).toEqual([unsupportedMessage, unsupportedMessage]);
		expect(notifications).toEqual([[unsupportedMessage, "warning"]]);
		await command?.handler("on", ctx);
		await command?.handler("status", ctx);
		expect(notifications).toEqual([
			[unsupportedMessage, "warning"],
			[unsupportedMessage, "info"],
			[unsupportedMessage, "info"],
		]);
	});
});
