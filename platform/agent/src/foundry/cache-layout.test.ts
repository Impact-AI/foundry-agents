import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { REDIS_AVAILABLE } from "@platform/redis/testing";
import { scopedEnv } from "@platform/test-support";
import { z } from "zod";
import type { TurnEvent, TurnInput } from "../index";
import { type AgentProduct, productTool } from "../index";
import type { FoundryAgentHost } from "./host";
import { promptCache } from "./testing/cache-model";
import type { FakeFoundry, SeenTurn } from "./testing/fake-foundry";
import { foundryParityFactory, REMEMBERED } from "./testing/parity-factory";
import * as loop from "./turn/loop";

/**
 * What the prompt's layout is worth to the model's prompt cache, on the
 * documented rules (`testing/cache-model.ts`): one scripted thread on the own
 * store, every request it sent run through the model as sent, and as the
 * layout before the per-turn blocks moved out of the instructions would have
 * sent it — part three whole in the instructions, no note after the
 * person's message. `CACHE_BASELINE=1` prints the turns and the totals.
 */

const STEPS = "steps";
const TURNS = 30;
// Fixed words long enough that the instructions alone pass the cache's 1,024-token floor.
const PADDING = Array.from(
	{ length: 60 },
	(_, i) =>
		`Rule ${i + 1}: answer from the library's own catalogue, and say which shelf holds the book.`,
).join("\n");

const product: AgentProduct = {
	agentId: "cached",
	serviceName: "cached-agent",
	toolKeys: [STEPS],
	persona: async () =>
		`# CORE IDENTITY\nYou are the library's assistant.\n${PADDING}`,
	guardrails: () => "You decline anything outside the library.",
	behaviour: ({ surface }) => `On the ${surface} surface, answer in one line.`,
	tools: () => ({
		[STEPS]: productTool({
			description: "Look one step further.",
			parameters: z.object({}),
			execute: async () => "stepped",
		}),
	}),
	clientTools: [],
	skills: async () => [],
};

const factory = foundryParityFactory({ memory: "own" });
const t = test.skipIf(!REDIS_AVAILABLE);
let host: FoundryAgentHost;
let fake: FakeFoundry;

beforeAll(async () => {
	if (!REDIS_AVAILABLE) return;
	host = (await factory.create(product)) as FoundryAgentHost;
	fake = factory.fake();
	await host.start();
	factory.answer("On the second shelf, by the window.");
});

afterAll(async () => {
	if (!REDIS_AVAILABLE) return;
	await host.stop();
	await factory.teardown();
});

async function drain(input: TurnInput): Promise<TurnEvent[]> {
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

const isNote = (item: Record<string, unknown>) =>
	item.type === "message" && item.role === "developer";

t(
	"with the per-turn blocks after the person's message, a thread reads most of its prompt from the cache, and a cut of its history misses one turn",
	async () => {
		const { resourceId: who } = await factory.person();
		const threadId = "thread-cache-layout";
		// What is remembered changes every fifth turn.
		let epoch = 0;
		factory.extractor.extract((_, kept) => [
			...new Set([...kept, `Reads about ships, chapter ${epoch}.`]),
		]);
		// Watched, not replaced: its arguments are the turn's prompt parts, so the
		// layout before can be sent as it was — `parts.personalization` in the
		// instructions and the prepared input alone.
		const placed = spyOn(loop, "placePersonalization");
		const undo = factory.editAgent({ history: { maxItems: 24 } });
		const quiet = scopedEnv({ LLM_USAGE_LOG: "0" });
		type Turn = { steps: SeenTurn[]; whole: string; stable: string };
		const turns: Turn[] = [];
		try {
			for (let n = 1; n <= TURNS; n++) {
				epoch = Math.floor(n / 5);
				if (n % 4 === 2)
					fake.script({ calls: [{ id: `call_${n}`, name: STEPS, args: {} }] });
				const before = fake.turns().length;
				const events = await drain({
					resourceId: who,
					threadId,
					messages: [
						{
							id: crypto.randomUUID(),
							role: "user",
							content: `Question ${n}.`,
						},
					],
					surface: "web",
					languageName: n % 7 === 0 ? "French" : "English",
					liveContext: [{ label: "Open page", value: `page ${n}` }],
					caller: { oid: who, groups: [], tier: "base" },
				});
				expect(events.at(-1)).toMatchObject({ type: "finish" });
				await factory.settled?.();
				const [parts, prepared] = placed.mock.calls.at(-1) ?? [];
				expect(placed).toHaveBeenCalledTimes(n);
				const steps = fake.turns().slice(before);
				// The layout as sent: the prepared input, then the note.
				expect(steps[0]?.input.length).toBe((prepared?.input.length ?? 0) + 1);
				expect(isNote(steps[0]?.input.at(-1) ?? {})).toBe(true);
				turns.push({
					steps,
					whole: parts?.personalization ?? "",
					stable: parts?.stable ?? "",
				});
			}
		} finally {
			placed.mockRestore();
			quiet();
			undo();
			factory.extractor.extract((_, kept) => [
				...new Set([...kept, REMEMBERED]),
			]);
			await host.eraseResource(who);
		}

		const now = promptCache();
		const before = promptCache();
		const rows = turns.map(({ steps, whole, stable }, i) => {
			const row = {
				turn: i + 1,
				input: 0,
				oldInput: 0,
				old: 0,
				new: 0,
				first: "",
				opened: 0,
			};
			steps.forEach((seen, step) => {
				expect(seen.instructions.endsWith(stable)).toBe(true);
				const sent = now.send({
					instructions: seen.instructions,
					input: seen.input,
				});
				// Before: part three whole where the stable part is now, and no note; every step's later items as they are.
				const old = before.send({
					instructions: seen.instructions.slice(0, -stable.length) + whole,
					input: seen.input.filter((item) => !isNote(item)),
				});
				row.input += sent.inputTokens;
				row.new += sent.cachedTokens;
				row.oldInput += old.inputTokens;
				row.old += old.cachedTokens;
				if (step === 0) row.opened = sent.cachedTokens;
			});
			// Where its history starts: the first message's words, which the stand-in gives a new id each request.
			row.first = JSON.stringify(steps[0]?.input[0]?.content);
			return row;
		});
		const total = (key: "input" | "oldInput" | "old" | "new") =>
			rows.reduce((sum, row) => sum + row[key], 0);
		const share = (key: "old" | "new") =>
			total(key) / total(key === "old" ? "oldInput" : "input");
		if (process.env.CACHE_BASELINE === "1") {
			console.log("turn  input  cached-old  cached-new");
			for (const r of rows)
				console.log(
					`${String(r.turn).padStart(4)}  ${String(r.input).padStart(5)}  ${String(r.old).padStart(10)}  ${String(r.new).padStart(10)}`,
				);
			console.log(
				`total input old ${total("oldInput")} new ${total("input")}, cached old ${total("old")} (${(share("old") * 100).toFixed(1)}%), cached new ${total("new")} (${(share("new") * 100).toFixed(1)}%)`,
			);
		}
		// On these rules the thread reads about a fifth of its prompt from the cache before (its tool steps alone) and over two thirds now.
		expect(share("old")).toBeLessThan(0.3);
		expect(share("new")).toBeGreaterThan(0.55);
		// A cut is a turn whose history starts later than the last one's: that turn's first request alone reads nothing.
		const cuts = rows.filter((r, i) => i > 0 && r.first !== rows[i - 1]?.first);
		expect(cuts.length).toBeGreaterThan(0);
		const missed = rows.filter((r) => r.turn > 1 && r.opened === 0);
		expect(missed.map((r) => r.turn)).toEqual(cuts.map((r) => r.turn));
	},
);
