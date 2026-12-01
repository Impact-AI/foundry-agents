import {
	processSingleton,
	resetSingleton,
	setSingleton,
	withDeadline,
} from "@platform/config";
import type { KnowledgeBaseEffort } from "../config/knowledge";
import { PERSON_TOKEN_HEADER, searchBearer } from "../index/client";
import { FIELD } from "../index/definition";
import { HIT_FIELDS, type HitDocument, toHit } from "../index/documents";
import { oneOf } from "../index/odata";
import { throwExplained } from "../index/permissions";
import { accessClauseFor, readFor, servedFilter } from "../query/access";
import { type SearchOptions, searchDeadlineMs } from "../query/search";
import { buildFilter } from "../query/spec";
import type { SearchHit } from "../types";
import { knowledgeBaseRetrieveUrl, knowledgeSourceName } from "./definition";

/**
 * The knowledge base's retrieval with the backend as its caller: the
 * search `knowledgeSearch` runs while `retrieval.engine` is
 * `knowledgeBase`, for a typed turn and a live session alike. The base's
 * `retrieve` route chooses the chunks at the effort the call carries, and
 * answers each by its key with the
 * reranker's score. Every call carries the served filter as the source's
 * `filterAddOn`, and under enforcement the caller's readers clause beside
 * it, so the base chooses only among the chunks the hybrid query could
 * find. The backend sets it from the verified identity; the model never
 * sees it. The chunks are then read from the index by those keys under the
 * same clause again, as defense in depth: a key it does not admit is left
 * out and said once. Over the search private
 * endpoint the backend already queries, as its own identity. While Search's
 * permissions enforce (`access.enforcedBy`), both requests carry the
 * person's own token in place of the readers clause, and the service trims
 * what the base may choose and what is read back.
 */

/** One chunk the base chose, in its order. */
export interface KnowledgeBaseChunk {
	key: string;
	rerankerScore: number | null;
}

/** The base's `retrieve` route, standable-in for tests. */
export interface KnowledgeBaseRetriever {
	retrieve(
		query: string,
		effort: KnowledgeBaseEffort,
		signal: AbortSignal,
		/** The served filter, with the readers clause under enforcement, as the source's `filterAddOn`. */
		filter?: string | null,
		/** The person's own Search token, raw, while Search's permissions enforce: the service ANDs its trimming with the filter. */
		personToken?: string | null,
	): Promise<KnowledgeBaseChunk[]>;
}

const RETRIEVER = "knowledge:knowledge-base-retriever";

interface RetrieveResponse {
	references?: {
		type?: unknown;
		docKey?: unknown;
		rerankerScore?: unknown;
	}[];
}

/**
 * The references of a `retrieve` answer that name a chunk of the index, in
 * order: `docKey` is the chunk's key. Anything else names nothing.
 */
export function referencedChunks(body: unknown): KnowledgeBaseChunk[] {
	const references = (body as RetrieveResponse | null)?.references;
	if (!Array.isArray(references)) return [];
	return references.flatMap((ref) =>
		ref?.type === "searchIndex" && typeof ref.docKey === "string" && ref.docKey
			? [
					{
						key: ref.docKey,
						rerankerScore:
							typeof ref.rerankerScore === "number" ? ref.rerankerScore : null,
					},
				]
			: [],
	);
}

/** A document a passage of the base's own tool came from. */
export interface ToolResultDocument {
	/** Null where the result names the document by its title alone. */
	documentId: string | null;
	title: string;
}

/**
 * The documents behind what the base's MCP tool handed an agent
 * (`knowledge_base_retrieve`, when the Agent Service runs the search): the
 * Agent Service writes the tool's result as `{"documents": [{"content":
 * …}]}`, each `content` the passage's source data fields as JSON, which are
 * this index's hit fields (`knowledgeSourceDefinition`). A live session is
 * handed a bare list instead, `[{"ref_id": …, "title": …, "content": …}]`,
 * the passage's words with its document's title and no id: such a passage
 * names its document by the title alone. Each document once, in the order
 * it first appears; a passage that names no document, and a result of any
 * other shape, yields nothing. Known from how the service behaves: neither
 * shape is a documented contract.
 */
export function toolResultDocuments(output: unknown): ToolResultDocument[] {
	let result: unknown = output;
	if (typeof output === "string") {
		try {
			result = JSON.parse(output);
		} catch {
			return [];
		}
	}
	const passages = Array.isArray(result)
		? result
		: (result as { documents?: unknown } | null)?.documents;
	if (!Array.isArray(passages)) return [];
	const found = new Map<string, ToolResultDocument>();
	for (const passage of passages) {
		const content = (passage as { content?: unknown } | null)?.content;
		let fields: { documentId?: unknown; title?: unknown } | null = null;
		try {
			fields = typeof content === "string" ? JSON.parse(content) : null;
		} catch {}
		const id = fields?.documentId;
		if (typeof id === "string" && id) {
			if (!found.has(id))
				found.set(id, {
					documentId: id,
					title: typeof fields?.title === "string" ? fields.title : "",
				});
			continue;
		}
		const title = (passage as { title?: unknown } | null)?.title;
		if (fields === null && typeof title === "string" && title)
			if (!found.has(`title:${title}`))
				found.set(`title:${title}`, { documentId: null, title });
	}
	return [...found.values()];
}

/**
 * The request the minimal base is asked, with the effort on the call, which
 * overrides the base's own query by query (Learn, "Set the retrieval
 * reasoning effort"). At `minimal` the question as one semantic intent: the
 * service refuses messages there ("Messages input not supported when
 * 'minimal' reasoning effort is requested"). Above it the question as a
 * user message, the conversation shape the planner is documented with. The
 * service plans an intent too above `minimal` — it answers a `low` call
 * with intents with a `modelQueryPlanning` step in its activity — although
 * the route's description calls intents queries "to execute without model
 * query planning". Extractive at every effort: the agent writes the answer.
 * A filter goes on the one source as its `filterAddOn`, an OData filter
 * applied to the index (Learn, "Retrieve data using a knowledge base").
 */
export function retrieveRequest(
	query: string,
	effort: KnowledgeBaseEffort,
	filter?: string | null,
): Record<string, unknown> {
	const kind = {
		retrievalReasoningEffort: { kind: effort },
		...(filter
			? {
					knowledgeSourceParams: [
						{
							knowledgeSourceName: knowledgeSourceName(),
							kind: "searchIndex",
							filterAddOn: filter,
						},
					],
				}
			: {}),
	};
	if (effort === "minimal")
		return { intents: [{ type: "semantic", search: query }], ...kind };
	return {
		messages: [{ role: "user", content: [{ type: "text", text: query }] }],
		outputMode: "extractiveData",
		...kind,
	};
}

/**
 * What a `retrieve` call carries: the backend's own bearer, which
 * authorizes the call, and the person's token where Search trims to them,
 * raw. Nothing else: never the header that lifts the trimming.
 */
export function retrieveHeaders(
	bearer: string,
	personToken?: string | null,
): Record<string, string> {
	return {
		Authorization: `Bearer ${bearer}`,
		"Content-Type": "application/json",
		...(personToken ? { [PERSON_TOKEN_HEADER]: personToken } : {}),
	};
}

function knowledgeBaseRetriever(): KnowledgeBaseRetriever {
	return processSingleton(RETRIEVER, (): KnowledgeBaseRetriever => {
		const bearer = searchBearer();
		return {
			async retrieve(query, effort, signal, filter, personToken) {
				const response = await fetch(knowledgeBaseRetrieveUrl(), {
					method: "POST",
					headers: retrieveHeaders(await bearer(), personToken),
					body: JSON.stringify(retrieveRequest(query, effort, filter)),
					signal,
				});
				if (!response.ok)
					throw new Error(
						`knowledge base retrieve answered ${response.status}: ${(await response.text()).slice(0, 300)}`,
					);
				return referencedChunks(await response.json());
			},
		};
	});
}

/** Use `retriever` for the base's route. For tests. */
export function setKnowledgeBaseRetriever(
	retriever: KnowledgeBaseRetriever,
): void {
	setSingleton(RETRIEVER, retriever);
}

export function resetKnowledgeBaseRetriever(): void {
	resetSingleton(RETRIEVER);
}

/**
 * A search on the base, in `searchChunks`' shape, so `retrieve` runs it as
 * it runs the hybrid query: the question to the base, then the chunks it
 * chose read under the clause and the spec's filter, in its order, capped
 * per document and at `topK`. No reranker floor: the base's own ranking
 * stands.
 */
export async function knowledgeBaseSearch(
	opts: SearchOptions,
	effort: KnowledgeBaseEffort = "minimal",
): Promise<SearchHit[]> {
	const access = await accessClauseFor(opts.access);
	if (access.kind === "refused") return [];
	const deadline = opts.deadlineMs ?? (await searchDeadlineMs());
	const chosen = await withDeadline(
		(signal) =>
			knowledgeBaseRetriever().retrieve(
				opts.query.trim(),
				effort,
				signal,
				servedFilter(access),
				access.kind === "permissions" ? access.token : null,
			),
		deadline,
		() => new Error(`knowledge base did not answer within ${deadline}ms`),
	).catch((err) =>
		throwExplained(err, { carriedToken: access.kind === "permissions" }),
	);
	const keys = [...new Set(chosen.map((ref) => ref.key))].filter(
		(key) => !key.includes("|"),
	);
	if (!keys.length) return [];
	const spec = buildFilter(opts);
	// The read-back is a second request, under the same bound as the first.
	const read = readFor(access);
	const found = await withDeadline(
		(abortSignal) =>
			read.client.search("*", {
				...read.options,
				filter: [servedFilter(access), spec, oneOf(FIELD.key, keys)]
					.filter(Boolean)
					.join(" and "),
				select: [...HIT_FIELDS],
				top: keys.length,
				abortSignal,
			}),
		deadline,
		() =>
			new Error(
				`the knowledge base's chunks were not read back within ${deadline}ms`,
			),
	).catch(throwExplained);
	const byKey = new Map<string, HitDocument>();
	for await (const hit of found.results)
		byKey.set(hit.document.chunkId, hit.document as HitDocument);
	const unserved = keys.filter((key) => !byKey.has(key));
	if (unserved.length)
		console.info(
			`[knowledge] knowledge.cited_unserved: ${unserved.length} of ${keys.length} chunk(s) the knowledge base chose are not served (no verdict, flagged, not the caller's to read, or outside the search's filter); left out: ${unserved.join(", ")}`,
		);
	const topK = Math.max(1, opts.topK ?? 6);
	const maxPerDocument = Math.max(1, opts.maxPerDocument ?? topK);
	const hits: SearchHit[] = [];
	const perDocument = new Map<string, number>();
	for (const ref of chosen) {
		const doc = byKey.get(ref.key);
		if (!doc) continue;
		byKey.delete(ref.key);
		const used = perDocument.get(doc.documentId) ?? 0;
		if (used >= maxPerDocument) continue;
		perDocument.set(doc.documentId, used + 1);
		hits.push(toHit(doc, ref.rerankerScore ?? 0, ref.rerankerScore));
		if (hits.length >= topK) break;
	}
	return hits;
}
