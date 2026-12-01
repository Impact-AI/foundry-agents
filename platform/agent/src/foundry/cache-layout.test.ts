import { expect, spyOn, test } from "bun:test";
import {
	composeSystemPromptParts,
	escapeTemplate,
	type PersonalizationInput,
	part,
	renderLastConversationBlock,
	todayLine,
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
 * documented rules (`testing/cache-model.ts`): scripted threads, on each
 * history store, every request they sent run through the model as the
 * service renders it — the instructions, then the items the model reads:
 * on the own store the input sent, on the service's conversations the
 * conversation's items before the response, then its input — and as earlier
 * layouts would have sent the same turns, through one cache per layout, as
 * one deployment's. Each earlier layout is rebuilt from the blocks the turn
 * composed (`composeTurnPrompt`) and what memory read just then
 * (`chooseMemory`'s fresh read):
 *
 * - own store: `before` — part three whole in the instructions, memory read
 *   every turn; `note` — the thread's blocks and memory's snapshot in the
 *   instructions, the date, the screen and the language in a note after the
 *   person's message; `shipped` — as sent: only the date and the language
 *   of part three in the instructions, the input opening with part three's
 *   opening behind an explicit breakpoint, then what holds for the thread,
 *   and the screen with the language's reminder after the person's message.
 *   A second person's thread follows the first's.
 * - service's conversations: `before` — part three whole in the
 *   instructions, memory read every turn; `shipped` — as sent: part three
 *   less the screen in the instructions, the screen in the person's own
 *   message when it changed.
 *
 * `CACHE_BASELINE=1` prints each store's turns and the totals.
 */

const STEPS = "steps";
const TURNS = 30;
/** The second person's turns, on a thread of their own after the first's. */
const SECOND_TURNS = 4;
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
const isDeveloper = (item: Item) =>
	item.type === "message" && item.role === "developer";

/** The screen a turn's person is on: a page of their own each turn, the most a screen can change. */
const screen = (n: number) => [{ label: "Open page", value: `page ${n}` }];

/** One turn as sent: whose, its responses, the blocks it composed, and what memory read just then. */
interface Turn {
	who: 1 | 2;
	n: number;
	steps: SeenTurn[];
	blocks: PersonalizationInput;
	fresh: string | null;
}

/** The scripted threads, on a store of their own: the first person's 30 turns — a tool step every fourth, memory learning every fifth, a new screen every turn, French every seventh — then the second person's first turns. */
async function converse(
	history: HistoryStoreKind,
	secondTurns: number,
): Promise<Turn[]> {
	const factory = foundryParityFactory({ memory: "own", history });
	const host = (await factory.create(product)) as FoundryAgentHost;
	const fake = factory.fake();
	await host.start();
	factory.answer("On the second shelf, by the window.");
	const people = [await factory.person(), await factory.person()];
	// Another person: what they wrote is their own.
	await factory.editPerson(
		people[1]?.resourceId ?? "",
		"I catalogue sea charts.",
	);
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
		for (const [who, count] of [
			[1, TURNS],
			[2, secondTurns],
		] as const)
			for (let n = 1; n <= count; n++) {
				const resourceId = people[who - 1]?.resourceId ?? "";
				epoch = Math.floor(n / 5);
				if (n % 4 === 2)
					fake.script({ calls: [{ id: `call_${n}`, name: STEPS, args: {} }] });
				const before = fake.turns().length;
				const input: TurnInput = {
					resourceId,
					threadId: `thread-cache-layout-${who}`,
					messages: [
						{
							id: crypto.randomUUID(),
							role: "user",
							content: `Question ${n}.`,
						},
					],
					surface: "web",
					languageName: n % 7 === 0 ? "French" : "English",
					liveContext: screen(n),
					caller: { oid: resourceId, groups: [], tier: "base" },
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
				expect(composed).toHaveBeenCalledTimes(turns.length + 1);
				const prompt = (await composed.mock.results.at(-1)?.value) as
					| instructions.TurnPrompt
					| undefined;
				const [, fresh] = chosen.mock.calls.at(-1) ?? [];
				turns.push({
					who,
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
		for (const person of people) await host.eraseResource(person.resourceId);
		await host.stop();
		await factory.teardown();
	}
	expect(turns).toHaveLength(TURNS + secondTurns);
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

/** The instructions before what a turn put after them: the version's, the same in every layout. */
function fixedOf(seen: SeenTurn, sent: string): string {
	expect(seen.instructions.endsWith(sent)).toBe(true);
	return seen.instructions.slice(0, seen.instructions.length - sent.length);
}

/** The items the model reads with none of part three among them: the thread's and the turn's. */
const threadItems = (items: Item[]) =>
	items.filter((item) => !isDeveloper(item));

/** The layout before the note: the thread's blocks and memory's snapshot in the instructions; the date, the screen and the language after the person's message. */
function noteLayout(turn: Turn, seen: SeenTurn) {
	const b = turn.blocks;
	const held = part("personalization", [
		b.identity,
		b.dossier,
		b.memory,
		renderLastConversationBlock(b.lastConversationAt, b.today),
	]);
	const note = part("personalization", [
		b.today ? todayLine(b.today) : null,
		b.liveContext,
		b.language,
	]);
	return {
		instructions: fixedOf(seen, part3(b).leading) + escapeTemplate(held ?? ""),
		input: [
			...threadItems(seen.items),
			{
				type: "message",
				role: "developer",
				content: [{ type: "input_text", text: `CONTINUED\n\n${note}` }],
			},
		],
	};
}

const OWN: Record<string, Layout> = {
	before: (turn, seen) => ({
		instructions:
			fixedOf(seen, part3(turn.blocks).leading) +
			part3({ ...turn.blocks, memory: turn.fresh }).personalization,
		input: threadItems(seen.items),
	}),
	note: noteLayout,
	shipped: (_, seen) => ({
		instructions: seen.instructions,
		input: seen.items,
	}),
};

/** The person's messages with the screen's part a turn added taken off: as a layout that never added it sent them. */
function unscreened(items: Item[]): Item[] {
	return items.map((item) =>
		item.type === "message" &&
		item.role === "user" &&
		Array.isArray(item.content) &&
		item.content.length === 2
			? { ...item, content: item.content.slice(0, 1) }
			: item,
	);
}

const SERVICE: Record<string, Layout> = {
	before: (turn, seen) => ({
		instructions:
			fixedOf(seen, part3(turn.blocks).unscreened) +
			part3({ ...turn.blocks, memory: turn.fresh }).personalization,
		input: unscreened(seen.items),
	}),
	shipped: (_, seen) => ({
		instructions: seen.instructions,
		input: seen.items,
	}),
};

interface Row {
	who: number;
	turn: number;
	input: Record<string, number>;
	cached: Record<string, number>;
	/** What each layout's first request of the turn read from the cache. */
	opened: Record<string, number>;
	/** Where its history starts: the first item of the thread's the model reads. */
	first: string;
	/** What holds for the thread, as the shipped layout's first request opened with it. */
	held: string;
	/** Whether the turn was in French: a language of its own, whose instructions only its own turns share. */
	french: boolean;
}

/** Every turn through one cache per layout, the people's turns in the order they were sent, as one deployment's. */
function measure(turns: Turn[], layouts: Record<string, Layout>): Row[] {
	const caches = Object.fromEntries(
		Object.keys(layouts).map((name) => [name, promptCache()]),
	);
	return turns.map((turn) => {
		const row: Row = {
			who: turn.who,
			turn: turn.n,
			input: {},
			cached: {},
			opened: {},
			first: "",
			held: "",
			french: turn.n % 7 === 0,
		};
		turn.steps.forEach((seen, step) => {
			for (const [name, layout] of Object.entries(layouts)) {
				const reading = caches[name]?.send(layout(turn, seen)) ?? {
					inputTokens: 0,
					cachedTokens: 0,
				};
				row.input[name] = (row.input[name] ?? 0) + reading.inputTokens;
				row.cached[name] = (row.cached[name] ?? 0) + reading.cachedTokens;
				if (step === 0) row.opened[name] = reading.cachedTokens;
			}
		});
		const items = turn.steps[0]?.items ?? [];
		// The stand-in gives a stored message a new id each request; its words say where the history starts.
		row.first = JSON.stringify(threadItems(items)[0]?.content);
		row.held = JSON.stringify(items.filter(isDeveloper)[1]?.content);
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
		`who turn  ${layouts.map((name) => `${`input-${name}`.padStart(14)}  ${`cached-${name}`.padStart(15)}`).join("  ")}`,
	);
	for (const r of rows)
		console.log(
			`${String(r.who).padStart(3)} ${String(r.turn).padStart(4)}  ${layouts.map((name) => `${String(r.input[name]).padStart(14)}  ${String(r.cached[name]).padStart(15)}`).join("  ")}`,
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
	"on the own store, part three as input behind a breakpoint after instructions the same for everyone in a language: a thread reads most of its prompt from the cache, and a cut or another person's first turn still reads the whole instructions",
	async () => {
		const turns = await converse("own", SECOND_TURNS);
		const layouts = Object.keys(OWN);
		const rows = measure(turns, OWN);
		print("own store (store: false)", rows, layouts);
		const share = shares(rows, layouts);
		// On these rules: about a fifth before (its tool steps alone), more with the note, most as shipped.
		expect(share.before).toBeLessThan(0.3);
		expect(share.note).toBeGreaterThan(0.7);
		expect(share.shipped).toBeGreaterThan(0.8);
		expect(share.shipped).toBeGreaterThan(share.note ?? 1);
		// What every person's first request shares: the instructions and part three's opening.
		const second = rows.find((r) => r.who === 2 && r.turn === 1);
		const shared = second?.opened.shipped ?? 0;
		expect(shared).toBeGreaterThanOrEqual(1024);
		// Without the breakpoint, another person's first turn reads nothing.
		expect(second?.opened.before).toBe(0);
		expect(second?.opened.note).toBe(0);
		// In English: a cut, or a held part not sent before (memory's snapshot taken again), reads exactly the shared prefix; every other later turn reads past it.
		const first = rows.filter((r) => r.who === 1);
		const english = first.filter((r) => !r.french);
		const cuts = first.filter(
			(r, i) => i > 0 && r.first !== first[i - 1]?.first,
		);
		const fresh = english.filter(
			(r, i) => i > 0 && !english.slice(0, i).some((p) => p.held === r.held),
		);
		expect(cuts.length).toBeGreaterThan(0);
		expect(cuts.every((r) => !r.french)).toBe(true);
		for (const r of cuts) expect(r.opened.shipped).toBe(shared);
		for (const r of english.slice(1))
			if (fresh.includes(r)) expect(r.opened.shipped).toBe(shared);
			else expect(r.opened.shipped).toBeGreaterThan(shared);
		// In French, the instructions are French's: its first turn reads nothing, its later ones at least what French turns share.
		const french = first.filter((r) => r.french);
		expect(french[0]?.opened.shipped).toBe(0);
		for (const r of french.slice(1))
			expect(r.opened.shipped).toBeGreaterThanOrEqual(shared);
		// Before, a cut missed everything.
		for (const r of cuts) expect(r.opened.note).toBe(0);
	},
	60_000,
);

t(
	"on the service's conversations, the screen in the person's message only when it changed, and the rest of part three in the instructions, reads most of the prompt from the cache",
	async () => {
		const turns = await converse("foundry", 0);
		// Nothing of part three rides as a developer message on this store.
		for (const turn of turns)
			for (const seen of turn.steps)
				expect(seen.input.some(isDeveloper)).toBe(false);
		// The screen goes in with the turn's first request when it changed, and only then.
		const screened = turns.filter((turn) =>
			JSON.stringify(turn.steps[0]?.input).includes("live_ui_context"),
		);
		expect(screened.map((turn) => turn.n)).toEqual(
			turns
				.filter(
					(turn) =>
						turn.n === 1 ||
						screen(turn.n)[0]?.value !== screen(turn.n - 1)[0]?.value,
				)
				.map((turn) => turn.n),
		);
		const layouts = Object.keys(SERVICE);
		const rows = measure(turns, SERVICE);
		print("service's conversations (store: true)", rows, layouts);
		const share = shares(rows, layouts);
		// Before, the screen in the instructions missed everything but a turn's later steps.
		expect(share.before).toBeLessThan(0.3);
		expect(share.shipped).toBeGreaterThan(0.85);
	},
	60_000,
);
