import { describe, expect, test } from "bun:test";
import {
	NdjsonParser,
	mapResultStatus,
	questionLine,
	tokenDelta,
} from "./ndjson";

describe("ndjson parser", () => {
	test("reassembles split lines and ignores blanks", () => {
		const parser = new NdjsonParser();
		const first = parser.push('{"event":"in');
		expect(first.events).toEqual([]);
		const second = parser.push('it","conversation_id":"c1"}\n\n{"event":"result","result":{"status":"SUCCESS"}}\n');
		expect(second.events.map(event => event.event)).toEqual(["init", "result"]);
	});

	test("token deltas from cumulative counters", () => {
		const first = tokenDelta(undefined, { total_tokens: 30388, input_tokens: 30384, output_tokens: 4 });
		expect(first.total).toBe(30388);
		const second = tokenDelta(first, { total_tokens: 30670, input_tokens: 30662, output_tokens: 8 });
		expect(second.total).toBe(282);
	});

	test("maps documented result statuses", () => {
		expect(mapResultStatus("SUCCESS")).toBe("done");
		expect(mapResultStatus("ERROR")).toBe("failed");
		expect(mapResultStatus("INVALID")).toBe("failed");
		expect(mapResultStatus("WAITING")).toBe("failed");
		expect(mapResultStatus("RUNNING")).toBe("failed");
		expect(mapResultStatus("CANCELED")).toBe("cancelled");
		expect(mapResultStatus("INTERRUPTED")).toBe("cancelled");
	});


	test("QUESTION line is needs-input text", () => {
		expect(questionLine("Need a path.\nQUESTION: which file?\n")).toBe("which file?");
	});
});
