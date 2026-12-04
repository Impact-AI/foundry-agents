import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { fakeConfigStore } from "@platform/config/testing";
import { cosmosDatabase, setCosmosDatabase } from "@platform/cosmos";
import { providerFetch, setProviderFetch } from "@platform/llm";
import {
	DEFAULT_LIMITS,
	keys,
	meterCall,
	peekCredits,
	resetMeteringKeyPrefix,
	setMeteringKeyPrefix,
	usageSubject,
} from "@platform/metering";
import {
	problemChannel,
	type UsageLine,
	usageChannel,
} from "@platform/observability";
import { PERSONALIZATION_OPENING } from "@platform/prompt";
import { REDIS_AVAILABLE } from "@platform/redis/testing";
import { z } from "zod";
import type { TurnEvent, TurnInput } from "../index";
import {
	type AgentProduct,
	productTool,
	type SkillSource,
	WEB_SEARCH,
} from "../index";
import { resetAgentSettings } from "../settings";
import { createFoundryAgentHost, type FoundryAgentHost } from "./host";
import { openThread } from "./open-thread";
import { FAKE_RAI_POLICY, type FakeFoundry } from "./testing/fake-foundry";
import { FAKE_USAGE } from "./testing/fake-responses";
import { foundryParityFactory, REMEMBERED } from "./testing/parity-factory";
import { readThreadDocument } from "./threads";
import { resetCacheBreakpoints } from "./turn/loop";

/**
 * What the parity suite cannot see, on the stand-in service: the version a
 * turn runs on and what it holds, the requests the host sends and the ones
 * it never does — every response with `store: false`, given the thread's
 * history from this deployment's database — the controls answered here,
 * the write a mixed response holds before its `finish`, a picture that is
 * input to its turn and kept nowhere, web search, the skills pinned into a
 * version, and everything an erase must reach.
 */

const SHELF = "shelf";
const SHOW = "showShelf";
const HIDE = "hideShelf";
const OFFER = "offerNext";
const CLEAR = "clearShelf";
const STEPS = "steps";

const product: AgentProduct = {
	agentId: "sample",
	serviceName: "sample-agent",
	toolKeys: [SHELF, STEPS, WEB_SEARCH],
	persona: async () => "# CORE IDENTITY\nYou are the {{sample}} assistant.",
	guardrails: () => "You decline anything outside the sample's scope.",
	behaviour: ({ surface }) => `On the ${surface} surface, answer in one line.`,
	tools: ({ enabledTools }) => ({
		...(enabledTools.includes(SHELF)
			? {
					[SHELF]: productTool({
						description: "Find the shelf a book is on.",
						parameters: z.object({ title: z.string().min(1) }),
						execute: async ({ title }) => ({ title, shelf: "the second" }),
						// The book found is the document the answer drew on.
						sources: ({ title }) => [{ id: `book-${title}`, title }],
					}),
				}
			: {}),
		[STEPS]: productTool({
			description: "Take one more step.",
			parameters: z.object({}),
			execute: async () => "stepped",
		}),
	}),
	clientTools: [
		{
			name: SHOW,
			description: "Light up a shelf.",
			parameters: { type: "object", properties: {} },
		},
		{
			name: HIDE,
			description: "Dim a shelf.",
			parameters: { type: "object", properties: {} },
		},
		{
			name: OFFER,
			description: "Offer what to ask next.",
			parameters: { type: "object", properties: {} },
			// The host's to answer: the browser runs it, and nobody reads its result.
			answer: "",
		},
		{
			name: CLEAR,
			description: "Clear the shelf.",
			parameters: { type: "object", properties: {} },
			// The host's to answer too, and the whole of what was asked for.
			answer: "Shelf cleared.",
		},
	],
	skills: async () => skills,
};

/** What the operator's store answers this turn; a test edits it as an operator would. */
const SKILLS: SkillSource[] = [
	{
		name: "shelf-finder",
		description: "Use when a book is lost.",
		instructions: "Call `shelf` first.",
		requiresTools: [SHELF],
	},
	{
		name: "voice-only",
		description: "Use when speaking.",
		instructions: "Speak briefly.",
		surfaces: ["voice"],
	},
];
let skills: SkillSource[] = SKILLS;

// The own memory store: its race is this file's; the Foundry store's is `memory.test.ts`'s.
const factory = foundryParityFactory({ memory: "own" });
const RUN = REDIS_AVAILABLE;
const t = test.skipIf(!RUN);
let host: FoundryAgentHost;
let fake: FakeFoundry;
let me = "";
let other = "";

async function drain(
	outcome: Awaited<ReturnType<FoundryAgentHost["startTurn"]>>,
) {
	expect(outcome.kind).toBe("started");
	const events: TurnEvent[] = [];
	if (outcome.kind !== "started") return events;
	const reader = outcome.events.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return events;
		events.push(value);
	}
}

function turn(
	overrides: Partial<TurnInput> = {},
	content = "Where is the atlas?",
): TurnInput {
	return {
		resourceId: me,
		threadId: "thread-impl",
		messages: [{ id: crypto.randomUUID(), role: "user", content }],
		surface: "web",
		languageName: "English",
		caller: { oid: me, groups: [], tier: "base" },
		...overrides,
	};
}

const run = async (input: TurnInput) => drain(await host.startTurn(input));

/** The line that closes the note after the person's message. */
const REMINDER = (language: string) =>
	`Reply in ${language}, as your instructions set, unless the person has asked you in so many words to switch language.`;

/** A response's input without part three's developer messages: the thread's items and the turn's. */
const threadItems = (input: readonly Record<string, unknown>[] = []) =>
	input.filter((item) => item.role !== "developer");

/** A thread's history as this deployment's database holds it, oldest first. */
async function history(threadId: string, resourceId = me) {
	const documents = await cosmosDatabase()
		.container("messages")
		.query<{
			id: string;
			seq: number;
			threadId: string;
			item: Record<string, unknown>;
		}>(
			{
				query:
					"SELECT * FROM c WHERE c.threadId = @threadId ORDER BY c.seq ASC",
				parameters: [{ name: "@threadId", value: threadId }],
			},
			resourceId,
		);
	return documents.map((d) => d.item);
}

beforeAll(async () => {
	if (!RUN) return;
	host = (await factory.create(product)) as FoundryAgentHost;
	fake = factory.fake();
	await host.start();
	({ resourceId: me } = await factory.person());
	({ resourceId: other } = await factory.person());
	factory.answer("On the second shelf.");
});

afterAll(async () => {
	if (!RUN) return;
	await host.stop();
	await factory.teardown();
});

t(
	"the memory store the operator's document names is the one the host runs: here the deployment's own",
	async () => {
		expect((await host.memory.selected()).kind).toBe("own");
		expect(host.memory.kind).toBe("own");
	},
);

t(
	"a turn runs on a version that holds parts one and two, every control and tool, the fitting skills and the guardrail, and sends none of it",
	async () => {
		await run(turn());
		const seen = fake.turns().at(-1);
		const versions = fake.state.agents.get("sample") ?? [];
		expect(versions).toHaveLength(1);
		const definition = versions[0]?.definition as Record<string, unknown>;
		expect(definition.instructions).toMatch(
			/\{ \{sample\}\} assistant[\s\S]*\n\n\{\{personalization\}\}$/,
		);
		expect(definition.structured_inputs).toEqual({
			personalization: expect.objectContaining({
				schema: { type: "string" },
				required: true,
			}),
		});
		expect(
			(definition.tools as { type: string; name?: string }[]).map(
				(t) => t.name ?? t.type,
			),
		).toEqual([
			SHOW,
			HIDE,
			OFFER,
			CLEAR,
			"web_search",
			SHELF,
			STEPS,
			"readSkill",
		]);
		expect(definition).not.toHaveProperty("skills");
		const reader = (
			definition.tools as { name?: string; description?: string }[]
		).find((t) => t.name === "readSkill");
		expect(reader?.description).toContain(
			"- shelf-finder: Use when a book is lost.",
		);
		expect(reader?.description).not.toContain("voice-only");
		expect(definition.rai_config).toEqual({
			rai_policy_name: FAKE_RAI_POLICY,
		});
		expect(versions[0]?.metadata.hash).toMatch(/^[0-9a-f]{32}$/);
		// What the version decides is never sent with a response; who is asking is. Nothing is kept by the service.
		expect(Object.keys(seen?.body ?? {}).sort()).toEqual(
			[
				"agent_reference",
				"include",
				"input",
				"store",
				"stream",
				"structured_inputs",
				"truncation",
			].sort(),
		);
		expect(seen?.body.store).toBe(false);
		expect(seen?.body.include).toEqual(["reasoning.encrypted_content"]);
		// Of part three, the instructions carry the date and the language, last; who the person is is input.
		expect(seen?.instructions).toContain("TODAY IS");
		expect(
			seen?.instructions.endsWith("</person_language>\n</personalization>"),
		).toBe(true);
		expect(seen?.instructions).not.toContain("THEIR NAME");
		expect(JSON.stringify(seen?.input[1])).toContain("THEIR NAME");
	},
);

t(
	"one version per definition across hosts, a new one when the operator's words change, and the prune keeps the newest",
	async () => {
		const second = createFoundryAgentHost(product);
		expect(await second.prime(["web"])).toEqual({
			versions: ["1"],
			voice: {},
			pruned: 0,
		});
		await run(turn({ surface: "voice" }));
		const versions = (fake.state.agents.get("sample") ?? []).map(
			(v) => v.version,
		);
		expect(versions).toEqual(["1", "2"]);
		const voice = fake.state.agents.get("sample")?.[1]?.definition as {
			tools: { name?: string; parameters?: unknown }[];
		};
		expect(
			JSON.stringify(voice.tools.find((t) => t.name === "readSkill")),
		).toContain('"enum":["shelf-finder","voice-only"]');
	},
);

t(
	"a version pruned under a replica that still pins it is made again, and the turn answers",
	async () => {
		const pinned = fake.turns().at(-1)?.agent.version ?? "-";
		fake.state.agents.set(
			"sample",
			(fake.state.agents.get("sample") ?? []).filter(
				(v) => v.version !== pinned,
			),
		);
		const events = await run(turn({ surface: "voice" }));
		expect(events.at(-1)).toMatchObject({ type: "finish" });
		expect(fake.turns().at(-1)?.agent.version).not.toBe(pinned);
	},
);

t(
	"a control this client did not register is answered here, and the turn carries on",
	async () => {
		fake.script({ calls: [{ id: "call_hide", name: HIDE, args: {} }] });
		const events = await run(turn({ clientTools: [SHOW] }));
		expect(events.filter((e) => e.type === "tool-result")).toEqual([
			expect.objectContaining({
				name: HIDE,
				result: expect.objectContaining({ error: "not_available" }),
				isError: true,
				runsOn: "server",
			}),
		]);
		expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
		expect(JSON.stringify(fake.turns().at(-1)?.input)).toContain(
			"not_available",
		);
	},
);

t(
	"a reply that wrote its words and then called only an unregistered control ends there, said once",
	async () => {
		const before = fake.turns().length;
		fake.script({
			text: "The atlas is on the second shelf.",
			calls: [{ id: "call_hide_after", name: HIDE, args: {} }],
		});
		const events = await run(
			turn({ threadId: "thread-said-once", clientTools: [SHOW] }),
		);
		expect(fake.turns().length - before).toBe(1);
		expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
		expect(
			events
				.filter((e) => e.type === "text")
				.map((e) => (e as { text: string }).text)
				.join(""),
		).toBe("The atlas is on the second shelf.");
		expect(events.filter((e) => e.type === "tool-result")).toEqual([
			expect.objectContaining({ name: HIDE, isError: true }),
		]);
		const kept = await history("thread-said-once");
		expect(
			kept.filter((i) => i.type === "message" && i.role === "assistant"),
		).toHaveLength(1);
		expect(
			kept.filter((i) => i.call_id === "call_hide_after").map((i) => i.type),
		).toEqual(["function_call", "function_call_output"]);
	},
);

t(
	"a model that keeps calling an unregistered control is asked once without tools, and the turn ends in words",
	async () => {
		const before = fake.turns().length;
		fake.respond((seen) =>
			seen.body.tool_choice === "none"
				? { text: "The atlas is on the second shelf." }
				: {
						calls: [
							{ id: `call_hide_${seen.input.length}`, name: HIDE, args: {} },
						],
					},
		);
		try {
			const events = await run(
				turn({ threadId: "thread-words-at-last", clientTools: [SHOW] }),
			);
			expect(
				events
					.filter((e) => e.type === "text")
					.map((e) => (e as { text: string }).text)
					.join(""),
			).toBe("The atlas is on the second shelf.");
			expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
			const asked = fake.turns().slice(before);
			expect(asked.map((seen) => seen.body.tool_choice)).toEqual([
				undefined,
				"none",
			]);
		} finally {
			fake.state.responder = null;
		}
	},
);

t(
	"a mixed response's held output is in the history before its finish reaches anyone",
	async () => {
		fake.script({
			calls: [
				{ id: "call_find", name: SHELF, args: { title: "Atlas" } },
				{ id: "call_show", name: SHOW, args: {} },
			],
		});
		const outcome = await host.startTurn(
			turn({ threadId: "thread-held", clientTools: [SHOW] }),
		);
		if (outcome.kind !== "started") throw new Error("refused");
		const reader = outcome.events.getReader();
		for (;;) {
			const { value } = await reader.read();
			if (value?.type !== "finish") continue;
			const kept = await history("thread-held");
			expect(
				kept.some(
					(i) => i.type === "function_call_output" && i.call_id === "call_find",
				),
			).toBe(true);
			// The browser's call is the one left open, for its answer to continue the turn.
			expect(
				kept.filter((i) => i.call_id === "call_show").map((i) => i.type),
			).toEqual(["function_call"]);
			break;
		}
		await reader.cancel();
	},
);

t(
	"a turn the browser's answer continues is given the model's reasoning back under the id the service gave it, and answers",
	async () => {
		fake.script({
			reasoning: ["The shelf should light up."],
			calls: [{ id: "call_light", name: SHOW, args: {} }],
		});
		const asked = await run(
			turn({ threadId: "thread-reasoned", clientTools: [SHOW] }),
		);
		expect(asked.at(-1)).toMatchObject({
			type: "finish",
			reason: "tool-calls",
		});
		const answered = await run(
			turn({
				threadId: "thread-reasoned",
				clientTools: [SHOW],
				messages: [
					{ id: "t1", role: "tool", toolCallId: "call_light", content: "Lit." },
				],
			}),
		);
		expect(answered.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
		const given = fake.turns().at(-1)?.input ?? [];
		const reasoning = given.find((i) => i.type === "reasoning");
		expect(reasoning).toMatchObject({
			id: expect.stringMatching(/^rs/),
			encrypted_content: expect.any(String),
		});
		// Kept under its own id beside the host's, so it can be given back.
		expect(
			(await history("thread-reasoned")).find((i) => i.type === "reasoning"),
		).toMatchObject({ service_id: reasoning?.id });
	},
);

t(
	"a model that ends every reply with a control is asked again only as often as the step limit allows: past it the browser's answers are kept, the run ends with no call open, and the person's next words are answered",
	async () => {
		const quiet = spyOn(console, "warn").mockImplementation(() => {});
		const codes: unknown[] = [];
		problemChannel.setSink((line) => codes.push(line.attributes));
		const before = fake.turns().length;
		let replies = 0;
		fake.respond(() => {
			replies += 1;
			return {
				text: `Line ${replies}.`,
				calls: [{ id: `call_again_${replies}`, name: SHOW, args: {} }],
			};
		});
		const thread = { threadId: "thread-continued", clientTools: [SHOW] };
		try {
			const first = await run(turn(thread));
			expect(first.at(-1)).toMatchObject({
				type: "finish",
				reason: "tool-calls",
			});
			// The browser answers every call the moment its run ends, as the chat client does.
			const ends: TurnEvent[][] = [];
			for (let answer = 1; answer <= 6; answer += 1)
				ends.push(
					await run(
						turn({
							...thread,
							messages: [
								{
									id: `t${answer}`,
									role: "tool",
									toolCallId: `call_again_${answer}`,
									content: "Lit.",
								},
							],
						}),
					),
				);
			// `foundry.maxSteps` is 6 and bounds the runs: the person's and five the browser started, one response each here.
			expect(fake.turns().length - before).toBe(6);
			expect(ends.slice(0, 5).map((events) => events.at(-1))).toEqual(
				Array.from({ length: 5 }, () =>
					expect.objectContaining({ type: "finish", reason: "tool-calls" }),
				),
			);
			// The sixth says nothing and leaves nothing for the browser to answer.
			expect(ends[5]).toEqual([
				expect.objectContaining({ type: "finish", reason: "stop" }),
			]);
			expect(
				(await history("thread-continued"))
					.filter((i) => i.call_id === "call_again_6")
					.map((i) => i.type),
			).toEqual(["function_call", "function_call_output"]);
			expect(codes).toEqual([
				expect.objectContaining({
					"problem.code": "agent.turn.continuations_spent",
				}),
			]);
			// A turn with nothing more to answer is refused as any other is.
			const refused = await host.startTurn(
				turn({
					...thread,
					messages: [
						{
							id: "t7",
							role: "tool",
							toolCallId: "call_again_6",
							content: "Lit.",
						},
					],
				}),
			);
			expect(refused).toMatchObject({
				kind: "refused",
				refusal: { code: "turn.invalid" },
			});
			// The person's next words begin a count of their own.
			fake.state.responder = null;
			const next = await run(turn(thread, "And the globe?"));
			expect(next.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
			expect(JSON.stringify(fake.turns().at(-1)?.input)).not.toContain(
				"not_answered",
			);
		} finally {
			fake.state.responder = null;
			quiet.mockRestore();
			problemChannel.setSink(null);
		}
	},
);

t(
	"a reply that wrote its words and ended with a control the host answers is one response: the browser is given the call and no result, nothing is left open, a client that answers it all the same is asked nothing, and the person's next words are admitted",
	async () => {
		const codes: unknown[] = [];
		problemChannel.setSink((line) => codes.push(line.attributes));
		const before = fake.turns().length;
		const thread = { threadId: "thread-offered", clientTools: [SHOW, OFFER] };
		try {
			fake.script({
				text: "The atlas is on the second shelf.",
				calls: [{ id: "call_offer", name: OFFER, args: {} }],
			});
			const events = await run(turn(thread));
			expect(fake.turns().length - before).toBe(1);
			expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
			// The call reaches the browser, which runs it; a result would stop it from running.
			expect(events.filter((e) => e.type === "tool-call")).toEqual([
				expect.objectContaining({ name: OFFER, runsOn: "client" }),
			]);
			expect(events.filter((e) => e.type === "tool-result")).toEqual([]);
			expect(
				(await history("thread-offered"))
					.filter((i) => i.call_id === "call_offer")
					.map((i) => [i.type, i.output]),
			).toEqual([
				["function_call", undefined],
				["function_call_output", ""],
			]);
			// A client that starts a run on the result it has: no response is asked for.
			const again = await run(
				turn({
					...thread,
					messages: [
						{ id: "t1", role: "tool", toolCallId: "call_offer", content: "" },
					],
				}),
			);
			expect(again).toEqual([
				expect.objectContaining({ type: "finish", reason: "stop" }),
			]);
			expect(fake.turns().length - before).toBe(1);
			expect(codes).toEqual([]);
			const next = await run(turn(thread, "And the globe?"));
			expect(next.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
			expect(fake.turns().length - before).toBe(2);
			const given = JSON.stringify(fake.turns().at(-1)?.input);
			expect(given).toContain("call_offer");
			expect(given).not.toContain("not_answered");
			expect(
				(await history("thread-offered")).filter(
					(i) => i.call_id === "call_offer",
				),
			).toHaveLength(2);
		} finally {
			problemChannel.setSink(null);
		}
	},
);

t(
	"a reply that put something on the stage and ended with a control the host answers is continued once: the browser's answers to both are taken, the model is asked again, and that reply ends the turn",
	async () => {
		const before = fake.turns().length;
		const thread = { threadId: "thread-shown", clientTools: [SHOW, OFFER] };
		fake.script({
			text: "Here is the shelf.",
			calls: [
				{ id: "call_shown", name: SHOW, args: {} },
				{ id: "call_offer_1", name: OFFER, args: {} },
			],
		});
		const first = await run(turn(thread));
		expect(first.at(-1)).toMatchObject({
			type: "finish",
			reason: "tool-calls",
		});
		// Only the control whose answer is the browser's is left open.
		expect(
			(await history("thread-shown"))
				.filter((i) => i.type === "function_call_output")
				.map((i) => i.call_id),
		).toEqual(["call_offer_1"]);
		// The browser answers every call of the message it ran, in one run.
		fake.script({
			text: "It is lit.",
			calls: [{ id: "call_offer_2", name: OFFER, args: {} }],
		});
		const answered = await run(
			turn({
				...thread,
				messages: [
					{ id: "t1", role: "tool", toolCallId: "call_shown", content: "Lit." },
					{ id: "t2", role: "tool", toolCallId: "call_offer_1", content: "" },
				],
			}),
		);
		expect(answered.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
		expect(fake.turns().length - before).toBe(2);
		const kept = await history("thread-shown");
		// Each call has one output: the host's for the offers, the browser's for the shelf.
		expect(
			kept
				.filter((i) => i.type === "function_call_output")
				.map((i) => [i.call_id, i.output]),
		).toEqual([
			["call_offer_1", ""],
			["call_shown", "Lit."],
			["call_offer_2", ""],
		]);
		// Nothing is open: an answer to the second offer alone asks nothing.
		expect(
			await run(
				turn({
					...thread,
					messages: [
						{ id: "t3", role: "tool", toolCallId: "call_offer_2", content: "" },
					],
				}),
			),
		).toEqual([expect.objectContaining({ type: "finish", reason: "stop" })]);
		expect(fake.turns().length - before).toBe(2);
		// The shelf's answer is not taken twice.
		expect(
			await host.startTurn(
				turn({
					...thread,
					messages: [
						{
							id: "t4",
							role: "tool",
							toolCallId: "call_shown",
							content: "Lit.",
						},
					],
				}),
			),
		).toMatchObject({ kind: "refused", refusal: { code: "turn.invalid" } });
	},
);

t(
	"a control the host answers, called before any words, is answered inside the run and the model goes on to its words; one the browser answers still ends the run for the browser",
	async () => {
		const before = fake.turns().length;
		fake.respond((seen) =>
			JSON.stringify(seen.input).includes("call_offer_first")
				? { text: "The atlas is on the second shelf." }
				: { calls: [{ id: "call_offer_first", name: OFFER, args: {} }] },
		);
		try {
			const events = await run(
				turn({ threadId: "thread-offer-first", clientTools: [SHOW, OFFER] }),
			);
			expect(fake.turns().length - before).toBe(2);
			expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
			expect(events.filter((e) => e.type === "tool-result")).toEqual([]);
		} finally {
			fake.state.responder = null;
		}
		fake.script({ calls: [{ id: "call_show_first", name: SHOW, args: {} }] });
		const shown = await run(
			turn({ threadId: "thread-show-first", clientTools: [SHOW, OFFER] }),
		);
		expect(shown.at(-1)).toMatchObject({
			type: "finish",
			reason: "tool-calls",
		});
	},
);

t(
	"a response that called only controls the host answers ends the run when the run already has its words, or when a control's answer has words of its own: neither is asked again",
	async () => {
		const clientTools = [SHOW, OFFER, CLEAR];
		// The words came with a call to the backend's tool; the offer follows alone.
		let before = fake.turns().length;
		fake.script(
			{
				text: "The atlas is on the second shelf.",
				calls: [{ id: "call_walk_said", name: STEPS, args: {} }],
			},
			{ calls: [{ id: "call_offer_after", name: OFFER, args: {} }] },
		);
		const offered = await run(
			turn({ threadId: "thread-offer-after", clientTools }),
		);
		expect(fake.turns().length - before).toBe(2);
		expect(offered.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
		// A cleared shelf is the reply: no words were asked for.
		before = fake.turns().length;
		fake.script({ calls: [{ id: "call_clear", name: CLEAR, args: {} }] });
		const cleared = await run(
			turn({ threadId: "thread-cleared", clientTools }, "Clear the shelf."),
		);
		expect(fake.turns().length - before).toBe(1);
		expect(cleared.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
		expect(
			(await history("thread-cleared"))
				.filter((i) => i.call_id === "call_clear")
				.map((i) => [i.type, i.output]),
		).toEqual([
			["function_call", undefined],
			["function_call_output", "Shelf cleared."],
		]);
	},
);

t(
	"a call to a control the host answers that the thread still holds open, left by a host that answered none itself, is the browser's to answer: its result is taken and the model is asked",
	async () => {
		const { appendHistory } = await import("./history");
		const thread = { threadId: "thread-left-open", clientTools: [SHOW, OFFER] };
		await run(turn(thread));
		await appendHistory(me, thread.threadId, [
			{
				item: {
					type: "function_call",
					call_id: "call_offer_open",
					name: OFFER,
					arguments: "{}",
				},
			},
		]);
		const before = fake.turns().length;
		const answered = await run(
			turn({
				...thread,
				messages: [
					{
						id: "t1",
						role: "tool",
						toolCallId: "call_offer_open",
						content: "",
					},
				],
			}),
		);
		expect(answered.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
		expect(fake.turns().length - before).toBe(1);
		expect(JSON.stringify(fake.turns().at(-1)?.input)).toContain(
			"call_offer_open",
		);
	},
);

t(
	"a run that wrote more items than one read takes is still the first on the person's message: the browser's answer to its control is read back to that message, and the model is asked",
	async () => {
		const { appendHistory } = await import("./history");
		const codes: unknown[] = [];
		problemChannel.setSink((line) => codes.push(line.attributes));
		const thread = { threadId: "thread-long-run", clientTools: [SHOW] };
		try {
			await run(turn(thread));
			// What one run leaves when every response called the backend's tools: sixty calls and their outputs, then the control.
			await appendHistory(me, thread.threadId, [
				...Array.from({ length: 60 }, (_, i) => [
					{
						item: {
							type: "function_call" as const,
							call_id: `call_walk_${i}`,
							name: STEPS,
							arguments: "{}",
						},
					},
					{
						item: {
							type: "function_call_output" as const,
							call_id: `call_walk_${i}`,
							output: "stepped",
						},
					},
				]).flat(),
				{
					item: {
						type: "function_call",
						call_id: "call_show_far",
						name: SHOW,
						arguments: "{}",
					},
				},
			]);
			const before = fake.turns().length;
			const answered = await run(
				turn({
					...thread,
					messages: [
						{
							id: "t1",
							role: "tool",
							toolCallId: "call_show_far",
							content: "Lit.",
						},
					],
				}),
			);
			expect(fake.turns().length - before).toBe(1);
			expect(answered.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
			expect(codes).toEqual([]);
		} finally {
			problemChannel.setSink(null);
		}
	},
);

t(
	"words from a person whose browser never answered close the open call, and the turn runs",
	async () => {
		fake.script({ calls: [{ id: "call_never", name: SHOW, args: {} }] });
		await run(turn({ threadId: "thread-unanswered", clientTools: [SHOW] }));
		const events = await run(
			turn(
				{ threadId: "thread-unanswered", clientTools: [SHOW] },
				"Never mind.",
			),
		);
		expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
		expect(JSON.stringify(fake.turns().at(-1)?.input)).toContain(
			"not_answered",
		);
	},
);

t(
	"a run that fails after a backend tool ran keeps the call with its output, and the person's next words read on from both",
	async () => {
		fake.script(
			{ calls: [{ id: "call_lost", name: STEPS, args: {} }] },
			// The step that would have answered from the output never completes.
			{ status: 400 },
		);
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		try {
			const failed = await run(turn({ threadId: "thread-lost" }));
			expect(failed.at(-1)).toEqual({ type: "error", code: "turn.failed" });
		} finally {
			quiet.mockRestore();
		}
		const events = await run(turn({ threadId: "thread-lost" }, "And now?"));
		expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
		const input = fake.turns().at(-1)?.input ?? [];
		const call = input.findIndex(
			(i) => i.type === "function_call" && i.call_id === "call_lost",
		);
		expect(call).toBeGreaterThan(0);
		expect(input[call + 1]).toMatchObject({
			type: "function_call_output",
			call_id: "call_lost",
			output: "stepped",
		});
	},
);

t(
	"a turn that keeps calling stops at the step limit, its last outputs still written, and is asked once more without tools for its words",
	async () => {
		fake.script(
			...Array.from({ length: 6 }, (_, i) => ({
				calls: [{ id: `call_step_${i}`, name: STEPS, args: {} }],
			})),
		);
		const events = await run(turn({ threadId: "thread-steps" }));
		expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
		expect(fake.turns().at(-1)?.body.tool_choice).toBe("none");
		expect(events.some((e) => e.type === "text")).toBe(true);
		expect(
			fake
				.turns()
				.filter((t) =>
					t.items.some((i) => String(i.call_id).startsWith("call_step")),
				).length,
		).toBe(6);
		expect(
			(await history("thread-steps"))
				.filter((i) => i.call_id === "call_step_5")
				.map((i) => i.type),
		).toEqual(["function_call", "function_call_output"]);
	},
);

t(
	"web search runs inside the response: a service call and its result; the web pages it cited are never a library document, so nothing is put under the answer",
	async () => {
		fake.script({
			text: "The atlas moved.",
			web: [
				{ url: "https://example.org/atlas", title: "Atlas" },
				{ url: "https://example.org/atlas", title: "Atlas again" },
				{ url: "https://example.org/elsewhere", title: "Not a document" },
			],
		});
		const events = await run(turn({ threadId: "thread-web" }));
		expect(
			events.filter((e) => e.type === "tool-call" || e.type === "tool-result"),
		).toEqual([
			expect.objectContaining({
				type: "tool-call",
				name: WEB_SEARCH,
				runsOn: "service",
			}),
			expect.objectContaining({
				type: "tool-result",
				name: WEB_SEARCH,
				isError: false,
				runsOn: "service",
			}),
		]);
		expect(events.filter((e) => e.type === "sources")).toEqual([]);
		expect(events.at(-1)).toEqual(expect.objectContaining({ type: "finish" }));
	},
);

t(
	"the documents the backend's tools handed the model are the sources under the answer, each once across the turn's calls, before finish",
	async () => {
		fake.script(
			{
				calls: [
					{ id: "call_src_1", name: SHELF, args: { title: "Atlas" } },
					{ id: "call_src_2", name: SHELF, args: { title: "Almanac" } },
				],
			},
			{ calls: [{ id: "call_src_3", name: SHELF, args: { title: "Atlas" } }] },
			{ text: "Both are on the second shelf." },
		);
		const events = await run(turn({ threadId: "thread-sources" }));
		expect(events.filter((e) => e.type === "sources")).toEqual([
			{
				type: "sources",
				sources: [
					{ id: "book-Atlas", title: "Atlas" },
					{ id: "book-Almanac", title: "Almanac" },
				],
			},
		]);
		expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
		expect(events.at(-2)?.type).toBe("sources");
	},
);

t(
	"of the documents a turn retrieved, the chips are the ones the reply names; a reply naming none keeps them all",
	async () => {
		fake.script(
			{
				calls: [
					{ id: "call_named_1", name: SHELF, args: { title: "Atlas" } },
					{ id: "call_named_2", name: SHELF, args: { title: "Almanac" } },
					{ id: "call_named_3", name: SHELF, args: { title: "Gazetteer" } },
				],
			},
			{ text: "The **Atlas** is on the second shelf." },
		);
		const events = await run(turn({ threadId: "thread-named" }));
		expect(events.filter((e) => e.type === "sources")).toEqual([
			{ type: "sources", sources: [{ id: "book-Atlas", title: "Atlas" }] },
		]);
	},
);

t(
	"each web search a turn ran is charged to the account after it, and an account with none left is given turns without web search",
	async () => {
		setMeteringKeyPrefix(`test-meter-${crypto.randomUUID()}`);
		try {
			const subject = usageSubject(other);
			if (!subject) throw new Error("no subject");
			const { burst, refillPerMinute } = DEFAULT_LIMITS.toolSearch;
			const all = () =>
				peekCredits(
					keys.burst(subject, "toolSearch"),
					{ capacity: burst, refillPerMinute },
					burst,
				);
			const asOther = { resourceId: other, threadId: "thread-meter" };
			const caller = { oid: other, groups: [], tier: "base" as const };
			expect((await all()).allowed).toBe(true);
			fake.script({
				text: "Found it.",
				web: [{ url: "https://example.org", title: "Example" }],
			});
			await run(turn({ ...asOther, caller }));
			expect((await all()).allowed).toBe(false);

			while ((await meterCall(subject, "toolSearch", "base")).ok);
			await run(turn({ ...asOther, caller }));
			const ran = fake.turns().at(-1)?.agent.version;
			const definition = fake.state.agents
				.get("sample")
				?.find((v) => v.version === ran)?.definition as {
				tools: { type: string }[];
			};
			expect(definition.tools.map((t) => t.type)).not.toContain("web_search");
			// A turn nobody verified has no account to charge, and searches nothing.
			await run(turn({ ...asOther, caller: undefined }));
			expect(fake.turns().at(-1)?.agent.version).toBe(ran);
			// The erase below counts on every conversation left being the first person's.
			await host.eraseResource(other);
		} finally {
			resetMeteringKeyPrefix();
		}
	},
);

t(
	"a picture is input to its own turn only: the history keeps its marker, and no later turn is given it",
	async () => {
		fake.script({
			calls: Array.from({ length: 3 }, (_, i) => ({
				id: `call_far_${i}`,
				name: STEPS,
				args: {},
			})),
		});
		await run(
			turn({
				threadId: "thread-pictures",
				messages: [
					{
						id: crypto.randomUUID(),
						role: "user",
						content: [
							{ type: "text", text: "This map?" },
							{
								type: "image",
								data: "data:image/png;base64,iVBORw0KGgoAAA",
								mediaType: "image/png",
							},
						],
					},
				],
			}),
		);
		// Every step of its own turn is given it, however many calls came between.
		const ofThisTurn = fake.turns().slice(-2);
		for (const seen of ofThisTurn)
			expect(JSON.stringify(seen.items)).toContain("iVBORw0KGgoAAA");
		const kept = JSON.stringify(await history("thread-pictures"));
		expect(kept).not.toContain("iVBORw0KGgoAAA");
		expect(kept).toContain("[picture: shown once, not kept]");
		await run(turn({ threadId: "thread-pictures" }, "And the other one?"));
		const next = JSON.stringify(fake.turns().at(-1)?.items);
		expect(next).not.toContain("iVBORw0KGgoAAA");
		expect(next).toContain("[picture: shown once, not kept]");
		const thread = await host.readThread(me, "thread-pictures");
		expect(thread?.messages[0]).toMatchObject({
			text: "This map?",
			imageSlots: 1,
		});
	},
);

t(
	"a turn is given its thread's history within the agent document's bound, starting at the person's words, so no output goes without its call",
	async () => {
		for (const said of ["First.", "Second.", "Third."])
			await run(turn({ threadId: "thread-bounded" }, said));
		fake.script({ calls: [{ id: "call_bound", name: STEPS, args: {} }] });
		await run(turn({ threadId: "thread-bounded" }, "Fourth."));
		const given = () =>
			(fake.turns().at(-1)?.input ?? []).filter(
				(i) => i.type === "message" && i.role === "user",
			).length;
		await run(turn({ threadId: "thread-bounded" }, "Fifth."));
		expect(given()).toBe(5);
		// Five items reach into the fourth exchange, its call and output but not its words: it is left out whole.
		const undo = factory.editAgent({ history: { maxItems: 5 } });
		try {
			await run(turn({ threadId: "thread-bounded" }, "Sixth."));
			const input = threadItems(fake.turns().at(-1)?.input);
			expect(input[0]).toMatchObject({ type: "message", role: "user" });
			expect(JSON.stringify(input[0])).toContain("Fifth.");
			expect(input.some((i) => i.call_id === "call_bound")).toBe(false);
			expect(given()).toBe(2);
		} finally {
			undo();
		}
		// Room for the fourth exchange now, but the start the last turn was given holds while all since it fits.
		const wider = factory.editAgent({ history: { maxItems: 8 } });
		try {
			await run(turn({ threadId: "thread-bounded" }, "Seventh."));
			const input = threadItems(fake.turns().at(-1)?.input);
			expect(JSON.stringify(input[0])).toContain("Fifth.");
			expect(input.some((i) => i.call_id === "call_bound")).toBe(false);
			expect(given()).toBe(3);
		} finally {
			wider();
		}
		const tight = factory.editAgent({ history: { maxChars: 1 } });
		try {
			await run(turn({ threadId: "thread-bounded" }, "Eighth."));
			// Nothing fits, so only the newest exchange the person began: never none of it.
			expect(given()).toBe(2);
		} finally {
			tight();
		}
	},
);

t(
	"past the bound, a turn's history starts where the last one's did until it no longer fits, then jumps forward by half, kept on the thread; each response's usage line says so, with the cache's reads and writes",
	async () => {
		const threadId = "thread-stepped";
		const lines: UsageLine[] = [];
		usageChannel.setSink((line) => lines.push(line));
		const undo = factory.editAgent({ history: { maxItems: 6 } });
		const real = cosmosDatabase();
		const firsts: string[] = [];
		try {
			for (let n = 1; n <= 9; n++) {
				// The fifth turn moves the start, and keeping it fails: the turn stands, and the next moves it again.
				if (n === 5)
					setCosmosDatabase({
						verify: (d) => real.verify(d),
						container: (name) =>
							new Proxy(real.container(name), {
								get(target, field) {
									const value = Reflect.get(target, field, target);
									if (field !== "patch" || name !== "threads")
										return typeof value === "function"
											? value.bind(target)
											: value;
									return async (...args: Parameters<typeof value>) => {
										if (JSON.stringify(args).includes("/historyStart"))
											throw new Error("the account is throttled");
										return value.apply(target, args);
									};
								},
							}),
					});
				const events = await run(turn({ threadId }, `Said ${n}.`));
				setCosmosDatabase(real);
				expect(events.at(-1)).toMatchObject({ type: "finish" });
				const first = JSON.stringify(
					threadItems(fake.turns().at(-1)?.input)[0],
				);
				firsts.push(first.match(/Said (\d)\./)?.[1] ?? "");
			}
		} finally {
			setCosmosDatabase(real);
			undo();
			usageChannel.setSink(null);
		}
		// Two items an exchange: the whole thread while it fits six, then the
		// newest three's worth, at the person's words, held for three turns.
		expect(firsts).toEqual(["1", "1", "1", "1", "4", "5", "5", "5", "8"]);
		const kept = await history(threadId);
		const start = (await readThreadDocument(me, threadId))?.historyStart;
		expect(
			kept.find((item) => item.id === `${threadId}.${start}`),
		).toMatchObject({ type: "message", role: "user" });
		expect(
			JSON.stringify(kept.find((i) => i.id === `${threadId}.${start}`)),
		).toContain("Said 8.");
		const ofTurns = lines.filter(
			(line) => line.provider === "foundry-agent-service",
		);
		expect(ofTurns).toHaveLength(9);
		expect(ofTurns[3]).toMatchObject({
			historyItems: 6,
			historyTruncated: false,
		});
		expect(ofTurns[8]).toMatchObject({
			cachedInputTokens: FAKE_USAGE.input_tokens_details.cached_tokens,
			cacheWriteTokens: FAKE_USAGE.input_tokens_details.cache_write_tokens,
			historyItems: 2,
			historyTruncated: true,
		});
		expect(ofTurns[8]?.historyChars).toBeGreaterThan(0);
		// One agent, one set of fixed instructions: one prefix, named by its hash and never its words.
		expect(new Set(ofTurns.map((line) => line.prefixHash)).size).toBe(1);
		expect(ofTurns[0]?.prefixHash).toMatch(/^[0-9a-f]{12}$/);
	},
);

t(
	"a delete that failed part way is finished by the next one: the claim on the id goes with it",
	async () => {
		await run(turn({ threadId: "thread-half-deleted" }));
		const real = cosmosDatabase();
		for (const failing of ["threads", "threadIds"]) {
			await run(turn({ threadId: "thread-half-deleted" }, failing));
			let refused = true;
			setCosmosDatabase({
				verify: (d) => real.verify(d),
				container: (name) =>
					new Proxy(real.container(name), {
						get(target, field) {
							const value = Reflect.get(target, field);
							if (name !== failing || field !== "delete" || !refused)
								return typeof value === "function" ? value.bind(target) : value;
							return async () => {
								refused = false;
								throw new Error("the account is throttled");
							};
						},
					}),
			});
			try {
				await expect(
					host.deleteThread(me, "thread-half-deleted"),
				).rejects.toThrow("throttled");
				expect(await host.deleteThread(me, "thread-half-deleted")).toBe(true);
			} finally {
				setCosmosDatabase(real);
			}
			expect(
				await real
					.container("threadIds")
					.read("thread-half-deleted", "thread-half-deleted"),
			).toBeNull();
			expect(await host.readThread(me, "thread-half-deleted")).toBeNull();
		}
	},
);

t(
	"a first turn whose index entry cannot be written leaves no claim naming the person",
	async () => {
		const real = cosmosDatabase();
		setCosmosDatabase({
			verify: (d) => real.verify(d),
			container: (name) =>
				name === "threads"
					? {
							...real.container(name),
							read: (id, key) => real.container(name).read(id, key),
							create: async () => {
								throw new Error("the account is throttled");
							},
						}
					: real.container(name),
		});
		try {
			await expect(
				host.startTurn(turn({ threadId: "thread-never-made" })),
			).rejects.toThrow("throttled");
		} finally {
			setCosmosDatabase(real);
		}
		expect(
			await real
				.container("threadIds")
				.read("thread-never-made", "thread-never-made"),
		).toBeNull();
	},
);

t(
	"two first writes that open one thread at once both land in it, one index entry between them",
	async () => {
		const written = await Promise.all(
			[0, 1].map(() =>
				openThread({
					resourceId: me,
					threadId: "thread-spoken-race",
					title: "",
					history: host.history.for({}),
				}),
			),
		);
		expect(written.map((w) => w?.created).sort()).toEqual([false, true]);
		expect(await host.readThread(me, "thread-spoken-race")).toMatchObject({
			id: "thread-spoken-race",
			messages: [],
		});
	},
);

t(
	"a thread longer than the read bound shows its newest messages, each with its own turn's time, and pages back to its first",
	async () => {
		const said = ["One.", "Two.", "Three."];
		for (const content of said) {
			await run(turn({ threadId: "thread-long" }, content));
			await Bun.sleep(5);
		}
		const undo = factory.editAgent({ foundry: { maxItemsRead: 3 } });
		try {
			const newest = await host.readThread(me, "thread-long");
			// Three items, newest first: the last answer, its question, the answer before.
			expect(newest?.messages.map((m) => m.text)).toEqual([
				"On the second shelf.",
				"Three.",
				"On the second shelf.",
			]);
			const pages = [newest?.messages ?? []];
			for (let before = newest?.earlier; before; ) {
				const older = await host.readThread(me, "thread-long", { before });
				pages.unshift(older?.messages ?? []);
				before = older?.earlier;
			}
			const whole = pages.flat();
			expect(whole.filter((m) => m.role === "user").map((m) => m.text)).toEqual(
				said,
			);
			// A question and its answer share the turn's time, and every turn is later than the one before.
			const times = whole.map((m) => m.createdAt);
			for (let i = 0; i < times.length; i += 2) {
				expect(times[i + 1]).toBe(times[i] as string);
				if (i)
					expect((times[i] as string) > (times[i - 1] as string)).toBe(true);
			}
		} finally {
			undo();
		}
	},
);

t(
	"an ownership store that cannot answer is a 503 before the service is asked, never a pass",
	async () => {
		const real = cosmosDatabase();
		const asked = fake.turns().length;
		setCosmosDatabase({
			verify: (d) => real.verify(d),
			container: (name) =>
				name === "threadIds"
					? {
							...real.container(name),
							read: async () => {
								throw new Error("the account is throttled");
							},
						}
					: real.container(name),
		});
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(
				await host.startTurn(turn({ threadId: "thread-unreadable" })),
			).toEqual({
				kind: "refused",
				refusal: { code: "thread.unavailable", status: 503 },
			});
		} finally {
			quiet.mockRestore();
			setCosmosDatabase(real);
		}
		expect(fake.turns().length).toBe(asked);
	},
);

t(
	"forgetting inside an extraction's delay is final: the wait is dropped, and what is said after the forget is remembered again",
	async () => {
		const { resourceId: who } = await factory.person();
		const as = (content: string, threadId: string) =>
			turn(
				{
					resourceId: who,
					threadId,
					caller: { oid: who, groups: [], tier: "base" },
				},
				content,
			);
		const undo = factory.editAgent({ memory: { updateDelaySeconds: 1 } });
		// Whatever the person said, kept word for word: so a statement says which turn it came from.
		factory.extractor.extract((messages) =>
			messages
				.filter((m) => m.startsWith("user: "))
				.map((m) => m.slice("user: ".length)),
		);
		try {
			await run(as("My favourite colour is teal.", "thread-race-1"));
			expect(await host.readMemory(who)).toEqual({ items: [] });
			expect(await host.forgetMemory(who)).toBe(false);
			// The wait went with the forget: running everything due extracts nothing of it.
			await factory.settled?.();
			expect(await host.readMemory(who)).toEqual({ items: [] });
			expect(factory.instructions()).not.toContain("teal");

			await run(as("I prefer short answers.", "thread-race-2"));
			await factory.settled?.();
			expect((await host.readMemory(who)).items.map((i) => i.content)).toEqual([
				"I prefer short answers.",
			]);
			expect(await host.forgetMemory(who)).toBe(true);
			expect(await host.readMemory(who)).toEqual({ items: [] });
		} finally {
			factory.extractor.extract((_, kept) => [
				...new Set([...kept, REMEMBERED]),
			]);
			undo();
			// The erase below counts on every conversation left being the first person's.
			await host.eraseResource(who);
		}
	},
);

t(
	"an extraction in flight when the person forgets writes nothing back, and nothing reads it in between",
	async () => {
		const { resourceId: who } = await factory.person();
		const as = (content: string, threadId: string) =>
			turn(
				{
					resourceId: who,
					threadId,
					caller: { oid: who, groups: [], tier: "base" },
				},
				content,
			);
		// The facts held: a forget leaves its floor, a document of when it happened and nothing said.
		const held = async () =>
			(
				await cosmosDatabase()
					.container("memory")
					.query({ query: "SELECT * FROM c" }, who)
			).filter((doc) => doc.id !== "floor");
		factory.extractor.extract((messages) =>
			messages
				.filter((m) => m.startsWith("user: "))
				.map((m) => m.slice("user: ".length)),
		);
		let release = () => {};
		factory.extractor.waitFor(new Promise<void>((r) => (release = r)));
		try {
			// The race the service's store lost: the extraction began before the forget and answers after it.
			await run(as("I live by the sea.", "thread-race-3"));
			expect(await host.forgetMemory(who)).toBe(false);
			release();
			await factory.settled?.();
			expect(await held()).toEqual([]);
			expect(await host.readMemory(who)).toEqual({ items: [] });
			expect((await host.personalization(who, "written")).memory).toBeNull();
			// The thread goes on: what was said before the forget is not learned again, what is said after it is.
			await run(as("I keep bees.", "thread-race-3"));
			await factory.settled?.();
			expect(
				(await host.readMemory(who)).items.map((item) => item.content),
			).toEqual(["I keep bees."]);
		} finally {
			release();
			factory.extractor.waitFor(null);
			factory.extractor.extract((_, kept) => [
				...new Set([...kept, REMEMBERED]),
			]);
			await host.eraseResource(who);
		}
	},
);

t(
	"part three opens the input, the same opening for everyone behind a cache breakpoint, then what holds for the thread; the date and the language stay in the instructions; what changes per turn rides after the person's message, closed by the language's reminder; nothing of it is kept",
	async () => {
		const { resourceId: who } = await factory.person();
		const threadId = "thread-cached";
		const as = (overrides: Partial<TurnInput>, content: string) =>
			turn(
				{
					resourceId: who,
					threadId,
					caller: { oid: who, groups: [], tier: "base" },
					...overrides,
				},
				content,
			);
		// What the person says is what is remembered, so memory differs between the turns.
		factory.extractor.extract((messages) =>
			messages
				.filter((m) => m.startsWith("user: "))
				.map((m) => m.slice("user: ".length)),
		);
		type Body = {
			input: Record<string, unknown>[];
			structured_inputs: { personalization: string };
		};
		const bodyOf = (index: number) => fake.turns()[index]?.body as Body;
		const note = (item: Record<string, unknown> | undefined) =>
			item?.role === "developer"
				? ((item.content as { text: string }[])[0]?.text ?? "")
				: null;
		try {
			const first = fake.turns().length;
			await run(
				as(
					{ liveContext: [{ label: "Open panel", value: "atlas" }] },
					"I keep bees.",
				),
			);
			await factory.settled?.();
			const second = fake.turns().length;
			// The second turn takes two steps and ends on a control of the browser's, which the third answers.
			fake.script(
				{ calls: [{ id: "call_step", name: STEPS, args: {} }] },
				{ calls: [{ id: "call_show", name: SHOW, args: {} }] },
			);
			await run(
				as(
					{
						liveContext: [{ label: "Open panel", value: "globe" }],
						clientTools: [SHOW],
					},
					"And the maps?",
				),
			);
			const third = fake.turns().length;
			await run({
				...as(
					{
						liveContext: [{ label: "Open panel", value: "globe" }],
						clientTools: [SHOW],
					},
					"-",
				),
				messages: [
					{
						id: "t-cached",
						role: "tool",
						toolCallId: "call_show",
						content: "Shown.",
					},
				],
			});
			const one = bodyOf(first);
			const two = bodyOf(second);
			const answers = bodyOf(third);
			// The instructions carry the date and the language of part three, the language last, and nothing of the person's: the same for everyone on this day in this language.
			const leading = one.structured_inputs.personalization;
			for (const body of [two, answers])
				expect(body.structured_inputs.personalization).toBe(leading);
			expect(leading.startsWith("<personalization>\nTODAY IS")).toBe(true);
			expect(leading.slice(leading.indexOf("</person_language>"))).toBe(
				"</person_language>\n</personalization>",
			);
			for (const personal of ["Ada", "I restore old maps.", "atlas"])
				expect(leading).not.toContain(personal);
			// The input opens with the same words for everyone, its end a cache breakpoint.
			for (const body of [one, two, answers])
				expect(body.input[0]).toEqual({
					type: "message",
					role: "developer",
					content: [
						{
							type: "input_text",
							text: PERSONALIZATION_OPENING,
							prompt_cache_breakpoint: { mode: "explicit" },
						},
					],
				});
			// Then what holds for the thread, whatever the screen and memory say.
			const held = note(one.input[1]) ?? "-";
			expect(note(two.input[1])).toBe(held);
			expect(note(answers.input[1])).toBe(held);
			expect(held.startsWith("<personalization>")).toBe(true);
			expect(held).toContain("I restore old maps.");
			for (const elsewhere of [
				"atlas",
				"globe",
				"I keep bees.",
				"TODAY IS",
				"<person_language>",
			])
				expect(held).not.toContain(elsewhere);
			// Everything up to the person's message is the next turn's prefix, byte for byte.
			const said = one.input.findIndex(
				(item) =>
					item.role === "user" && JSON.stringify(item).includes("I keep bees."),
			);
			expect(said).toBe(2);
			expect(JSON.stringify(two.input.slice(0, said + 1))).toBe(
				JSON.stringify(one.input.slice(0, said + 1)),
			);
			// Each turn's first step ends with the note, right after the person's latest words: the screen, closed by the language's reminder, never its directive.
			const oneNote = note(one.input.at(-1)) ?? "-";
			const twoNote = note(two.input.at(-1)) ?? "-";
			expect(JSON.stringify(one.input.at(-2))).toContain("I keep bees.");
			expect(JSON.stringify(two.input.at(-2))).toContain("And the maps?");
			expect(oneNote.startsWith("PERSONALIZATION, FOR THIS TURN")).toBe(true);
			for (const text of [oneNote, twoNote])
				expect(text.endsWith(REMINDER("English"))).toBe(true);
			expect(oneNote).toContain("atlas");
			expect(twoNote).toContain("globe");
			for (const text of [oneNote, twoNote]) {
				expect(text).not.toContain("<person_language>");
				expect(text).not.toContain("TODAY IS");
				expect(text).not.toContain("<person_memory>");
			}
			// A later step of the turn gives all three again where they were, what the turn wrote after them.
			const step = bodyOf(second + 1);
			expect(JSON.stringify(step.input.slice(0, two.input.length))).toBe(
				JSON.stringify(two.input),
			);
			expect(step.input.slice(two.input.length).map((i) => i.type)).toContain(
				"function_call_output",
			);
			// The browser's answers are followed by the note too.
			expect(answers.input.at(-2)).toMatchObject({
				type: "function_call_output",
				call_id: "call_show",
			});
			expect(note(answers.input.at(-1))).toContain(
				"PERSONALIZATION, FOR THIS TURN",
			);
			// Never kept, never shown, never learned from.
			const kept = await history(threadId, who);
			expect(kept.length).toBeGreaterThan(0);
			expect(kept.filter((item) => item.role === "developer")).toEqual([]);
			expect(JSON.stringify(kept)).not.toContain("PERSONALIZATION");
			expect(
				JSON.stringify(await host.readThread(who, threadId)),
			).not.toContain("PERSONALIZATION");
			await factory.settled?.();
			expect(
				factory
					.extractions()
					.some(
						(handed) =>
							handed.includes("PERSONALIZATION") ||
							handed.includes("<person_language>"),
					),
			).toBe(false);
		} finally {
			factory.extractor.extract((_, kept) => [
				...new Set([...kept, REMEMBERED]),
			]);
			await host.eraseResource(who);
		}
	},
);

t(
	"the language directive is in the instructions, before the person's message, and its reminder closes the note after it; a new language changes the instructions alone",
	async () => {
		const threadId = "thread-language";
		const told = () =>
			fake.turns().at(-1)?.body.structured_inputs as {
				personalization: string;
			};
		const held = () => JSON.stringify(fake.turns().at(-1)?.input[1]?.content);
		await run(turn({ threadId, languageName: "English" }, "Hello."));
		const english = told().personalization;
		const englishHeld = held();
		await run(turn({ threadId, languageName: "German" }, "Und jetzt?"));
		const german = told().personalization;
		expect(german).not.toBe(english);
		expect(german).toContain("The person has set this interface to German.");
		expect(german.slice(german.indexOf("</person_language>"))).toBe(
			"</person_language>\n</personalization>",
		);
		expect(held()).toBe(englishHeld);
		// The question comes after the instructions; after it, only the reminder.
		const input = fake.turns().at(-1)?.input ?? [];
		const asked = input.findIndex((item) =>
			JSON.stringify(item).includes("Und jetzt?"),
		);
		expect(asked).toBeGreaterThan(1);
		for (const item of input)
			expect(JSON.stringify(item)).not.toContain("<person_language>");
		const closing = input.at(-1);
		expect(closing?.role).toBe("developer");
		const words = (closing?.content ?? []) as { text: string }[];
		expect(words[0]?.text.endsWith(REMINDER("German"))).toBe(true);
	},
);

t(
	"with the agent document's cacheBreakpoint off, the opening goes as an ordinary developer message and the layout is otherwise the same",
	async () => {
		const undo = factory.editAgent({ foundry: { cacheBreakpoint: false } });
		try {
			await run(turn({ threadId: "thread-no-breakpoint" }, "Hello."));
			const input = fake.turns().at(-1)?.input ?? [];
			expect(input[0]?.content).toEqual([
				{ type: "input_text", text: PERSONALIZATION_OPENING },
			]);
			expect(JSON.stringify(input)).not.toContain("prompt_cache_breakpoint");
			expect(JSON.stringify(input[1])).toContain("THEIR NAME");
			// Nothing on the screen and no thread tail: the note after the person's message is the language's reminder alone.
			expect(input.at(-2)).toMatchObject({ role: "user" });
			expect(JSON.stringify(input.at(-1))).toContain(REMINDER("English"));
		} finally {
			undo();
		}
	},
);

t(
	"a model that refuses the breakpoint is asked again without it, once; the refusal is reported once and no breakpoint is sent again in the process",
	async () => {
		const codes: unknown[] = [];
		problemChannel.setSink((line) => codes.push(line.attributes));
		const quiet = spyOn(console, "warn").mockImplementation(() => {});
		fake.state.refuseCacheBreakpoints = true;
		try {
			const before = fake.requests.length;
			const events = await run(turn({ threadId: "thread-refused" }, "Hello."));
			expect(events.at(-1)).toMatchObject({ type: "finish" });
			// Two asks: the refused one, then the same without the breakpoint.
			expect(
				fake.requests
					.slice(before)
					.filter((r) => r === "POST /openai/v1/responses"),
			).toHaveLength(2);
			const input = fake.turns().at(-1)?.input ?? [];
			expect(input[0]?.content).toEqual([
				{ type: "input_text", text: PERSONALIZATION_OPENING },
			]);
			// A later turn, and every step of it, asks once, with none.
			fake.script({ calls: [{ id: "call_refused", name: STEPS, args: {} }] });
			const next = fake.requests.length;
			await run(turn({ threadId: "thread-refused" }, "Again."));
			expect(
				fake.requests
					.slice(next)
					.filter((r) => r === "POST /openai/v1/responses"),
			).toHaveLength(2);
			for (const seen of fake.turns().slice(-2))
				expect(JSON.stringify(seen.input)).not.toContain(
					"prompt_cache_breakpoint",
				);
			expect(codes).toEqual([
				expect.objectContaining({
					"problem.code": "agent.turn.cache_breakpoint_refused",
				}),
			]);
		} finally {
			fake.state.refuseCacheBreakpoints = false;
			resetCacheBreakpoints();
			quiet.mockRestore();
			problemChannel.setSink(null);
		}
		// A refusal that names something else is not the breakpoint's: the turn fails as it would.
		fake.script({ status: 400 });
		const quietError = spyOn(console, "error").mockImplementation(() => {});
		try {
			const events = await run(
				turn({ threadId: "thread-refused" }, "Once more."),
			);
			expect(events.at(-1)).toMatchObject({ type: "error" });
		} finally {
			quietError.mockRestore();
		}
		await run(turn({ threadId: "thread-refused" }, "And now?"));
		expect(JSON.stringify(fake.turns().at(-1)?.input[0])).toContain(
			"prompt_cache_breakpoint",
		);
	},
);

t(
	"two turns whose requests both carried the breakpoint, refused at once, both finish: each step asks again by what it sent",
	async () => {
		const real = providerFetch();
		// Both refusals are held until both requests are in, so the second is refused after the first set the flag.
		let held = 0;
		const gate = Promise.withResolvers<void>();
		setProviderFetch(async (input, init) => {
			if (String(init?.body ?? "").includes("prompt_cache_breakpoint")) {
				held++;
				if (held >= 2) gate.resolve();
				await Promise.race([gate.promise, Bun.sleep(2_000)]);
			}
			return real(input, init);
		});
		const quiet = spyOn(console, "warn").mockImplementation(() => {});
		fake.state.refuseCacheBreakpoints = true;
		try {
			const [one, two] = await Promise.all([
				run(turn({ threadId: "thread-race-1" }, "One?")),
				run(turn({ threadId: "thread-race-2" }, "Two?")),
			]);
			expect(held).toBe(2);
			expect(one.at(-1)).toMatchObject({ type: "finish" });
			expect(two.at(-1)).toMatchObject({ type: "finish" });
		} finally {
			setProviderFetch(real);
			fake.state.refuseCacheBreakpoints = false;
			resetCacheBreakpoints();
			quiet.mockRestore();
		}
	},
);

/** The model's requests answered by `answer` while it gives a response, the rest by the stand-in. */
async function withRequests<T>(
	answer: (body: string) => Response | undefined,
	body: () => Promise<T>,
): Promise<T> {
	const real = providerFetch();
	setProviderFetch(
		async (input, init) =>
			answer(String(init?.body ?? "")) ?? real(input, init),
	);
	try {
		return await body();
	} finally {
		setProviderFetch(real);
	}
}

const refusedWith = (message: string) =>
	Response.json({ error: { code: null, message } }, { status: 400 });

t(
	"a refusal that names another of the prompt cache's parameters is not the breakpoint's: the turn fails, and breakpoints are still sent",
	async () => {
		let refused = 0;
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		try {
			const events = await withRequests(
				(body) => {
					if (!body.includes("prompt_cache_breakpoint") || refused++) return;
					return refusedWith("Invalid 'prompt_cache_key': too long.");
				},
				() => run(turn({ threadId: "thread-cache-key" }, "Hello.")),
			);
			expect(events.at(-1)).toMatchObject({ type: "error" });
		} finally {
			quiet.mockRestore();
		}
		expect(refused).toBe(1);
		await run(turn({ threadId: "thread-cache-key" }, "Again."));
		expect(JSON.stringify(fake.turns().at(-1)?.input[0])).toContain(
			"prompt_cache_breakpoint",
		);
	},
);

t(
	"a refused breakpoint whose ask without it fails too leaves breakpoints on: the refusal may not have been theirs",
	async () => {
		const codes: unknown[] = [];
		problemChannel.setSink((line) => codes.push(line.attributes));
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		try {
			const events = await withRequests(
				(body) =>
					refusedWith(
						body.includes("prompt_cache_breakpoint")
							? "Unsupported parameter: 'prompt_cache_breakpoint' is not supported with this model."
							: "The request was refused.",
					),
				() => run(turn({ threadId: "thread-retry-failed" }, "Hello.")),
			);
			expect(events.at(-1)).toMatchObject({ type: "error" });
		} finally {
			quiet.mockRestore();
			problemChannel.setSink(null);
		}
		expect(codes).not.toContainEqual(
			expect.objectContaining({
				"problem.code": "agent.turn.cache_breakpoint_refused",
			}),
		);
		await run(turn({ threadId: "thread-retry-failed" }, "Again."));
		expect(JSON.stringify(fake.turns().at(-1)?.input[0])).toContain(
			"prompt_cache_breakpoint",
		);
	},
);

t(
	"an erase reaches every message of the person's history, every statement the service holds for them, and their index — and the service never held a conversation",
	async () => {
		await factory.settled?.();
		expect((await host.readMemory(me)).items.map((i) => i.content)).toContain(
			REMEMBERED,
		);
		const report = await host.eraseResource(me);
		expect(report.threads).toBeGreaterThan(0);
		expect(report.memories).toBe(true);
		expect(
			await cosmosDatabase()
				.container("messages")
				.query({ query: "SELECT * FROM c" }, me),
		).toEqual([]);
		// Nothing was asked of the service that would keep a word of it.
		expect(
			fake.requests.filter((r) =>
				/\/conversations|DELETE \/openai\/v1\/responses/.test(r),
			),
		).toEqual([]);
		expect(
			await cosmosDatabase()
				.container("memory")
				.query({ query: "SELECT * FROM c" }, me),
		).toEqual([]);
		expect(
			await cosmosDatabase()
				.container("threads")
				.query({ query: "SELECT * FROM c" }, me),
		).toEqual([]);
		expect(await host.listThreads(me)).toEqual({ threads: [], next: null });
	},
);

t(
	"a spent turn bucket is a 429 before the service is asked, with when to come back",
	async () => {
		const undo = fakeConfigStore({
			agent: { turns: { burst: 1, refillPerMinute: 1 } },
		});
		resetAgentSettings();
		try {
			await run(turn({ resourceId: other, threadId: "thread-bucket" }));
			const asked = fake.turns().length;
			const refused = await host.startTurn(
				turn({ resourceId: other, threadId: "thread-bucket" }),
			);
			expect(refused).toMatchObject({
				kind: "refused",
				refusal: {
					code: "turn.rate_limited",
					status: 429,
					retryAfterSeconds: expect.any(Number),
				},
			});
			expect(fake.turns().length).toBe(asked);
		} finally {
			undo();
			resetAgentSettings();
		}
	},
);

t(
	"a skill's words are read at the call and make no new version; a new or redescribed skill makes one, and the switch takes them all away",
	async () => {
		const versions = () => (fake.state.agents.get("sample") ?? []).length;
		await run(turn());
		const before = versions();
		try {
			skills = SKILLS.map((skill) =>
				skill.name === "shelf-finder"
					? { ...skill, instructions: "Call `shelf`, then look." }
					: skill,
			);
			await run(turn());
			expect(versions()).toBe(before);
			skills = [
				...skills,
				{
					name: "house-rules",
					description: "Use when asked about the rules.",
					instructions: "Quote them.",
				},
			];
			await run(turn());
			expect(versions()).toBe(before + 1);
		} finally {
			skills = SKILLS;
		}
	},
);
