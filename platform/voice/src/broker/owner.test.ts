import { expect, spyOn, test } from "bun:test";
import type { ServerEvent } from "../voicelive/events";
import { type OwnedSession, type OwnerDeps, SessionOwner } from "./owner";

/**
 * The owner's bookkeeping of an open response's audio, on events alone:
 * the owner is never handed a socket here, so nothing is sent or kept.
 */
function owner(): SessionOwner {
	const session = {
		id: "session-1",
		surface: "voice",
		idleSeconds: 0,
		binding: { agentName: "sample", version: "1" },
		store: { keepSpoken: async () => {} },
	} as unknown as OwnedSession;
	const browser = { send() {}, audio: () => true, close() {} };
	return new SessionOwner(session, browser, {} as OwnerDeps);
}

const audio = (response_id?: string) =>
	({
		type: "response.output_audio.delta",
		delta: "",
		...(response_id ? { response_id } : {}),
	}) as unknown as ServerEvent;
const created = (id: string) =>
	({ type: "response.created", response: { id } }) as unknown as ServerEvent;
const done = (id: string) =>
	({
		type: "response.done",
		response: { id, status: "completed", usage: null },
	}) as unknown as ServerEvent;
const spoke = (o: SessionOwner) =>
	(o as unknown as { spoke: Map<string, number> }).spoke;

test("audio without a response id, before any response or after the last one is done, leaves nothing behind", () => {
	const quiet = spyOn(console, "log").mockImplementation(() => {});
	try {
		const o = owner();
		o.observe(audio());
		expect(spoke(o).size).toBe(0);

		o.observe(created("resp_1"));
		o.observe(audio());
		expect([...spoke(o).keys()]).toEqual(["resp_1"]);
		o.observe(done("resp_1"));
		expect(spoke(o).size).toBe(0);

		// Late audio of a response already done, by its id or by none.
		o.observe(audio());
		o.observe(audio("resp_1"));
		expect(spoke(o).size).toBe(0);
	} finally {
		quiet.mockRestore();
	}
});

test("a response's usage line carries the cached split the service reported, and nulls where it reported none", () => {
	const log = spyOn(console, "log").mockImplementation(() => {});
	try {
		const o = owner();
		const finish = (id: string, usage: unknown) => {
			o.observe(created(id));
			o.observe({
				type: "response.done",
				response: { id, status: "completed", usage },
			} as unknown as ServerEvent);
		};
		finish("resp_cached", {
			input_tokens: 2_000,
			output_tokens: 40,
			total_tokens: 2_040,
			input_token_details: { cached_tokens: 1_536, cache_write_tokens: 64 },
		});
		finish("resp_plain", { input_tokens: 300, output_tokens: 20 });
		const lines = log.mock.calls.flatMap((call: unknown[]) => {
			try {
				const line = JSON.parse(String(call[0])) as Record<string, unknown>;
				return line.evt === "llm_usage" ? [line] : [];
			} catch {
				return [];
			}
		});
		expect(lines).toMatchObject([
			{
				kind: "voice",
				inputTokens: 2_000,
				cachedInputTokens: 1_536,
				cacheWriteTokens: 64,
			},
			{ kind: "voice", cachedInputTokens: null, cacheWriteTokens: null },
		]);
	} finally {
		log.mockRestore();
	}
});
