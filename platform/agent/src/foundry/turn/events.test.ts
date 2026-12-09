import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import type { TurnEvent } from "../../contract/messages";
import { problems } from "../../keys";
import { failureEvent, readResponse, type StreamEvent } from "./events";

/**
 * How a response ends, read from the stream alone: the ways the service
 * says it filtered, failed or stopped short, which the stand-in's scripted
 * answers do not all reach.
 */

const quiet: ReturnType<typeof spyOn>[] = [];
beforeAll(() => {
	quiet.push(spyOn(console, "warn").mockImplementation(() => {}));
	quiet.push(spyOn(console, "error").mockImplementation(() => {}));
});
afterAll(() => {
	for (const q of quiet) q.mockRestore();
});

async function* stream(events: StreamEvent[], thenThrow?: Error) {
	for (const event of events) yield event;
	if (thenThrow) throw thenThrow;
}

async function read(
	events: StreamEvent[],
	thenThrow?: Error,
	signal?: AbortSignal,
) {
	const emitted: TurnEvent[] = [];
	const result = await readResponse(stream(events, thenThrow), {
		emit: (e) => emitted.push(e),
		runsOn: () => "server",
		signal,
	});
	return { result, emitted };
}

const call = {
	type: "function_call",
	id: "fc_1",
	call_id: "call_1",
	name: "shelf",
	arguments: '{"title":"Atlas"}',
};

test("a call announced as its item completes is not announced again by the completed response", async () => {
	const { result, emitted } = await read([
		{ type: "response.created", response: { id: "resp_1" } },
		{ type: "response.output_item.done", item: call },
		{
			type: "response.completed",
			response: {
				id: "resp_1",
				output: [call],
				usage: { input_tokens: 7, output_tokens: 2 },
			},
		},
	]);
	expect(emitted).toEqual([
		{
			type: "tool-call",
			id: "call_1",
			name: "shelf",
			args: { title: "Atlas" },
			runsOn: "server",
		},
	]);
	expect(result).toMatchObject({
		responseId: "resp_1",
		calls: [{ callId: "call_1", name: "shelf" }],
		usage: { inputTokens: 7, outputTokens: 2 },
		end: { kind: "completed", reason: "stop" },
	});
});

test("the prompt cache's reads and writes are carried as the service reports them, and absent when it does not", async () => {
	const completed = (usage: Record<string, unknown>) => ({
		type: "response.completed",
		response: { id: "resp_1", output: [], usage },
	});
	const { result } = await read([
		completed({
			input_tokens: 900,
			output_tokens: 20,
			input_tokens_details: { cached_tokens: 768, cache_write_tokens: 132 },
		}),
	]);
	expect(result.usage).toEqual({
		inputTokens: 900,
		outputTokens: 20,
		cachedInputTokens: 768,
		cacheWriteTokens: 132,
	});
	const older = await read([
		completed({
			input_tokens: 900,
			output_tokens: 20,
			input_tokens_details: { cached_tokens: 0 },
		}),
	]);
	expect(older.result.usage).toEqual({
		inputTokens: 900,
		outputTokens: 20,
		cachedInputTokens: 0,
	});
});

test("the filter refusing on the way out, as a failure or a stop, is a block; anything else is a failure", async () => {
	for (const ending of [
		{
			type: "response.failed",
			response: { id: "r", error: { code: "content_filter", message: "x" } },
		},
		{
			type: "response.incomplete",
			response: { id: "r", incomplete_details: { reason: "content_filter" } },
		},
	])
		expect((await read([ending])).result.end).toEqual({
			kind: "failed",
			event: { type: "error", code: "turn.blocked" },
		});
	for (const events of [
		[
			{
				type: "response.failed",
				response: { id: "r", error: { code: "server_error" } },
			},
		],
		[{ type: "error", code: "rate_limit_exceeded", message: "slow down" }],
		[{ type: "response.output_text.delta", delta: "half an ans" }],
	])
		expect((await read(events)).result.end).toEqual({
			kind: "failed",
			event: { type: "error", code: "turn.failed" },
		});
	expect(
		(await read([], new Error("socket hang up"))).result.end,
	).toMatchObject({
		kind: "failed",
	});
	expect(
		(
			await read([
				{
					type: "response.incomplete",
					response: {
						id: "r",
						incomplete_details: { reason: "max_output_tokens" },
					},
				},
			])
		).result.end,
	).toEqual({ kind: "completed", reason: "length" });
});

test("the pages the words cite are collected once each, for a reader that asks for them, and a reader that does not is handed none", async () => {
	const cite = (url: string, title: string): StreamEvent => ({
		type: "response.output_text.annotation.added",
		annotation: { type: "url_citation", url, title },
	});
	const events: StreamEvent[] = [
		{ type: "response.created", response: { id: "resp_1" } },
		cite("https://example.org/a", "A"),
		cite("https://example.org/a", "A again"),
		{
			type: "response.output_text.annotation.added",
			annotation: { type: "file_citation", file_id: "f" },
		},
		cite("https://example.org/b", "B"),
		{
			type: "response.completed",
			response: {
				id: "resp_1",
				output: [],
				usage: { input_tokens: 1, output_tokens: 1 },
			},
		},
	];
	const cited: { url: string; title: string }[] = [];
	await readResponse(stream(events), {
		cited,
		emit: () => {},
		runsOn: () => "service",
	});
	expect(cited).toEqual([
		{ url: "https://example.org/a", title: "A" },
		{ url: "https://example.org/b", title: "B" },
	]);
	const unread = await readResponse(stream(events), {
		emit: () => {},
		runsOn: () => "service",
	});
	expect(unread.end).toEqual({ kind: "completed", reason: "stop" });
});

const reasoning = {
	type: "reasoning",
	id: "rs_1",
	encrypted_content: "opaque",
	summary: [],
};

test("a stream that breaks after a reasoning item carries no reasoning without what it led to, and keeps what came before it", async () => {
	const { result } = await read(
		[
			{ type: "response.created", response: { id: "resp_1" } },
			{ type: "response.output_item.done", item: reasoning },
			{ type: "response.output_item.done", item: call },
			{
				type: "response.output_item.done",
				item: { ...reasoning, id: "rs_2" },
			},
			{ type: "response.output_text.delta", delta: "Half an ans" },
		],
		new Error("the connection dropped"),
	);
	expect(result.end.kind).toBe("failed");
	expect(result.items.map((item) => item.type)).toEqual([
		"reasoning",
		"function_call",
	]);
});

test("a stream its caller stopped ends the run without a problem reported; one that broke by itself reports the failure", async () => {
	const reported = spyOn(problems, "report");
	const info = spyOn(console, "info").mockImplementation(() => {});
	try {
		const stop = new AbortController();
		stop.abort();
		const stopped = await read(
			[{ type: "response.created", response: { id: "resp_1" } }],
			new Error("aborted"),
			stop.signal,
		);
		expect(stopped.result.end).toEqual({
			kind: "failed",
			event: { type: "error", code: "turn.failed" },
		});
		expect(reported).not.toHaveBeenCalled();
		await read([], new Error("the connection dropped"));
		expect(reported.mock.calls.map(([code]) => code)).toEqual([
			"agent.turn.failed",
		]);
	} finally {
		reported.mockRestore();
		info.mockRestore();
	}
});

test("the answer is kept as it was shown: without the citation markers the stream took out", async () => {
	const { result, emitted } = await read([
		{ type: "response.created", response: { id: "resp_1" } },
		{
			type: "response.output_text.delta",
			delta: "Rain tomorrow【6:0†source】.",
		},
		{
			type: "response.output_item.done",
			item: {
				type: "message",
				id: "msg_1",
				role: "assistant",
				content: [
					{ type: "output_text", text: "Rain tomorrow【6:0†source】." },
				],
			},
		},
		{ type: "response.completed", response: { id: "resp_1", output: [] } },
	]);
	expect(emitted).toEqual([{ type: "text", text: "Rain tomorrow." }]);
	expect(result.items).toEqual([
		{ type: "message", role: "assistant", content: "Rain tomorrow." },
	]);
});

test("the knowledge base's tool, run by the service, is carried to the next request as a function call and its output, once; a failed call carries nothing", async () => {
	const search = {
		type: "mcp_call",
		id: "mcp_1",
		server_label: "knowledge-base",
		name: "knowledge_base_retrieve",
		arguments: '{"queries":["atlas"]}',
		output: '{"documents":[]}',
		status: "completed",
	};
	const failed = { ...search, id: "mcp_2", output: null, status: "failed" };
	const { result } = await read([
		{ type: "response.output_item.done", item: search },
		{ type: "response.output_item.done", item: failed },
		{ type: "response.output_item.done", item: call },
		{
			type: "response.completed",
			response: { id: "resp_1", output: [search, failed, call] },
		},
	]);
	expect(result.toolOutputs).toEqual(['{"documents":[]}']);
	expect(result.calls.map((c) => c.name)).toEqual(["shelf"]);
	expect(result.items).toEqual([
		{
			type: "function_call",
			call_id: "mcp_1",
			name: "knowledge_base_retrieve",
			arguments: '{"queries":["atlas"]}',
		},
		{
			type: "function_call_output",
			call_id: "mcp_1",
			output: '{"documents":[]}',
		},
		{
			type: "function_call",
			call_id: "call_1",
			name: "shelf",
			arguments: '{"title":"Atlas"}',
		},
	]);
});

test("a response that carried the person's Search token and failed on a tool call of the request's ends the turn search-refused, however the service says it; without a token of theirs the same answer is a failed turn", async () => {
	// As the service writes it: a token that has run out and one that is malformed read the same.
	const error = {
		type: "invalid_request_error",
		code: "tool_user_error",
		message: "A user error occurred while executing a tool call.",
	};
	const said: [string, StreamEvent[], Error | undefined][] = [
		[
			"response",
			[{ type: "response.failed", response: { id: "resp_1", error } }],
			undefined,
		],
		["stream", [{ ...error, type: "error" }], undefined],
		["stream", [], Object.assign(new Error("400"), { status: 400, error })],
	];
	const reported = spyOn(problems, "report");
	const [warned] = quiet;
	try {
		for (const [reason, events, thrown] of said) {
			reported.mockClear();
			const withToken = await readResponse(stream(events, thrown), {
				emit: () => {},
				runsOn: () => "server",
				searchAsPerson: true,
			});
			expect(withToken.end, reason).toEqual({
				kind: "failed",
				event: { type: "error", code: "turn.search_refused" },
			});
			expect(reported.mock.calls).toEqual([
				["agent.turn.search_token_refused", { reason }],
			]);
			// What the service said is in the log, since the code alone does not say which fault it was.
			expect(warned?.mock.calls.at(-1)?.join(" ")).toContain(
				"(the service: A user error occurred while executing a tool call.)",
			);
			reported.mockClear();
			const without = await read(events, thrown);
			expect(without.result.end, reason).toEqual({
				kind: "failed",
				event: { type: "error", code: "turn.failed" },
			});
			expect(reported.mock.calls).toEqual([["agent.turn.failed", { reason }]]);
		}
		// A message that quotes a token is logged without it.
		failureEvent(
			{
				code: "tool_user_error",
				message: "refused: Bearer eyJhbGci.eyJvaWQi.c2ln",
			},
			"response",
			true,
		);
		const line = warned?.mock.calls.at(-1)?.join(" ");
		expect(line).toContain("(the service: refused: Bearer [token])");
		expect(line).not.toContain("eyJ");
	} finally {
		reported.mockRestore();
	}
});

test("the service's one error for every fault of its tool's is told apart by asking Search: refused there is search-refused, accepted there or not answered is a failed turn, said with the service's words", async () => {
	const failed: StreamEvent[] = [
		{
			type: "response.failed",
			response: {
				id: "resp_1",
				error: {
					code: "tool_user_error",
					message: "A user error occurred while executing a tool call.",
				},
			},
		},
	];
	const reported = spyOn(problems, "report");
	const [warned] = quiet;
	const end = async (personTokenRefused: () => Promise<boolean>) => {
		reported.mockClear();
		warned?.mockClear();
		let asked = 0;
		const { end } = await readResponse(stream(failed), {
			emit: () => {},
			runsOn: () => "server",
			searchAsPerson: true,
			personTokenRefused: () => {
				asked++;
				return personTokenRefused();
			},
		});
		expect(asked).toBe(1);
		return end;
	};
	try {
		expect(await end(async () => true)).toEqual({
			kind: "failed",
			event: { type: "error", code: "turn.search_refused" },
		});
		expect(reported.mock.calls).toEqual([
			["agent.turn.search_token_refused", { reason: "response" }],
		]);

		expect(await end(async () => false)).toEqual({
			kind: "failed",
			event: { type: "error", code: "turn.failed" },
		});
		expect(reported.mock.calls).toEqual([
			["agent.turn.failed", { reason: "response" }],
		]);
		const line = warned?.mock.calls.at(-1)?.join(" ");
		expect(line).toContain(
			"Azure AI Search accepted the person's Search token",
		);
		expect(line).toContain(
			"(the service: A user error occurred while executing a tool call.)",
		);

		// A check that fails says nothing of the token: never the sign-in notice.
		expect(
			await end(async () => {
				throw new Error("search did not answer within 8000ms");
			}),
		).toEqual({
			kind: "failed",
			event: { type: "error", code: "turn.failed" },
		});
		expect(reported.mock.calls).toEqual([
			["agent.turn.failed", { reason: "response" }],
		]);
		expect(warned?.mock.calls.at(-1)?.join(" ")).toContain(
			"could not be asked",
		);

		// Any other failure never asks.
		let asked = 0;
		await readResponse(
			stream([
				{
					type: "response.failed",
					response: { id: "resp_2", error: { code: "server_error" } },
				},
			]),
			{
				emit: () => {},
				runsOn: () => "server",
				searchAsPerson: true,
				personTokenRefused: async () => {
					asked++;
					return true;
				},
			},
		);
		expect(asked).toBe(0);
	} finally {
		reported.mockRestore();
	}
});
