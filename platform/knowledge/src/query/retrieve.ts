import type { SearchHit } from "../types";
import { accessClauseFor, type RetrievalRefusal } from "./access";
import { type SearchOptions, searchChunks, searchDeadlineMs } from "./search";
import type { QuerySpec } from "./spec";
import { unmatchedQueryTerms } from "./unmatched-terms";

/**
 * Retrieval end to end: run the question under the constraints the caller
 * set, relax them if they matched nothing, and say what was given up.
 *
 * A filtered search has a failure an unfiltered one does not: a filter can
 * be right about the question and wrong about the corpus. "Pictures of the
 * depot" finds nothing if the library's depot pictures are all inside
 * documents, and the honest answer is the documents, said to be documents.
 * The ladder drops the tags first (the corpus is the authority on what it
 * was tagged with), then the kinds (somebody who asked for pictures asked
 * for pictures, but an empty answer is worse than a differently shaped
 * one).
 *
 * `relaxed` is what lets a caller say "here are the pictures" only when it
 * is true. `unmatchedTerms` is the same idea one level down, for the words
 * the query carried that no filter ever expressed.
 *
 * The readers clause is not a rung. It rides on every search as `access`,
 * outside the spec the ladder rewrites, and a caller nobody can identify is
 * refused before the first search rather than widened by the last.
 */

export type RelaxedConstraint = "tags" | "kinds";

export interface RetrievalResult {
	hits: SearchHit[];
	/** Constraints dropped to get any results, in the order dropped. Empty means every constraint applied. */
	relaxed: RelaxedConstraint[];
	/** Distinctive words of the question that appear in none of the hits. */
	unmatchedTerms: string[];
	/** Why no search was run, when none was: the caller reports it, since an empty answer must not pass for a miss. */
	refused: RetrievalRefusal | null;
}

export interface RetrieveOptions
	extends Pick<
		SearchOptions,
		"topK" | "maxPerDocument" | "minScore" | "access" | "deadlineMs"
	> {
	/** The constraints the caller set; absent, the question is searched unfiltered. */
	spec?: QuerySpec;
	/**
	 * When the caller's whole request ends, as a time (`Date.now()`), where
	 * it makes several retrievals under one budget: each rung is then bound
	 * by `deadlineMs` or by what is left until then, whichever is less, and
	 * a rung with nothing left is not asked, the retrieval failing as a
	 * search that did not answer does. Absent: each rung has `deadlineMs`.
	 */
	endsAt?: number;
	/** The search, injectable so the ladder is testable without an endpoint. */
	search?: (opts: SearchOptions) => Promise<SearchHit[]>;
}

interface Rung {
	spec: QuerySpec;
	dropped: RelaxedConstraint[];
}

function rungs(spec: QuerySpec): Rung[] {
	const out: Rung[] = [{ spec, dropped: [] }];
	if (spec.tags?.length && spec.kinds?.length)
		out.push({ spec: { kinds: spec.kinds }, dropped: ["tags"] });
	const last = out[out.length - 1] as Rung;
	if (Object.keys(last.spec).length)
		out.push({
			spec: {},
			dropped: [
				...(spec.tags?.length ? (["tags"] as const) : []),
				...(spec.kinds?.length ? (["kinds"] as const) : []),
			],
		});
	return out;
}

/** The bound on the next rung: its own, or what is left of the caller's budget, whichever is less. */
async function rungDeadlineMs(
	opts: Pick<RetrieveOptions, "deadlineMs" | "endsAt">,
): Promise<number | undefined> {
	if (opts.endsAt === undefined) return opts.deadlineMs;
	const left = opts.endsAt - Date.now();
	if (left <= 0)
		throw new Error("search was not asked: the request's time had run out");
	return Math.min(opts.deadlineMs ?? (await searchDeadlineMs()), left);
}

export async function retrieve(
	question: string,
	opts: RetrieveOptions = {},
): Promise<RetrievalResult> {
	const access = await accessClauseFor(opts.access);
	if (access.kind === "refused")
		return { hits: [], relaxed: [], unmatchedTerms: [], refused: access.code };

	const search = opts.search ?? searchChunks;
	const result = (hits: SearchHit[], relaxed: RelaxedConstraint[]) => ({
		hits,
		relaxed,
		unmatchedTerms: unmatchedQueryTerms(question, hits),
		refused: null,
	});
	const base = {
		query: question,
		topK: opts.topK,
		maxPerDocument: opts.maxPerDocument,
		minScore: opts.minScore,
		access: opts.access,
	};

	const ladder = rungs(opts.spec ?? {});
	let last: SearchHit[] = [];
	for (const rung of ladder) {
		last = await search({
			...base,
			...rung.spec,
			deadlineMs: await rungDeadlineMs(opts),
		});
		if (last.length) return result(last, rung.dropped);
	}
	// Every rung empty, the unfiltered one included: the library has nothing.
	// The full ladder is reported, because an empty `relaxed` would read as
	// "every constraint applied and matched nothing".
	return result(last, ladder[ladder.length - 1]?.dropped ?? []);
}
