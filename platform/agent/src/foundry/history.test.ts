import { expect, test } from "bun:test";
import { steppedHistory } from "./history";
import type { StoredItem } from "./turn/input";

/**
 * Where a turn's history starts, turn after turn on a thread that outgrows
 * the bound: held while everything since fits, so the prompt every turn
 * begins with stays the same for the model's cache, then moved forward
 * once, by about half, rather than by an item or two each turn.
 */

const BOUND = { maxItems: 10, maxChars: 100_000 };

/** A thread of `exchanges` turns, each the person's words and the answer, as its documents newest first: every person's item one size, every answer another. */
function thread(exchanges: number) {
	const documents: { seq: number; item: StoredItem }[] = [];
	for (let n = 1; n <= exchanges; n++)
		for (const role of ["user", "assistant"]) {
			const seq = documents.length + 1;
			documents.push({
				seq,
				item: {
					id: `t.${String(seq).padStart(3, "0")}`,
					type: "message",
					role,
					content: [
						{
							type: "input_text",
							text: `${role} ${String(n).padStart(3, "0")}`,
						},
					],
				},
			});
		}
	return documents.reverse();
}

test("past the bound, the first item given holds turn to turn and then jumps forward by about half", () => {
	let start: number | undefined;
	const firsts: number[] = [];
	const truncated: boolean[] = [];
	for (let exchanges = 1; exchanges <= 14; exchanges++) {
		const newest = thread(exchanges);
		const given = steppedHistory(
			newest.slice(0, BOUND.maxItems + 1),
			BOUND,
			start,
		);
		start = given.start;
		const first = given.items[0];
		expect(first).toMatchObject({ type: "message", role: "user" });
		expect(given.items.length).toBeLessThanOrEqual(BOUND.maxItems);
		firsts.push(newest.find((d) => d.item.id === first?.id)?.seq ?? -1);
		truncated.push(given.truncated);
	}
	// Whole while the thread fits (five exchanges, ten items); then cut back
	// to five items' worth, at the person's words — two exchanges — and held
	// for four turns, until it fills the bound again.
	expect(firsts).toEqual([1, 1, 1, 1, 1, 9, 9, 9, 9, 17, 17, 17, 17, 25]);
	expect(truncated).toEqual([
		false,
		false,
		false,
		false,
		false,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
	]);
});

test("the same holds for the bound in characters", () => {
	// Room for five exchanges' characters, and items to spare.
	const chars = thread(5).reduce(
		(sum, d) => sum + JSON.stringify(d.item).length,
		0,
	);
	const bound = { maxItems: 200, maxChars: chars };
	let start: number | undefined;
	const firsts: number[] = [];
	for (let exchanges = 1; exchanges <= 10; exchanges++) {
		const newest = thread(exchanges);
		const given = steppedHistory(newest, bound, start);
		start = given.start;
		firsts.push(
			newest.find((d) => d.item.id === given.items[0]?.id)?.seq ?? -1,
		);
	}
	expect(firsts).toEqual([1, 1, 1, 1, 1, 9, 9, 9, 9, 17]);
});

test("a start no longer among the items read is as if there were none; the latest words are given whatever their size", () => {
	const newest = thread(3);
	expect(steppedHistory(newest, BOUND, 999)).toMatchObject({
		start: 999,
		truncated: false,
	});
	expect(steppedHistory(newest, BOUND, 999).items).toHaveLength(6);
	const tight = steppedHistory(
		newest,
		{ maxItems: 10, maxChars: 1 },
		undefined,
	);
	expect(tight.items.map((i) => i.id)).toEqual(["t.005", "t.006"]);
	expect(tight).toMatchObject({ start: 5, truncated: true });
});
