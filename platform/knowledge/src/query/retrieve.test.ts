import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { resetAccessSettings } from "../config/access";
import { stagedAccessSettings } from "../testing/fake-config";
import type { SearchHit } from "../types";
import { retrieve } from "./retrieve";
import type { SearchOptions } from "./search";
import type { QuerySpec } from "./spec";

/**
 * The ladder against a recorded search: which constraints were dropped to
 * get rows, and whether the caller is told. Rows reported with an empty
 * `relaxed` are ones a caller may describe in the words of the filter.
 */

function hit(documentId: string, text = "some passage"): SearchHit {
	return {
		documentId,
		path: `lib/${documentId}.png`,
		kind: "picture",
		chunkId: `${documentId}_pages_0`,
		score: 1,
		rerankerScore: 2.5,
		title: documentId,
		summary: "",
		text,
		tags: [],
	};
}

const FULL_SPEC: QuerySpec = { tags: ["nfc"], kinds: ["picture"] };

/** Answers on the nth call and returns nothing before it; records what it was sent. */
function searchAnsweringOn(n: number, answer = [hit("a")]) {
	const calls: SearchOptions[] = [];
	const search = async (opts: SearchOptions) => {
		calls.push(opts);
		return calls.length === n ? answer : [];
	};
	return { calls, search };
}

afterEach(() => {
	resetAccessSettings();
});

describe("a question with no constraints never climbs the ladder", () => {
	test("one query, nothing relaxed", async () => {
		const { calls, search } = searchAnsweringOn(1);
		const out = await retrieve("tell me about the radar", { search });
		expect(calls).toHaveLength(1);
		expect(calls[0]?.query).toBe("tell me about the radar");
		expect(out.relaxed).toEqual([]);
		expect(out.hits).toHaveLength(1);
	});
});

describe("the ladder relaxes in order and reports what it dropped", () => {
	const question = "show me NFC images";

	test("the full spec answering means nothing was relaxed", async () => {
		const { calls, search } = searchAnsweringOn(1);
		const out = await retrieve(question, { spec: FULL_SPEC, search });
		expect(out.relaxed).toEqual([]);
		expect(calls[0]?.tags).toEqual(["nfc"]);
		expect(calls[0]?.kinds).toEqual(["picture"]);
	});

	test("the tags first, the kinds last, and three queries at most", async () => {
		const second = searchAnsweringOn(2);
		expect(
			(await retrieve(question, { spec: FULL_SPEC, search: second.search }))
				.relaxed,
		).toEqual(["tags"]);
		expect(second.calls[1]?.tags).toBeUndefined();
		expect(second.calls[1]?.kinds).toEqual(["picture"]);

		const third = searchAnsweringOn(3);
		expect(
			(await retrieve(question, { spec: FULL_SPEC, search: third.search }))
				.relaxed,
		).toEqual(["tags", "kinds"]);
		expect(third.calls[2]?.kinds).toBeUndefined();

		const never = searchAnsweringOn(99);
		const out = await retrieve(question, {
			spec: FULL_SPEC,
			search: never.search,
		});
		expect(never.calls).toHaveLength(3);
		expect(out.hits).toEqual([]);
		expect(out.relaxed).toEqual(["tags", "kinds"]);
	});

	test("only the constraints a spec actually had can be relaxed", async () => {
		const kindsOnly = searchAnsweringOn(2);
		const out = await retrieve("pictures", {
			spec: { kinds: ["picture"] },
			search: kindsOnly.search,
		});
		expect(kindsOnly.calls).toHaveLength(2);
		expect(out.relaxed).toEqual(["kinds"]);

		const tagsOnly = searchAnsweringOn(2);
		expect(
			(
				await retrieve("NFC notes", {
					spec: { tags: ["nfc"] },
					search: tagsOnly.search,
				})
			).relaxed,
		).toEqual(["tags"]);
	});
});

describe("the readers clause is not a rung", () => {
	const caller = { oid: "p-1", groups: ["g-1"] };

	test("every rung of the ladder carries the caller unchanged, the unfiltered last one included", async () => {
		const never = searchAnsweringOn(99);
		const out = await retrieve("show me NFC images", {
			spec: FULL_SPEC,
			search: never.search,
			access: caller,
		});
		expect(never.calls).toHaveLength(3);
		for (const call of never.calls) expect(call.access).toBe(caller);
		expect(never.calls[2]?.tags).toBeUndefined();
		expect(out.refused).toBeNull();
	});

	test("with enforcement on and nobody asking, no search runs and the refusal is named", async () => {
		const restore = stagedAccessSettings({ enforceAccessControl: true });
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const { calls, search } = searchAnsweringOn(1);
			const out = await retrieve("anything", {
				spec: FULL_SPEC,
				search,
				access: null,
			});
			expect(calls).toHaveLength(0);
			expect(out).toMatchObject({
				hits: [],
				relaxed: [],
				refused: "unidentified_caller",
			});
			expect(error).toHaveBeenCalledTimes(1);
			const seen = await retrieve("anything", {
				spec: FULL_SPEC,
				search,
				access: caller,
			});
			expect(seen.refused).toBeNull();
			expect(calls).toHaveLength(1);
		} finally {
			error.mockRestore();
			restore();
		}
	});
});

describe("a search that missed still answers, and says which words it never found", () => {
	test("unmatched terms ride on every result", async () => {
		const { search } = searchAnsweringOn(1, [
			hit("a", "the thermal imager read surface heat"),
		]);
		const out = await retrieve("show me NFC images of the headland", {
			search,
		});
		expect(out.unmatchedTerms).toEqual(["nfc", "headland"]);
		const empty = await retrieve("anything", {
			search: async () => [],
		});
		expect(empty.unmatchedTerms).toEqual([]);
	});
});

describe("a ladder under the caller's budget of time", () => {
	test("each rung is bound by its own deadline or what is left of the budget, whichever is less, and a rung with nothing left is not asked", async () => {
		const { calls, search } = searchAnsweringOn(3);
		const endsAt = Date.now() + 400;
		await retrieve("show me NFC images", {
			spec: FULL_SPEC,
			search,
			deadlineMs: 5000,
			endsAt,
		});
		expect(calls).toHaveLength(3);
		for (const call of calls) {
			expect(call.deadlineMs).toBeGreaterThan(0);
			expect(call.deadlineMs).toBeLessThanOrEqual(400);
		}
		// A budget longer than the rung's own deadline leaves the rung its own.
		const roomy = searchAnsweringOn(1);
		await retrieve("radar", {
			search: roomy.search,
			deadlineMs: 5000,
			endsAt: Date.now() + 60_000,
		});
		expect(roomy.calls[0]?.deadlineMs).toBe(5000);
		// Without a budget, a rung's deadline is the caller's, as given.
		const plain = searchAnsweringOn(1);
		await retrieve("radar", { search: plain.search });
		expect(plain.calls[0]?.deadlineMs).toBeUndefined();

		const late = searchAnsweringOn(1);
		await expect(
			retrieve("radar", { search: late.search, endsAt: Date.now() - 1 }),
		).rejects.toThrow("the request's time had run out");
		expect(late.calls).toHaveLength(0);
	});
});
