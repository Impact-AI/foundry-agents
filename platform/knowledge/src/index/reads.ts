import { withDeadline } from "@platform/config";
import { knowledgeSettings } from "../config/knowledge";
import { plainRead, type SearchRead } from "./client";
import { FIELD } from "./definition";
import type { ChunkDocument } from "./documents";
import { odataQuote } from "./odata";
import { throwExplained } from "./permissions";

/**
 * Reading chunks by filter rather than by relevance: the walks a job makes
 * over a library, and the read of one document's chunks for the reader.
 */

/** The service's own cap on one page of results. */
const PAGE = 1000;

/**
 * How long the migrate job waits for one page of a walk. A page of a
 * thousand chunks with their text, or of a hundred with their vectors, is
 * megabytes, and the job has nobody waiting on it: the bound is there so a
 * request the service never answers ends the step, not to hold a page to a
 * turn's time.
 */
export const JOB_PAGE_DEADLINE_MS = 120_000;

/**
 * Every chunk a filter admits, in key order, all pages. Keyset rather than
 * the SDK's continuation: a continued `*` search pages by `$skip`, which the
 * service refuses past 100,000, and a walk that stopped there would leave a
 * removed file's chunks searchable. Each page asks for the keys after the
 * last one it saw. `read` is the client the walk goes through and what its
 * requests carry: a person's token, or the job's elevated read, on an index
 * Search trims.
 *
 * Each page's request is bounded and explained as a search's is: one the
 * service does not answer within `deadlineMs` fails the walk, and a refusal
 * of the person's token is thrown by name (`throwExplained`). The bound is
 * a page's, never the walk's, so a walk over a whole index takes as long as
 * its pages do. Absent, it is a search's own (`retrieval.deadlineMs`), for
 * the walks that answer a person; the job's walks give
 * {@link JOB_PAGE_DEADLINE_MS}.
 */
export async function* walkChunks<K extends keyof ChunkDocument>(
	filter: string | null,
	select: readonly K[],
	read: SearchRead = plainRead(),
	deadlineMs?: number,
): AsyncGenerator<Pick<ChunkDocument, K | "chunkId">> {
	const deadline =
		deadlineMs ?? (await knowledgeSettings()).retrieval.deadlineMs;
	let after: string | null = null;
	for (;;) {
		const clauses: string[] = [
			...(filter ? [`(${filter})`] : []),
			...(after === null ? [] : [`${FIELD.key} gt ${odataQuote(after)}`]),
		];
		const res = await withDeadline(
			(abortSignal) =>
				read.client.search("*", {
					...read.options,
					abortSignal,
					filter: clauses.length ? clauses.join(" and ") : undefined,
					select: [...new Set<keyof ChunkDocument>([FIELD.key, ...select])],
					orderBy: [`${FIELD.key} asc`],
					top: PAGE,
				}),
			deadline,
			() =>
				new Error(
					`the index did not answer a page of chunks within ${deadline}ms`,
				),
		).catch(throwExplained);
		let seen = 0;
		for await (const hit of res.results) {
			const doc = hit.document as Pick<ChunkDocument, K | "chunkId">;
			seen++;
			after = doc.chunkId;
			yield doc;
		}
		if (seen < PAGE) return;
	}
}
