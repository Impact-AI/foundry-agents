import { expect, spyOn, test } from "bun:test";
import { z } from "zod";
import { productTool } from "../../contract/product";
import { UNSCOPED_TURN } from "../../turn/scope";
import { runProductTool, serviceSourcesOf } from "./loop";

test("a tool is handed the turn's abort signal beside its arguments", async () => {
	let seen: AbortSignal | undefined;
	const tools = {
		lookup: productTool({
			description: "looks something up",
			parameters: z.object({ q: z.string() }),
			execute: async ({ q }, context) => {
				seen = context?.signal;
				return q;
			},
		}),
	};
	const turn = new AbortController();
	const call = { name: "lookup", arguments: '{"q":"maps"}' };
	expect(await runProductTool(tools, UNSCOPED_TURN, call, turn.signal)).toEqual(
		{ result: "maps", isError: false },
	);
	expect(seen).toBe(turn.signal);
	// A live session's call has no turn to abort it.
	await runProductTool(tools, UNSCOPED_TURN, call);
	expect(seen).toBeUndefined();
});

test("a result of the service's knowledge-base tool that holds something and names no document is said, by its length alone; one that found nothing is not", async () => {
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		const named = [{ id: "doc-1", title: "Atlas" }];
		expect(await serviceSourcesOf('{"documents":[{}]}', () => named)).toBe(
			named,
		);
		// A search that found nothing, as the service writes it and otherwise.
		for (const nothing of ['{"documents":[]}', "{}", "[]", "", "null"])
			expect(await serviceSourcesOf(nothing, () => [])).toEqual([]);
		expect(warn).not.toHaveBeenCalled();
		// Passages in a shape the reader does not know, and a result it cannot read at all.
		const passages = '{"results":[{"text":"the atlas is on shelf nine"}]}';
		expect(await serviceSourcesOf(passages, () => [])).toEqual([]);
		expect(
			await serviceSourcesOf("shelf nine", () => {
				throw new Error("unreadable");
			}),
		).toEqual([]);
		expect(warn).toHaveBeenCalledTimes(2);
		const line = String(warn.mock.calls[0]?.[0]);
		expect(line).toContain(`(${passages.length} characters) named no document`);
		expect(line).not.toContain("shelf nine");
	} finally {
		warn.mockRestore();
	}
});
