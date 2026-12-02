import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { cosmosDatabase } from "@platform/cosmos";
import { REDIS_AVAILABLE } from "@platform/redis/testing";
import type { AgentProduct, TurnEvent, TurnInput } from "../index";
import type { FoundryAgentHost } from "./host";
import { chooseMemory, type MemorySnapshot } from "./memory-snapshot";
import type { FakeFoundry } from "./testing/fake-foundry";
import { foundryParityFactory, REMEMBERED } from "./testing/parity-factory";
import { beforeThreadPatch } from "./testing/thread-patches";
import { readThreadDocument, type ThreadDocument } from "./threads";

/**
 * What is remembered, as a typed turn sends it: the block as the thread's
 * window last started with it, kept on the thread's document, so the
 * part of the prompt it rides in stays the same from turn to turn. The rule alone,
 * then the host on the stand-in service and the own history store (the
 * service's conversations are `conversations.test.ts`'s).
 */

const fresh = (statements: string[] | null) => ({
	statements,
	block: statements
		? `<person_memory>${statements.join("|")}</person_memory>`
		: null,
});
const ownWindow = { started: false, store: "own" as const };

describe("the rule", () => {
	test("a thread's first turn takes a snapshot of what it read", () => {
		const chosen = chooseMemory(undefined, fresh(["a", "b"]), ownWindow);
		expect(chosen.block).toBe(fresh(["a", "b"]).block);
		expect(chosen.snapshot?.block).toBe(chosen.block);
		expect(chosen.snapshot?.held).toHaveLength(2);
		// Hashes, never the statements themselves beside the block.
		expect(JSON.stringify(chosen.snapshot?.held)).not.toContain('"a"');
	});

	test("the snapshot stands while every statement it was taken from is remembered, whatever was learned since", () => {
		const taken = chooseMemory(undefined, fresh(["a"]), ownWindow).snapshot;
		const later = chooseMemory(taken, fresh(["c", "a"]), ownWindow);
		expect(later).toEqual({ block: fresh(["a"]).block });
		// Nothing remembered then: nothing sent, though something is now.
		const none = chooseMemory(undefined, fresh([]), ownWindow).snapshot;
		expect(chooseMemory(none, fresh(["a"]), ownWindow)).toEqual({
			block: fresh([]).block,
		});
	});

	test("a statement no longer remembered, or a window that starts, takes it again", () => {
		const taken = chooseMemory(
			undefined,
			fresh(["a", "b"]),
			ownWindow,
		).snapshot;
		const gone = chooseMemory(taken, fresh(["a"]), ownWindow);
		expect(gone.block).toBe(fresh(["a"]).block);
		expect(gone.snapshot?.held).toHaveLength(1);
		const cut = chooseMemory(taken, fresh(["c", "a", "b"]), {
			started: true,
			store: "own",
		});
		expect(cut.block).toBe(fresh(["c", "a", "b"]).block);
		expect(cut.snapshot).toBeDefined();
	});

	test("on the service's conversations a snapshot of an earlier UTC day is taken again; on the own store it stands", () => {
		const now = new Date("2026-10-20T08:00:00Z");
		const taken = chooseMemory(
			undefined,
			fresh(["a"]),
			ownWindow,
			new Date("2026-10-19T23:00:00Z"),
		).snapshot;
		const service = { started: false, store: "foundry" as const };
		expect(
			chooseMemory(taken, fresh(["b", "a"]), service, now).snapshot,
		).toBeDefined();
		expect(chooseMemory(taken, fresh(["b", "a"]), ownWindow, now)).toEqual({
			block: fresh(["a"]).block,
		});
		const today = chooseMemory(undefined, fresh(["a"]), service, now).snapshot;
		expect(chooseMemory(today, fresh(["b", "a"]), service, now)).toEqual({
			block: fresh(["a"]).block,
		});
	});

	test("a read that failed sends nothing and keeps nothing; a snapshot that cannot be read is said and taken again", () => {
		const taken = chooseMemory(undefined, fresh(["a"]), ownWindow).snapshot;
		expect(chooseMemory(taken, fresh(null), ownWindow)).toEqual({
			block: null,
		});
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const chosen = chooseMemory({ block: 3 }, fresh(["a"]), ownWindow);
			expect(chosen.snapshot).toBeDefined();
			expect(error).toHaveBeenCalledTimes(1);
			// A snapshot cleared by an edit is nothing to say.
			expect(
				chooseMemory(null, fresh(["a"]), ownWindow).snapshot,
			).toBeDefined();
			expect(error).toHaveBeenCalledTimes(1);
		} finally {
			error.mockRestore();
		}
	});
});

const product: AgentProduct = {
	agentId: "snapshot",
	serviceName: "snapshot-agent",
	toolKeys: [],
	persona: async () => "# CORE IDENTITY\nYou are the library's assistant.",
	guardrails: () => "You decline anything outside the library.",
	behaviour: ({ surface }) => `On the ${surface} surface, answer in one line.`,
	tools: () => ({}),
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
	factory.answer("On the second shelf.");
});

afterAll(async () => {
	if (!REDIS_AVAILABLE) return;
	await host.stop();
	await factory.teardown();
});

async function run(input: TurnInput): Promise<void> {
	const outcome = await host.startTurn(input);
	expect(outcome.kind).toBe("started");
	if (outcome.kind !== "started") return;
	const events: TurnEvent[] = [];
	const reader = outcome.events.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		events.push(value);
	}
	expect(events.at(-1)).toMatchObject({ type: "finish" });
	await factory.settled?.();
}

const turn = (who: string, threadId: string, content: string): TurnInput => ({
	resourceId: who,
	threadId,
	messages: [{ id: crypto.randomUUID(), role: "user", content }],
	surface: "web",
	languageName: "English",
	caller: { oid: who, groups: [], tier: "base" },
});

/** What holds for the thread, as the latest response's input opens with it after part three's opening (`placePersonalization`). */
const told = () => {
	const held = fake.turns().at(-1)?.input[1];
	expect(held?.role).toBe("developer");
	return JSON.stringify(held?.content);
};

/** The latest response's developer notes after the conversation, the part of part three that changes per turn. */
const note = () => {
	const input = fake.turns().at(-1)?.input ?? [];
	const opened = input.findIndex((item) => item.role !== "developer");
	return JSON.stringify(
		input.slice(opened).filter((item) => item.role === "developer"),
	);
};

/** Every statement the person said is remembered: what they say each turn. */
function rememberWhatIsSaid() {
	factory.extractor.extract((messages, kept) => [
		...new Set([
			...messages
				.filter((m) => m.startsWith("user: "))
				.map((m) => m.slice("user: ".length)),
			...kept,
		]),
	]);
}

function restoreExtractor() {
	factory.extractor.extract((_, kept) => [...new Set([...kept, REMEMBERED])]);
}

/** The threads container, its patches refused while `refuse` says so. */
const refusePatches = (refuse: (args: unknown[]) => boolean) =>
	beforeThreadPatch((args) => {
		if (refuse(args)) throw new Error("the account is throttled");
	});

t(
	"what is remembered rides before the conversation as the thread's window began with it: the same bytes every turn while memory learns, and read afresh at a cut, in the same patch as the history's new start",
	async () => {
		const { resourceId: who } = await factory.person();
		const threadId = "thread-snapshot";
		rememberWhatIsSaid();
		const undo = factory.editAgent({ history: { maxItems: 6 } });
		const sent: string[] = [];
		const starts: (number | undefined)[] = [];
		const snapshots: (MemorySnapshot | null | undefined)[] = [];
		try {
			for (let n = 1; n <= 9; n++) {
				await run(turn(who, threadId, `Learned ${n}.`));
				sent.push(told());
				expect(note()).not.toContain("<person_memory>");
				const thread = (await readThreadDocument(
					who,
					threadId,
				)) as ThreadDocument;
				starts.push(thread.historyStart);
				snapshots.push(thread.memory);
			}
		} finally {
			undo();
			restoreExtractor();
			await host.eraseResource(who);
		}
		// The first turn snapshots what was remembered then: nothing.
		expect(snapshots[0]).toMatchObject({ block: null, held: [] });
		expect(sent[0]).not.toContain("<person_memory>");
		// Each cut is a turn whose history start moved; the snapshot moves with it, and only then.
		const cuts = starts.flatMap((start, i) =>
			i > 0 && start !== starts[i - 1] ? [i] : [],
		);
		expect(cuts.length).toBeGreaterThanOrEqual(2);
		for (let i = 1; i < sent.length; i++) {
			if (cuts.includes(i)) {
				expect(sent[i]).not.toBe(sent[i - 1]);
				// Everything said before the cut is remembered now and sent.
				expect(sent[i]).toContain("<person_memory>");
				expect(sent[i]).toContain(`Learned ${i}.`);
				expect(sent[i]).not.toContain(`Learned ${i + 1}.`);
				expect(snapshots[i]?.at).not.toBe(snapshots[i - 1]?.at);
			} else {
				// Memory learned the last turn's words, and what was sent did not move.
				expect(sent[i]).toBe(sent[i - 1] as string);
				expect(snapshots[i]).toEqual(snapshots[i - 1]);
			}
		}
	},
);

t(
	"a snapshot that was not kept costs the cache and never the turn: the next turn reads afresh and keeps it; one that cannot be read is said and taken again",
	async () => {
		const { resourceId: who } = await factory.person();
		const threadId = "thread-snapshot-failed";
		rememberWhatIsSaid();
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const restore = refusePatches((args) =>
				JSON.stringify(args).includes('"/memory"'),
			);
			try {
				await run(turn(who, threadId, "I keep bees."));
			} finally {
				restore();
			}
			expect(error.mock.calls.map((c) => String(c[0]))).toContain(
				"[agent] where a thread's window starts was not kept:",
			);
			expect((await readThreadDocument(who, threadId))?.memory).toBeUndefined();
			await run(turn(who, threadId, "And the maps?"));
			const second = told();
			expect(second).toContain("I keep bees.");
			expect(
				(await readThreadDocument(who, threadId))?.memory?.block,
			).toContain("I keep bees.");
			await run(turn(who, threadId, "And the globes?"));
			expect(told()).toBe(second);

			// A snapshot the document holds in a shape no turn wrote.
			await cosmosDatabase()
				.container("threads")
				.patch(threadId, who, [{ op: "set", path: "/memory", value: "torn" }]);
			error.mockClear();
			await run(turn(who, threadId, "And the charts?"));
			expect(error.mock.calls.map((c) => String(c[0]))).toContain(
				"[agent] a thread's memory snapshot could not be read:",
			);
			expect(told()).toContain("And the globes?");
			expect(
				(await readThreadDocument(who, threadId))?.memory?.block,
			).toContain("And the globes?");
		} finally {
			error.mockRestore();
			restoreExtractor();
			await host.eraseResource(who);
		}
	},
);

t(
	"what the person removes, corrects or forgets is never sent again on any thread, and a correction reaches the next turn; an erase takes every snapshot with its thread",
	async () => {
		const { resourceId: who } = await factory.person();
		rememberWhatIsSaid();
		try {
			await run(turn(who, "thread-a", "I keep bees."));
			await run(turn(who, "thread-b", "I sail."));
			await run(turn(who, "thread-a", "Hello again."));
			expect(told()).not.toContain("I sail.");
			await run(turn(who, "thread-c", "Hello."));
			expect(told()).toContain("I keep bees.");
			expect(told()).toContain("I sail.");
			const items = (await host.readMemory(who)).items;
			const bees = items.find((item) => item.content === "I keep bees.");
			const sail = items.find((item) => item.content === "I sail.");

			// A correction clears every thread's snapshot: the next turn on each reads it.
			expect(
				await host.updateMemoryItem(who, sail?.id ?? "-", "Sails dinghies."),
			).toBeTruthy();
			for (const id of ["thread-a", "thread-b", "thread-c"])
				expect((await readThreadDocument(who, id))?.memory).toBeNull();
			await run(turn(who, "thread-a", "What do I do?"));
			expect(told()).toContain("Sails dinghies.");
			expect(told()).not.toContain("I sail.");
			await run(turn(who, "thread-c", "Still there?"));
			expect(told()).toContain("I keep bees.");

			// The clear fails, and a removal still is never sent: the snapshot stands only while all it was taken from is remembered.
			const error = spyOn(console, "error").mockImplementation(() => {});
			const restore = refusePatches((args) =>
				JSON.stringify(args).includes('"/memory"'),
			);
			try {
				expect(await host.removeMemoryItem(who, bees?.id ?? "-")).toBe(true);
			} finally {
				restore();
				error.mockRestore();
			}
			expect(
				(await readThreadDocument(who, "thread-c"))?.memory?.block,
			).toContain("I keep bees.");
			await run(turn(who, "thread-c", "Anything else?"));
			expect(told()).not.toContain("I keep bees.");

			expect(await host.forgetMemory(who)).toBe(true);
			await run(turn(who, "thread-b", "Remember me?"));
			expect(told()).not.toContain("<person_memory>");
		} finally {
			restoreExtractor();
			await host.eraseResource(who);
		}
		for (const id of ["thread-a", "thread-b", "thread-c"])
			expect(await readThreadDocument(who, id)).toBeNull();
	},
);

t(
	"a clear that fails on one thread still clears every other: the edit stands, and that thread's next turn takes a snapshot afresh",
	async () => {
		const { resourceId: who } = await factory.person();
		rememberWhatIsSaid();
		const ids = ["thread-1", "thread-2", "thread-3"];
		try {
			await run(turn(who, "thread-0", "I keep bees."));
			for (const id of ids) await run(turn(who, id, "Hello."));
			for (const id of ids)
				expect((await readThreadDocument(who, id))?.memory?.block).toContain(
					"I keep bees.",
				);
			const bees = (await host.readMemory(who)).items.find(
				(item) => item.content === "I keep bees.",
			);

			const error = spyOn(console, "error").mockImplementation(() => {});
			const restore = refusePatches(
				(args) =>
					args[0] === "thread-2" && JSON.stringify(args).includes('"/memory"'),
			);
			try {
				expect(await host.removeMemoryItem(who, bees?.id ?? "-")).toBe(true);
				expect(error).toHaveBeenCalledTimes(1);
			} finally {
				restore();
				error.mockRestore();
			}
			expect((await readThreadDocument(who, "thread-1"))?.memory).toBeNull();
			expect((await readThreadDocument(who, "thread-3"))?.memory).toBeNull();
			expect(
				(await readThreadDocument(who, "thread-2"))?.memory?.block,
			).toContain("I keep bees.");

			await run(turn(who, "thread-2", "Anything else?"));
			expect(told()).not.toContain("I keep bees.");
			const after = (await readThreadDocument(who, "thread-2"))?.memory;
			expect(after?.block ?? "").not.toContain("I keep bees.");
			expect(after?.held).toBeDefined();
		} finally {
			restoreExtractor();
			await host.eraseResource(who);
		}
	},
);

t(
	"a forget that lands after a turn read memory and before it kept its snapshot leaves no snapshot of what was forgotten",
	async () => {
		const { resourceId: who } = await factory.person();
		const threadId = "thread-forgot-mid-turn";
		rememberWhatIsSaid();
		let forgot = false;
		const restore = beforeThreadPatch(async (args) => {
			const memory = (args[2] as { path: string; value: unknown }[]).find(
				(op) => op.path === "/memory",
			);
			if (args[0] !== threadId || !memory?.value || forgot) return;
			forgot = true;
			expect(await host.forgetMemory(who)).toBe(true);
		});
		try {
			await run(turn(who, "thread-said", "I keep bees."));
			await run(turn(who, threadId, "Hello."));
			// The turn read memory before the forget, and sent what it read.
			expect(told()).toContain("I keep bees.");
		} finally {
			restore();
			restoreExtractor();
		}
		try {
			expect(forgot).toBe(true);
			const thread = await readThreadDocument(who, threadId);
			expect(JSON.stringify(thread?.memory ?? null)).not.toContain(
				"I keep bees.",
			);
		} finally {
			await host.eraseResource(who);
		}
	},
);

for (const edit of ["forget", "correct"] as const)
	t(
		`a second edit (${edit}) that lands on a thread whose snapshot is already cleared, between its turn's read of memory and its write, leaves nothing stored of what it took away`,
		async () => {
			const { resourceId: who } = await factory.person();
			const threadId = `thread-second-${edit}`;
			rememberWhatIsSaid();
			try {
				await run(turn(who, "thread-said", "I keep bees."));
				await run(turn(who, "thread-sailed", "I sail."));
				await run(turn(who, threadId, "Hello."));
				const items = (await host.readMemory(who)).items;
				const bees = items.find((item) => item.content === "I keep bees.");
				const sail = items.find((item) => item.content === "I sail.");
				// The first edit: every snapshot cleared, the bees still remembered.
				expect(await host.removeMemoryItem(who, sail?.id ?? "-")).toBe(true);
				expect((await readThreadDocument(who, threadId))?.memory).toBeNull();

				let edited = false;
				const restore = beforeThreadPatch(async (args) => {
					const memory = (args[2] as { path: string; value: unknown }[]).find(
						(op) => op.path === "/memory",
					);
					if (args[0] !== threadId || !memory?.value || edited) return;
					edited = true;
					if (edit === "forget")
						expect(await host.forgetMemory(who)).toBe(true);
					else
						expect(
							await host.updateMemoryItem(who, bees?.id ?? "-", "Keeps wasps."),
						).toBeTruthy();
				});
				try {
					await run(turn(who, threadId, "Still there?"));
					expect(told()).toContain("I keep bees.");
				} finally {
					restore();
				}
				expect(edited).toBe(true);
				expect(
					JSON.stringify(
						(await readThreadDocument(who, threadId))?.memory ?? null,
					),
				).not.toContain("I keep bees.");
			} finally {
				restoreExtractor();
				await host.eraseResource(who);
			}
		},
	);

t(
	"an edit that changes nothing — a correction or removal of no statement, a forget of nothing — leaves every snapshot as it was",
	async () => {
		const { resourceId: who } = await factory.person();
		const threadId = "thread-edit-nothing";
		rememberWhatIsSaid();
		try {
			await run(turn(who, "thread-said-first", "I keep bees."));
			await run(turn(who, threadId, "Hello."));
			const taken = (await readThreadDocument(who, threadId))?.memory;
			expect(taken?.block).toContain("I keep bees.");
			expect(await host.updateMemoryItem(who, "no-such-item", "x")).toBeNull();
			expect(await host.removeMemoryItem(who, "no-such-item")).toBe(false);
			expect((await readThreadDocument(who, threadId))?.memory).toEqual(taken);

			// Nothing remembered: a forget finds nothing, and the snapshot of nothing stands.
			expect(await host.forgetMemory(who)).toBe(true);
			restoreExtractor();
			factory.extractor.extract(() => []);
			await run(turn(who, threadId, "Remember me?"));
			const empty = (await readThreadDocument(who, threadId))?.memory;
			expect(empty).toMatchObject({ block: null });
			expect(await host.forgetMemory(who)).toBe(false);
			expect((await readThreadDocument(who, threadId))?.memory).toEqual(empty);
		} finally {
			restoreExtractor();
			await host.eraseResource(who);
		}
	},
);
