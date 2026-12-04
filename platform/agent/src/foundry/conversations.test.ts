import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { cosmosDatabase, setCosmosDatabase } from "@platform/cosmos";
import { problemChannel } from "@platform/observability";
import { LIVE_CONTEXT_CLEARED } from "@platform/prompt";
import { REDIS_AVAILABLE } from "@platform/redis/testing";
import { z } from "zod";
import type { TurnEvent, TurnInput } from "../index";
import { type AgentProduct, productTool } from "../index";
import { foundryHistoryStore } from "./conversations";
import type { FoundryAgentHost } from "./host";
import type { FakeFoundry } from "./testing/fake-foundry";
import { foundryParityFactory, REMEMBERED } from "./testing/parity-factory";
import { beforeThreadPatch } from "./testing/thread-patches";
import type { ThreadDocument } from "./threads";
import { SCREEN_RESEND_TURNS, SCREEN_UNSURE } from "./turn/loop";

/**
 * A thread on the service's conversations (`history.store: foundry`), on
 * the stand-in service, where the parity suite cannot see: every response
 * kept in the thread's conversation and given only what is new, the
 * outputs a run ends with appended before its `finish`, the times and
 * responses the thread document keeps because the service does not, a
 * picture's item and response deleted once the turn settles, a
 * conversation past its time to live renewed, every delete an erase must
 * call — and a failing one keeping the thread for the retry — and threads
 * that stay in the store they were made in when the setting changes.
 */

const SHELF = "shelf";
/** What the steps tool does before it answers, while a test sets it. */
let onStep: (() => Promise<unknown>) | undefined;
const SHOW = "showShelf";
const OFFER = "offerNext";
const STEPS = "steps";

const product: AgentProduct = {
	agentId: "sample",
	serviceName: "sample-agent",
	toolKeys: [SHELF, STEPS],
	persona: async () => "# CORE IDENTITY\nYou are the sample assistant.",
	guardrails: () => "You decline anything outside the sample's scope.",
	behaviour: ({ surface }) => `On the ${surface} surface, answer in one line.`,
	tools: () => ({
		[SHELF]: productTool({
			description: "Find the shelf a book is on.",
			parameters: z.object({ title: z.string().min(1) }),
			execute: async ({ title }) => ({ title, shelf: "the second" }),
		}),
		[STEPS]: productTool({
			description: "Take one more step.",
			parameters: z.object({}),
			execute: async () => {
				await onStep?.();
				return "stepped";
			},
		}),
	}),
	clientTools: [
		{
			name: SHOW,
			description: "Light up a shelf.",
			parameters: { type: "object", properties: {} },
		},
		{
			name: OFFER,
			description: "Offer what to ask next.",
			parameters: { type: "object", properties: {} },
			answer: "",
		},
	],
};

const factory = foundryParityFactory({ memory: "own", history: "foundry" });
const t = test.skipIf(!REDIS_AVAILABLE);
let host: FoundryAgentHost;
let fake: FakeFoundry;
let me = "";

async function run(input: TurnInput): Promise<TurnEvent[]> {
	const outcome = await host.startTurn(input);
	expect(outcome.kind).toBe("started");
	if (outcome.kind !== "started") return [];
	const events: TurnEvent[] = [];
	const reader = outcome.events.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return events;
		events.push(value);
	}
}

function turn(
	threadId: string,
	content = "Where is the atlas?",
	overrides: Partial<TurnInput> = {},
): TurnInput {
	return {
		resourceId: me,
		threadId,
		messages: [{ id: crypto.randomUUID(), role: "user", content }],
		surface: "web",
		languageName: "English",
		caller: { oid: me, groups: [], tier: "base" },
		...overrides,
	};
}

async function document(threadId: string): Promise<ThreadDocument> {
	const found = await cosmosDatabase()
		.container("threads")
		.read<ThreadDocument>(threadId, me);
	if (!found) throw new Error(`no thread ${threadId}`);
	return found;
}

/** The conversation's items, oldest first, as the service holds them. */
async function itemsOf(threadId: string) {
	const { conversation } = await document(threadId);
	return fake.state.items.get(conversation?.id ?? "") ?? [];
}

/** The problem codes reported while `body` runs. */
async function reported(body: () => Promise<unknown>): Promise<unknown[]> {
	const codes: unknown[] = [];
	problemChannel.setSink((line) => codes.push(line.attributes));
	try {
		await body();
	} finally {
		problemChannel.setSink(null);
	}
	return codes;
}

beforeAll(async () => {
	if (!REDIS_AVAILABLE) return;
	host = (await factory.create(product)) as FoundryAgentHost;
	fake = factory.fake();
	await host.start();
	({ resourceId: me } = await factory.person());
	factory.answer("On the second shelf.");
});

afterAll(async () => {
	if (!REDIS_AVAILABLE) return;
	await host.stop();
	await factory.teardown();
});

t(
	"the start says, under a code and never as a failure, that new threads are kept in the service's conversations",
	async () => {
		const quiet = spyOn(console, "warn").mockImplementation(() => {});
		try {
			const codes = await reported(() => host.start());
			expect(codes).toEqual([
				expect.objectContaining({
					"problem.code": "agent.history.service_retention",
				}),
			]);
			expect(quiet).toHaveBeenCalledTimes(1);
		} finally {
			quiet.mockRestore();
		}
	},
);

t(
	"a new thread records its conversation, and each response is kept in it and given only what is new",
	async () => {
		await run(turn("thread-kept", "The codename is Heron."));
		await run(turn("thread-kept", "What was the codename?"));
		const thread = await document("thread-kept");
		expect(thread.store).toBe("foundry");
		expect(thread.conversation).toMatchObject({
			id: expect.stringMatching(/^conv_/),
			former: [],
		});
		expect(thread.conversation?.responseIds).toHaveLength(2);
		const seen = fake.turns().at(-1);
		expect(seen?.body).toMatchObject({
			store: true,
			conversation: thread.conversation?.id,
			truncation: "auto",
		});
		expect(seen?.body).not.toHaveProperty("include");
		expect(seen?.body).not.toHaveProperty("previous_response_id");
		// Given only the new words; the model read the rest from the conversation.
		expect(seen?.input).toHaveLength(1);
		expect(JSON.stringify(seen?.input)).not.toContain("Heron");
		expect(JSON.stringify(seen?.items)).toContain("Heron");
		// The service stood in for never made a request without a conversation for this thread.
		expect(
			fake
				.turns()
				.filter((t) => t.body.store === false && t.agent.name === "sample"),
		).toEqual([]);
	},
);

t(
	"part three but the screen goes in the instructions, the language last and before the conversation; the screen goes into the person's message only when it changed, and is never their words",
	async () => {
		const threadId = "thread-whole";
		const atlas = [{ label: "Open panel", value: "star chart" }];
		const globe = [{ label: "Open panel", value: "globe" }];
		const said = (index: number) =>
			fake.turns()[index]?.input.find((item) => item.role === "user");
		const handed = factory.extractor.handed.length;
		const seen: number[] = [];
		const send = async (content: string, overrides: Partial<TurnInput>) => {
			seen.push(fake.turns().length);
			return run(
				turn(threadId, content, { languageName: "French", ...overrides }),
			);
		};
		await send("Where is the atlas?", { liveContext: atlas });
		await send("And the maps?", { liveContext: atlas });
		await send("And the globe?", { liveContext: globe });
		await send("Anything else?", {});
		await send("Still nothing?", {});
		const personalization = String(
			(fake.turns().at(-1)?.body.structured_inputs as Record<string, unknown>)
				?.personalization,
		);
		for (const block of ["TODAY IS", "<person_language>"])
			expect(personalization).toContain(block);
		expect(personalization).not.toContain("live_ui_context");
		expect(
			personalization.slice(personalization.indexOf("</person_language>")),
		).toBe("</person_language>\n</personalization>");
		expect(personalization).not.toContain("PERSONALIZATION, CONTINUED");
		for (const at of seen)
			expect(
				(fake.turns()[at]?.input ?? []).filter(
					(item) => item.role === "developer",
				),
			).toEqual([]);
		// The screen, after the person's words in their own message, the first time and whenever it changed.
		const parts = (index: number) =>
			((said(index)?.content ?? []) as { text: string }[]).map(
				(part) => part.text,
			);
		expect(parts(seen[0] as number)).toEqual([
			"Where is the atlas?",
			expect.stringContaining("Open panel: star chart"),
		]);
		expect(parts(seen[1] as number)).toEqual(["And the maps?"]);
		expect(parts(seen[2] as number)).toEqual([
			"And the globe?",
			expect.stringContaining("Open panel: globe"),
		]);
		// A screen gone empty is said once, so the last one is not read as still there.
		expect(parts(seen[3] as number)).toEqual([
			"Anything else?",
			LIVE_CONTEXT_CLEARED,
		]);
		expect(parts(seen[4] as number)).toEqual(["Still nothing?"]);
		// The conversation keeps each screen once; the thread keeps a hash of the last, never its words.
		const kept = JSON.stringify(await itemsOf(threadId));
		expect(kept.split("Open panel: star chart")).toHaveLength(2);
		expect(kept.split("Open panel: globe")).toHaveLength(2);
		const doc = await document(threadId);
		expect(doc.screenSent).toBe("");
		expect(JSON.stringify(doc)).not.toContain("star chart");
		// Never the person's words: not in the thread, its name, or what memory is handed.
		const read = await host.readThread(me, threadId);
		expect(
			read?.messages.filter((m) => m.role === "user").map((m) => m.text),
		).toEqual([
			"Where is the atlas?",
			"And the maps?",
			"And the globe?",
			"Anything else?",
			"Still nothing?",
		]);
		await factory.settled?.();
		expect((await host.readThread(me, threadId))?.title).toBe(
			"Where is the atlas?",
		);
		const extracted = factory.extractor.handed.slice(handed).join("\n");
		expect(extracted).toContain("Where is the atlas?");
		expect(extracted).not.toContain("live_ui_context");
	},
);

t(
	"a turn that fails leaves the screen unsent: the next turn sends it again",
	async () => {
		const threadId = "thread-screen-failed";
		const screen = [{ label: "Open panel", value: "sextant" }];
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		try {
			fake.script({ status: 400 });
			const failed = await run(
				turn(threadId, "First?", { liveContext: screen }),
			);
			expect(failed.at(-1)).toMatchObject({ type: "error" });
		} finally {
			quiet.mockRestore();
		}
		expect((await document(threadId)).screenSent).toBe(SCREEN_UNSURE);
		await run(turn(threadId, "Again?", { liveContext: screen }));
		const input = fake.turns().at(-1)?.input ?? [];
		expect(JSON.stringify(input)).toContain("Open panel: sextant");
		expect((await document(threadId)).screenSent).toMatch(/^[0-9a-f]{16}$/);
	},
);

/** Whether the latest turn's first request carried the screen showing `value`. */
const screenSentNow = (at: number, value: string) =>
	JSON.stringify(fake.turns()[at]?.input ?? []).includes(
		`Open panel: ${value}`,
	);

t(
	"a conversation renewed, by a turn or by an append, holds no screen: the next turn sends it though it did not change",
	async () => {
		const threadId = "thread-screen-renewed";
		const screen = [{ label: "Open panel", value: "astrolabe" }];
		const quiet = spyOn(console, "warn").mockImplementation(() => {});
		try {
			await run(turn(threadId, "First?", { liveContext: screen }));
			const hash = (await document(threadId)).screenSent;
			expect(hash).toMatch(/^[0-9a-f]{16}$/);
			// Renewed by the turn's own prepare.
			fake.expire((await document(threadId)).conversation?.id ?? "");
			let at = fake.turns().length;
			await run(turn(threadId, "Second?", { liveContext: screen }));
			expect(screenSentNow(at, "astrolabe")).toBe(true);
			expect((await document(threadId)).screenSent).toBe(hash);
			// Renewed by an append (a live session's lines, say), before any turn.
			fake.expire((await document(threadId)).conversation?.id ?? "");
			await foundryHistoryStore().append(await document(threadId), [
				{ item: { type: "message", role: "assistant", content: "Spoken." } },
			]);
			expect((await document(threadId)).screenSent).toBe("");
			at = fake.turns().length;
			await run(turn(threadId, "Third?", { liveContext: screen }));
			expect(screenSentNow(at, "astrolabe")).toBe(true);
		} finally {
			quiet.mockRestore();
		}
	},
);

t(
	"a turn that sent a screen and failed after the conversation took it leaves the thread unsure: a return to the earlier screen is sent",
	async () => {
		const threadId = "thread-screen-unsure";
		const first = [{ label: "Open panel", value: "quadrant" }];
		const second = [{ label: "Open panel", value: "octant" }];
		await run(turn(threadId, "First?", { liveContext: first }));
		// The first step completes, so the conversation takes the second screen; the next fails the turn.
		fake.script(
			{ calls: [{ id: "call_unsure", name: STEPS, args: {} }] },
			{ status: 400 },
		);
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		try {
			const failed = await run(
				turn(threadId, "Second?", { liveContext: second }),
			);
			expect(failed.at(-1)).toMatchObject({ type: "error" });
		} finally {
			quiet.mockRestore();
		}
		expect(JSON.stringify(await itemsOf(threadId))).toContain(
			"Open panel: octant",
		);
		expect((await document(threadId)).screenSent).toBe(SCREEN_UNSURE);
		const at = fake.turns().length;
		await run(turn(threadId, "Third?", { liveContext: first }));
		expect(screenSentNow(at, "quadrant")).toBe(true);
		expect((await document(threadId)).screenSent).toMatch(/^[0-9a-f]{16}$/);
	},
);

/** The screen value a patch of the threads container sets, if it sets one. */
function screenOf(args: unknown[]): string | undefined {
	const operations = (args[2] ?? []) as { path: string; value: unknown }[];
	const set = operations.find((op) => op.path === "/screenSent");
	return set === undefined ? undefined : String(set.value);
}

const panel = (value: string) => [{ label: "Open panel", value }];

t(
	"a finished turn whose screen was not kept leaves the thread unsure: a return to the earlier screen is sent",
	async () => {
		const threadId = "thread-screen-unkept";
		await run(turn(threadId, "First?", { liveContext: panel("armillary") }));
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		const restore = beforeThreadPatch((args) => {
			const screen = screenOf(args);
			if (screen !== undefined && screen !== SCREEN_UNSURE)
				throw new Error("the account is throttled");
		});
		try {
			const events = await run(
				turn(threadId, "Second?", { liveContext: panel("orrery") }),
			);
			expect(events.at(-1)).toMatchObject({ type: "finish" });
		} finally {
			restore();
			quiet.mockRestore();
		}
		expect((await document(threadId)).screenSent).toBe(SCREEN_UNSURE);
		const at = fake.turns().length;
		await run(turn(threadId, "Third?", { liveContext: panel("armillary") }));
		expect(screenSentNow(at, "armillary")).toBe(true);
	},
);

t(
	"a thread deleted under its turn is not told the screen is unsure: nothing is written to it",
	async () => {
		const threadId = "thread-screen-gone";
		await run(turn(threadId, "First?", { liveContext: panel("gnomon") }));
		const { _etag, ...kept } = await document(threadId);
		fake.script({ calls: [{ id: "call_gone", name: STEPS, args: {} }] });
		onStep = () => cosmosDatabase().container("threads").delete(threadId, me);
		const unsure: unknown[] = [];
		const restore = beforeThreadPatch((args) => {
			if (screenOf(args) === SCREEN_UNSURE) unsure.push(args);
		});
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		try {
			const events = await run(
				turn(threadId, "Second?", { liveContext: panel("astrolabe") }),
			);
			expect(events.at(-1)).toMatchObject({ type: "error" });
		} finally {
			onStep = undefined;
			restore();
			quiet.mockRestore();
		}
		expect(unsure).toEqual([]);
		// Put back, so the erase at the end reaches its conversation.
		await cosmosDatabase().container("threads").create(kept);
	},
);

t(
	"two turns opened on one screen and finishing out of order leave the thread unsure, never the hash of the one that finished last",
	async () => {
		const threadId = "thread-screen-raced";
		await run(turn(threadId, "First?", { liveContext: panel("sundial") }));
		fake.script({ text: "Slowly.", pace: { beforeMs: 300 } });
		const before = fake.turns().length;
		const slow = run(
			turn(threadId, "Slow?", { liveContext: panel("clepsydra") }),
		);
		// The slow turn is asking the model, its screen read and not yet kept.
		while (fake.turns().length === before) await Bun.sleep(5);
		await run(turn(threadId, "Quick?", { liveContext: panel("hourglass") }));
		expect((await document(threadId)).screenSent).toMatch(/^[0-9a-f]{16}$/);
		expect((await slow).at(-1)).toMatchObject({ type: "finish" });
		expect((await document(threadId)).screenSent).toBe(SCREEN_UNSURE);
		const at = fake.turns().length;
		await run(turn(threadId, "Which?", { liveContext: panel("clepsydra") }));
		expect(screenSentNow(at, "clepsydra")).toBe(true);
	},
);

t(
	"an unchanged screen is sent again once enough turns have passed for the service to have truncated the message that carried it, and not before",
	async () => {
		const threadId = "thread-screen-resent";
		await run(turn(threadId, "First?", { liveContext: panel("planisphere") }));
		const carried: boolean[] = [];
		for (let n = 1; n <= SCREEN_RESEND_TURNS; n++) {
			const at = fake.turns().length;
			await run(
				turn(threadId, `Turn ${n}?`, { liveContext: panel("planisphere") }),
			);
			carried.push(screenSentNow(at, "planisphere"));
			if (n === SCREEN_RESEND_TURNS - 1)
				expect((await document(threadId)).screenSent).toMatch(
					new RegExp(`^[0-9a-f]{16}:${n}$`),
				);
		}
		expect(carried).toEqual(
			Array.from(
				{ length: SCREEN_RESEND_TURNS },
				(_, i) => i === SCREEN_RESEND_TURNS - 1,
			),
		);
		expect((await document(threadId)).screenSent).toMatch(/^[0-9a-f]{16}$/);
	},
);

t(
	"the browser's answers carry the screen their control changed, after them, as a developer message the thread never shows as anybody's words",
	async () => {
		const threadId = "thread-screen-answers";
		const handed = factory.extractor.handed.length;
		fake.script({ calls: [{ id: "call_light", name: SHOW, args: {} }] });
		await run(
			turn(threadId, "Light the shelf.", {
				clientTools: [SHOW],
				liveContext: [{ label: "Open panel", value: "shelf dark" }],
			}),
		);
		const at = fake.turns().length;
		await run(
			turn(threadId, "", {
				clientTools: [SHOW],
				liveContext: [{ label: "Open panel", value: "shelf lit" }],
				messages: [
					{
						id: "t-lit",
						role: "tool",
						toolCallId: "call_light",
						content: "Lit.",
					},
				],
			}),
		);
		const input = fake.turns()[at]?.input ?? [];
		expect(input[0]).toMatchObject({
			type: "function_call_output",
			call_id: "call_light",
		});
		expect(input.at(-1)).toMatchObject({ type: "message", role: "developer" });
		expect(JSON.stringify(input.at(-1))).toContain("Open panel: shelf lit");
		// Kept once, so the next turn on the same screen sends nothing more.
		expect(JSON.stringify(await itemsOf(threadId))).toContain(
			"Open panel: shelf lit",
		);
		const next = fake.turns().length;
		await run(
			turn(threadId, "Thanks.", {
				liveContext: [{ label: "Open panel", value: "shelf lit" }],
			}),
		);
		expect(screenSentNow(next, "shelf lit")).toBe(false);
		// Never anybody's words.
		await factory.settled?.();
		const read = await host.readThread(me, threadId);
		expect(JSON.stringify(read)).not.toContain("live_ui_context");
		expect(read?.title).toBe("Light the shelf.");
		expect(factory.extractor.handed.slice(handed).join("\n")).not.toContain(
			"live_ui_context",
		);
	},
);

t(
	"the thread reads back from its conversation, each message with the time the document kept for it, and pages back to its first",
	async () => {
		for (const said of ["One.", "Two.", "Three."])
			await run(turn("thread-paged", said));
		const thread = await document("thread-paged");
		const read = await host.readThread(me, "thread-paged");
		expect(read?.messages.map((m) => m.text)).toEqual([
			"One.",
			"On the second shelf.",
			"Two.",
			"On the second shelf.",
			"Three.",
			"On the second shelf.",
		]);
		const times = new Map(
			thread.conversation?.itemTimes.map((t) => [t.id, t.at]),
		);
		for (const message of read?.messages ?? [])
			expect(message.createdAt).toBe(times.get(message.id) as string);
		const newest = await host.readThread(me, "thread-paged", { limit: 2 });
		expect(newest?.messages.map((m) => m.text)).toEqual([
			"Three.",
			"On the second shelf.",
		]);
		const older = await host.readThread(me, "thread-paged", {
			limit: 10,
			before: newest?.earlier ?? undefined,
		});
		expect(older?.messages.map((m) => m.text)).toEqual([
			"One.",
			"On the second shelf.",
			"Two.",
			"On the second shelf.",
		]);
		expect(older?.earlier).toBeNull();
	},
);

t(
	"a mixed response's output is in the conversation before its finish reaches anyone, and the browser's answer continues it",
	async () => {
		fake.script({
			calls: [
				{ id: "call_find", name: SHELF, args: { title: "Atlas" } },
				{ id: "call_show", name: SHOW, args: {} },
			],
		});
		const outcome = await host.startTurn(
			turn("thread-held", "Show me the atlas.", { clientTools: [SHOW] }),
		);
		if (outcome.kind !== "started") throw new Error("refused");
		const reader = outcome.events.getReader();
		for (;;) {
			const { value, done } = await reader.read();
			if (done) throw new Error("no finish");
			if (value?.type !== "finish") continue;
			const items = await itemsOf("thread-held");
			expect(
				items.some(
					(i) => i.type === "function_call_output" && i.call_id === "call_find",
				),
			).toBe(true);
			expect(
				items.filter((i) => i.call_id === "call_show").map((i) => i.type),
			).toEqual(["function_call"]);
			break;
		}
		await reader.cancel();
		const answered = await run(
			turn("thread-held", "", {
				clientTools: [SHOW],
				messages: [
					{ id: "t1", role: "tool", toolCallId: "call_show", content: "Lit." },
				],
			}),
		);
		expect(answered.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
		expect(fake.turns().at(-1)?.input).toEqual([
			expect.objectContaining({
				type: "function_call_output",
				call_id: "call_show",
				output: "Lit.",
			}),
		]);
	},
);

t(
	"a reply that ended with a control the host answers leaves no call open in the conversation: beside one of the browser's it is held before the finish, the browser's answers to both continue the turn once, and the person's next words go in behind nothing",
	async () => {
		const before = fake.turns().length;
		const offered = { clientTools: [SHOW, OFFER] };
		fake.script({
			text: "Here is the shelf.",
			calls: [
				{ id: "call_shown", name: SHOW, args: {} },
				{ id: "call_offer_1", name: OFFER, args: {} },
			],
		});
		const first = await run(turn("thread-offered", "Show me.", offered));
		expect(first.at(-1)).toMatchObject({
			type: "finish",
			reason: "tool-calls",
		});
		expect(
			(await itemsOf("thread-offered"))
				.filter((i) => i.type === "function_call_output")
				.map((i) => i.call_id),
		).toEqual(["call_offer_1"]);
		fake.script({
			text: "It is lit.",
			calls: [{ id: "call_offer_2", name: OFFER, args: {} }],
		});
		const answered = await run(
			turn("thread-offered", "", {
				...offered,
				messages: [
					{ id: "t1", role: "tool", toolCallId: "call_shown", content: "Lit." },
					{ id: "t2", role: "tool", toolCallId: "call_offer_1", content: "" },
				],
			}),
		);
		expect(answered.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
		// The service is given the one answer it lacks.
		expect(fake.turns().at(-1)?.input).toEqual([
			expect.objectContaining({ call_id: "call_shown", output: "Lit." }),
		]);
		expect(fake.turns().length - before).toBe(2);
		expect(
			(await itemsOf("thread-offered"))
				.filter((i) => i.type === "function_call_output")
				.map((i) => i.call_id),
		).toEqual(["call_offer_1", "call_shown", "call_offer_2"]);
		// A client that answers the last offer too is asked nothing, and nothing is written.
		expect(
			await run(
				turn("thread-offered", "", {
					...offered,
					messages: [
						{ id: "t3", role: "tool", toolCallId: "call_offer_2", content: "" },
					],
				}),
			),
		).toEqual([expect.objectContaining({ type: "finish", reason: "stop" })]);
		expect(fake.turns().length - before).toBe(2);
		const next = await run(turn("thread-offered", "And the globe?", offered));
		expect(next.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
		expect(JSON.stringify(fake.turns().at(-1)?.input)).not.toContain(
			"not_answered",
		);
	},
);

t(
	"a step limit holds the last step's outputs, and words from a person whose browser never answered close the call",
	async () => {
		const undo = factory.editAgent({ foundry: { maxSteps: 1 } });
		try {
			// Words beside the call: a wordless turn at the limit is asked once more.
			fake.script({
				text: "Going.",
				calls: [{ id: "call_step", name: STEPS, args: {} }],
			});
			const events = await run(turn("thread-steps", "Keep going."));
			expect(events.at(-1)).toMatchObject({
				type: "finish",
				reason: "max-steps",
			});
		} finally {
			undo();
		}
		expect(
			(await itemsOf("thread-steps"))
				.filter((i) => i.call_id === "call_step")
				.map((i) => i.type),
		).toEqual(["function_call", "function_call_output"]);
		fake.script({ calls: [{ id: "call_open", name: SHOW, args: {} }] });
		await run(turn("thread-steps", "Light it.", { clientTools: [SHOW] }));
		const events = await run(turn("thread-steps", "Never mind."));
		expect(events.at(-1)).toMatchObject({ type: "finish" });
		expect(fake.turns().at(-1)?.input[0]).toMatchObject({
			type: "function_call_output",
			call_id: "call_open",
			output: JSON.stringify({ error: "not_answered" }),
		});
	},
);

t(
	"a picture is input to its turn and then deleted from the conversation, with the response it went to; a purge that fails is reported, never the turn",
	async () => {
		const picture = (text: string): TurnInput["messages"] => [
			{
				id: crypto.randomUUID(),
				role: "user",
				content: [
					{ type: "text", text },
					{
						type: "image",
						data: "data:image/png;base64,iVBORw0KGgoAAA",
						mediaType: "image/png",
					},
				],
			},
		];
		await run(turn("thread-picture", "", { messages: picture("This map?") }));
		expect(JSON.stringify(fake.turns().at(-1)?.input)).toContain(
			"iVBORw0KGgoAAA",
		);
		const items = JSON.stringify(await itemsOf("thread-picture"));
		expect(items).not.toContain("iVBORw0KGgoAAA");
		expect(items).toContain("[picture: shown once, not kept]");
		const [first] = (await document("thread-picture")).conversation
			?.responseIds ?? [""];
		expect(fake.state.responses.has(first ?? "")).toBe(false);
		// What the delete reached is still in the service's run state: the limit the documentation names.
		expect(JSON.stringify(fake.state.retained)).toContain("iVBORw0KGgoAAA");
		expect(
			(await host.readThread(me, "thread-picture"))?.messages[0],
		).toMatchObject({ text: "This map?", imageSlots: 1 });

		fake.failWhen(
			(method, path) => method === "DELETE" && path.includes("/items/"),
			500,
		);
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		try {
			const codes = await reported(() =>
				run(turn("thread-picture", "", { messages: picture("And this?") })),
			);
			expect(codes).toContainEqual(
				expect.objectContaining({
					"problem.code": "agent.history.picture_kept",
				}),
			);
		} finally {
			fake.failWhen(null);
			quiet.mockRestore();
		}
		expect(
			(await host.readThread(me, "thread-picture"))?.messages.at(-1),
		).toMatchObject({ role: "assistant", text: "On the second shelf." });
	},
);

t(
	"a picture is deleted from the conversation even when the turn's record could not be written",
	async () => {
		const picture = (text: string): TurnInput["messages"] => [
			{
				id: crypto.randomUUID(),
				role: "user",
				content: [
					{ type: "text", text },
					{
						type: "image",
						data: "data:image/png;base64,iVBORw0KGgoBBB",
						mediaType: "image/png",
					},
				],
			},
		];
		await run(turn("thread-picture-unrecorded", "The codename is Heron."));
		// The thread's record refuses every write from here: the settle cannot record the turn.
		const real = cosmosDatabase();
		setCosmosDatabase({
			verify: (d) => real.verify(d),
			container: (name) =>
				new Proxy(real.container(name), {
					get(target, field) {
						const value = Reflect.get(target, field);
						if (name !== "threads" || field !== "patch")
							return typeof value === "function" ? value.bind(target) : value;
						return async () => {
							throw new Error("the account is throttled");
						};
					},
				}),
		});
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		try {
			await run(
				turn("thread-picture-unrecorded", "", {
					messages: picture("This map?"),
				}),
			);
		} finally {
			setCosmosDatabase(real);
			quiet.mockRestore();
		}
		const items = JSON.stringify(await itemsOf("thread-picture-unrecorded"));
		expect(items).not.toContain("iVBORw0KGgoBBB");
		expect(items).toContain("[picture: shown once, not kept]");
	},
);

t(
	"a conversation past its time to live is renewed by the next turn, which answers; the old one is kept for a delete to reach",
	async () => {
		await run(turn("thread-expired", "The codename is Heron."));
		const before = await document("thread-expired");
		const expired = before.conversation?.id ?? "";
		fake.expire(expired);
		const quiet = spyOn(console, "warn").mockImplementation(() => {});
		let events: TurnEvent[] = [];
		try {
			const codes = await reported(async () => {
				events = await run(turn("thread-expired", "Still there?"));
			});
			expect(codes).toContainEqual(
				expect.objectContaining({
					"problem.code": "agent.history.conversation_expired",
				}),
			);
		} finally {
			quiet.mockRestore();
		}
		expect(events.at(-1)).toMatchObject({ type: "finish" });
		const after = await document("thread-expired");
		expect(after.conversation?.id).not.toBe(expired);
		expect(after.conversation?.former).toEqual([expired]);
		expect(after.conversation?.responseIds).toEqual([
			...(before.conversation?.responseIds ?? []),
			expect.any(String),
		]);
		// The earlier messages went with it.
		expect(
			(await host.readThread(me, "thread-expired"))?.messages.map(
				(m) => m.text,
			),
		).toEqual(["Still there?", "On the second shelf."]);
	},
);

t(
	"a thread stays in the store it was made in when the setting changes; the setting decides only new threads",
	async () => {
		const toOwn = factory.editAgent({ history: { store: "own" } });
		try {
			await run(turn("thread-kept", "Back on the conversation?"));
			expect((await document("thread-kept")).store).toBe("foundry");
			expect(fake.turns().at(-1)?.body.store).toBe(true);
			await run(turn("thread-made-own", "A new one."));
			expect((await document("thread-made-own")).store).toBe("own");
			expect(fake.turns().at(-1)?.body).toMatchObject({ store: false });
		} finally {
			toOwn();
		}
		await run(turn("thread-made-own", "And again."));
		expect(fake.turns().at(-1)?.body).toMatchObject({ store: false });
		expect(fake.turns().at(-1)?.body).not.toHaveProperty("conversation");
		expect(
			(await host.readThread(me, "thread-made-own"))?.messages.map(
				(m) => m.text,
			),
		).toEqual([
			"A new one.",
			"On the second shelf.",
			"And again.",
			"On the second shelf.",
		]);
	},
);

t(
	"the own memory store extracts from a thread on the service's conversations",
	async () => {
		const handed = factory.extractor.handed.length;
		await run(turn("thread-remembered", "I collect sea charts."));
		await factory.settled?.();
		expect(factory.extractor.handed.slice(handed).join("\n")).toContain(
			"I collect sea charts.",
		);
		expect((await host.readMemory(me)).items.map((i) => i.content)).toContain(
			REMEMBERED,
		);
	},
);

t(
	"an erase calls every delete — each response, each item, the conversation and the one it replaced — and a failing one keeps the thread for the retry",
	async () => {
		const threads = ["thread-kept", "thread-expired", "thread-paged"];
		const documents = await Promise.all(threads.map(document));
		fake.failWhen(
			(method, path) =>
				method === "DELETE" && path.startsWith("/openai/v1/responses/"),
			500,
		);
		try {
			const codes = await reported(async () => {
				await expect(host.eraseResource(me)).rejects.toThrow();
			});
			expect(codes).toContainEqual(
				expect.objectContaining({
					"problem.code": "agent.erase.incomplete",
					"problem.reason": "history_delete_failed",
				}),
			);
		} finally {
			fake.failWhen(null);
		}
		// Nothing was taken off the index for a thread whose messages are still on the service.
		expect((await host.listThreads(me)).threads.length).toBeGreaterThanOrEqual(
			threads.length,
		);
		const report = await host.eraseResource(me);
		expect(report.threads).toBeGreaterThanOrEqual(threads.length);
		expect(await host.listThreads(me)).toEqual({ threads: [], next: null });
		const deletes = fake.deletes();
		for (const thread of documents) {
			const record = thread.conversation;
			for (const responseId of record?.responseIds ?? [])
				expect(deletes).toContain(`DELETE /openai/v1/responses/${responseId}`);
			for (const id of [record?.id, ...(record?.former ?? [])])
				expect(deletes).toContain(`DELETE /openai/v1/conversations/${id}`);
			expect(fake.state.conversations.has(record?.id ?? "")).toBe(false);
		}
		// Every item went through the API one by one.
		expect(deletes.filter((d) => d.includes("/items/")).length).toBeGreaterThan(
			0,
		);
		for (const items of fake.state.items.values()) expect(items).toEqual([]);
	},
);
