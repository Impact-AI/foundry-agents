import { expect, spyOn, test } from "bun:test";
import {
	composeSystemPromptParts,
	type PersonalizationInput,
	renderLiveContextBlock,
} from "@platform/prompt";
import { REDIS_AVAILABLE } from "@platform/redis/testing";
import { scopedEnv } from "@platform/test-support";
import { z } from "zod";
import type { TurnEvent, TurnInput } from "../index";
import { type AgentProduct, productTool } from "../index";
import * as instructions from "../instructions";
import type { HistoryStoreKind } from "../settings";
import type { FoundryAgentHost } from "./host";
import * as snapshot from "./memory-snapshot";
import { promptCache } from "./testing/cache-model";
import type { SeenTurn } from "./testing/fake-foundry";
import { foundryParityFactory, REMEMBERED } from "./testing/parity-factory";

/**
 * What the prompt's layout is worth to the model's prompt cache, on the
 * documented rules (`testing/cache-model.ts`): one scripted thread, once on
 * each history store, every request it sent run through the model as the
 * service renders it — the instructions, then the items the model reads:
 * on the own store the input sent, on the service's conversations the
 * conversation's items before the response, then its input — and as earlier
 * or other layouts would have sent the same turns. Each layout is rebuilt
 * from the blocks the turn composed (`composeTurnPrompt`) and what memory
 * read just then (`chooseMemory`'s fresh read):
 *
 * - own store: `before` — part three whole in the instructions, memory read
 *   every turn, no note; `note` — the per-turn blocks and memory in a note
 *   after the person's message; `shipped` — as sent, memory the thread's
 *   snapshot, in the instructions.
 * - service's conversations: `before` — part three whole in the
 *   instructions, memory read every turn (the layout before and after the
 *   per-turn blocks left the own store's instructions alike); `shipped` — as
 *   sent, memory the thread's snapshot; `screen` — a variant that is not
 *   shipped: the screen's block moved out of the instructions into the
 *   person's own message, as a second text part the conversation would keep.
 *
 * `CACHE_BASELINE=1` prints each store's turns and the totals.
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

const t = test.skipIf(!REDIS_AVAILABLE);

type Item = Record<string, unknown>;
const isNote = (item: Item) =>
	item.type === "message" && item.role === "developer";

/** The screen a turn's person is on: a page of their own each turn. */
const screen = (n: number) => [{ label: "Open page", value: `page ${n}` }];

/** One turn as sent: its responses, the blocks it composed, and what memory read just then. */
interface Turn {
	n: number;
	steps: SeenTurn[];
	blocks: PersonalizationInput;
	fresh: string | null;
}

/** The scripted thread, on a store of its own: 30 turns, a tool step every fourth, memory learning every fifth, the screen every turn, French every seventh. */
async function converse(history: HistoryStoreKind): Promise<Turn[]> {
	const factory = foundryParityFactory({ memory: "own", history });
	const host = (await factory.create(product)) as FoundryAgentHost;
	const fake = factory.fake();
	await host.start();
	factory.answer("On the second shelf, by the window.");
	const { resourceId: who } = await factory.person();
	let epoch = 0;
	factory.extractor.extract((_, kept) => [
		...new Set([...kept, `Reads about ships, chapter ${epoch}.`]),
	]);
	// Watched, not replaced: what each turn composed and read, to rebuild the other layouts from.
	const composed = spyOn(instructions, "composeTurnPrompt");
	const chosen = spyOn(snapshot, "chooseMemory");
	const undo = factory.editAgent({ history: { store: history, maxItems: 24 } });
	const quiet = scopedEnv({ LLM_USAGE_LOG: "0" });
	const turns: Turn[] = [];
	try {
		for (let n = 1; n <= TURNS; n++) {
			epoch = Math.floor(n / 5);
			if (n % 4 === 2)
				fake.script({ calls: [{ id: `call_${n}`, name: STEPS, args: {} }] });
			const before = fake.turns().length;
			const input: TurnInput = {
				resourceId: who,
				threadId: "thread-cache-layout",
				messages: [
					{ id: crypto.randomUUID(), role: "user", content: `Question ${n}.` },
				],
				surface: "web",
				languageName: n % 7 === 0 ? "French" : "English",
				liveContext: screen(n),
				caller: { oid: who, groups: [], tier: "base" },
			};
			const outcome = await host.startTurn(input);
			expect(outcome.kind).toBe("started");
			if (outcome.kind !== "started") break;
			const events: TurnEvent[] = [];
			const reader = outcome.events.getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				events.push(value);
			}
			expect(events.at(-1)).toMatchObject({ type: "finish" });
			await factory.settled?.();
			expect(composed).toHaveBeenCalledTimes(n);
			const prompt = (await composed.mock.results.at(-1)?.value) as
				| instructions.TurnPrompt
				| undefined;
			const [, fresh] = chosen.mock.calls.at(-1) ?? [];
			turns.push({
				n,
				steps: fake.turns().slice(before),
				blocks: prompt?.blocks ?? {},
				fresh: fresh?.block ?? null,
			});
		}
	} finally {
		composed.mockRestore();
		chosen.mockRestore();
		quiet();
		undo();
		factory.extractor.extract((_, kept) => [...new Set([...kept, REMEMBERED])]);
		await host.eraseResource(who);
		await host.stop();
		await factory.teardown();
	}
	expect(turns).toHaveLength(TURNS);
	return turns;
}

/** Part three as a layout renders it: only the personalization's blocks decide it. */
const part3 = (blocks: PersonalizationInput) =>
	composeSystemPromptParts({
		guardrails: "",
		persona: "",
		personalization: blocks,
	});

/** A request as one layout would have sent it: its instructions and the items the model reads. */
type Layout = (
	turn: Turn,
	seen: SeenTurn,
) => { instructions: string; input: Item[] };

/** The instructions before part three: the version's, the same in every layout. */
function fixedOf(seen: SeenTurn, sent: string): string {
	expect(seen.instructions.endsWith(sent)).toBe(true);
	return seen.instructions.slice(0, seen.instructions.length - sent.length);
}

const withNote = (items: Item[], text: string) =>
	items.map((item) =>
		isNote(item) ? { ...item, content: [{ type: "input_text", text }] } : item,
	);

const OWN: Record<string, Layout> = {
	before: (turn, seen) => {
		const sent = part3(turn.blocks);
		return {
			instructions:
				fixedOf(seen, sent.stable) +
				part3({ ...turn.blocks, memory: turn.fresh }).personalization,
			input: seen.items.filter((item) => !isNote(item)),
		};
	},
	note: (turn, seen) => {
		const sent = part3(turn.blocks);
		// Memory in the note, where the thread's tail would be, which a typed turn never has: the note's order before memory left it.
		const note = part3({
			...turn.blocks,
			memory: null,
			recentConversation: turn.fresh,
		}).volatile;
		return {
			instructions:
				fixedOf(seen, sent.stable) +
				part3({ ...turn.blocks, memory: null }).stable,
			input: withNote(seen.items, note),
		};
	},
	shipped: (_, seen) => ({
		instructions: seen.instructions,
		input: seen.items,
	}),
};

/** The person's messages with the screen they were on, as a second text part the conversation keeps. */
function screenInMessages(items: Item[]): Item[] {
	return items.map((item) => {
		if (item.type !== "message" || item.role !== "user") return item;
		const content = item.content as { type: string; text?: string }[];
		const n = Number(/Question (\d+)\./.exec(JSON.stringify(content))?.[1]);
		const block = renderLiveContextBlock(
			screen(n).map((line) => `${line.label}: ${line.value}`),
		);
		return n && block
			? { ...item, content: [...content, { type: "input_text", text: block }] }
			: item;
	});
}

const SERVICE: Record<string, Layout> = {
	before: (turn, seen) => ({
		instructions:
			fixedOf(seen, part3(turn.blocks).personalization) +
			part3({ ...turn.blocks, memory: turn.fresh }).personalization,
		input: seen.items,
	}),
	shipped: (_, seen) => ({
		instructions: seen.instructions,
		input: seen.items,
	}),
	screen: (turn, seen) => ({
		instructions:
			fixedOf(seen, part3(turn.blocks).personalization) +
			part3({ ...turn.blocks, liveContext: null }).personalization,
		input: screenInMessages(seen.items),
	}),
};

interface Row {
	turn: number;
	input: Record<string, number>;
	cached: Record<string, number>;
	/** What the shipped layout's first request of the turn read from the cache. */
	opened: number;
	/** Where its history starts: the first item the model reads. */
	first: string;
}

function measure(turns: Turn[], layouts: Record<string, Layout>): Row[] {
	const caches = Object.fromEntries(
		Object.keys(layouts).map((name) => [name, promptCache()]),
	);
	return turns.map((turn) => {
		const row: Row = {
			turn: turn.n,
			input: {},
			cached: {},
			opened: 0,
			first: "",
		};
		turn.steps.forEach((seen, step) => {
			for (const [name, layout] of Object.entries(layouts)) {
				const reading = caches[name]?.send(layout(turn, seen)) ?? {
					inputTokens: 0,
					cachedTokens: 0,
				};
				row.input[name] = (row.input[name] ?? 0) + reading.inputTokens;
				row.cached[name] = (row.cached[name] ?? 0) + reading.cachedTokens;
				if (step === 0 && name === "shipped") row.opened = reading.cachedTokens;
			}
		});
		// The stand-in gives a stored message a new id each request; its words say where the history starts.
		row.first = JSON.stringify(turn.steps[0]?.items[0]?.content);
		return row;
	});
}

function shares(rows: Row[], layouts: string[]): Record<string, number> {
	return Object.fromEntries(
		layouts.map((name) => {
			const input = rows.reduce((sum, r) => sum + (r.input[name] ?? 0), 0);
			const cached = rows.reduce((sum, r) => sum + (r.cached[name] ?? 0), 0);
			return [name, cached / input];
		}),
	);
}

function print(store: string, rows: Row[], layouts: string[]) {
	if (process.env.CACHE_BASELINE !== "1") return;
	console.log(`\n${store}`);
	console.log(
		`turn  ${layouts.map((name) => `${`input-${name}`.padStart(14)}  ${`cached-${name}`.padStart(15)}`).join("  ")}`,
	);
	for (const r of rows)
		console.log(
			`${String(r.turn).padStart(4)}  ${layouts.map((name) => `${String(r.input[name]).padStart(14)}  ${String(r.cached[name]).padStart(15)}`).join("  ")}`,
		);
	const share = shares(rows, layouts);
	for (const name of layouts) {
		const input = rows.reduce((sum, r) => sum + (r.input[name] ?? 0), 0);
		const cached = rows.reduce((sum, r) => sum + (r.cached[name] ?? 0), 0);
		console.log(
			`total ${store} ${name}: input ${input}, cached ${cached} (${((share[name] ?? 0) * 100).toFixed(1)}%), uncached ${input - cached}`,
		);
	}
}

t(
	"on the own store, with the per-turn blocks after the person's message and memory the thread's snapshot, a thread reads most of its prompt from the cache, and a cut of its history misses one turn",
	async () => {
		const turns = await converse("own");
		// Each turn's first request ends with the note, after the person's message.
		for (const turn of turns)
			expect(isNote(turn.steps[0]?.items.at(-1) ?? {})).toBe(true);
		const layouts = Object.keys(OWN);
		const rows = measure(turns, OWN);
		print("own store (store: false)", rows, layouts);
		const share = shares(rows, layouts);
		// On these rules: about a fifth before (its tool steps alone), more with the note, most with memory held still too.
		expect(share.before).toBeLessThan(0.3);
		expect(share.note).toBeGreaterThan(0.55);
		expect(share.shipped).toBeGreaterThan(0.75);
		expect(share.shipped).toBeGreaterThan(share.note ?? 1);
		// A cut is a turn whose history starts later than the last one's: that turn's first request alone reads nothing.
		const cuts = rows.filter((r, i) => i > 0 && r.first !== rows[i - 1]?.first);
		expect(cuts.length).toBeGreaterThan(0);
		const missed = rows.filter((r) => r.turn > 1 && r.opened === 0);
		expect(missed.map((r) => r.turn)).toEqual(cuts.map((r) => r.turn));
	},
	30_000,
);

t(
	"on the service's conversations, part three whole in the instructions misses with every screen, memory snapshot or not; the screen in the person's message would read most of it",
	async () => {
		const turns = await converse("foundry");
		// Nothing rides after the person's message on this store.
		for (const turn of turns)
			for (const seen of turn.steps)
				expect(seen.input.some(isNote)).toBe(false);
		const layouts = Object.keys(SERVICE);
		const rows = measure(turns, SERVICE);
		print("service's conversations (store: true)", rows, layouts);
		const share = shares(rows, layouts);
		// The screen changes every turn, so only a turn's later steps read anything, whatever memory does.
		expect(share.before).toBeLessThan(0.3);
		expect(share.shipped).toBeLessThan(0.3);
		expect(Math.abs((share.shipped ?? 0) - (share.before ?? 0))).toBeLessThan(
			0.02,
		);
		// Not shipped: the screen kept in the conversation, the instructions moved only by the language.
		expect(share.screen).toBeGreaterThan(0.5);
	},
	30_000,
);
