import type { DocumentSource } from "@platform/agent";
import {
	type CallerAccess,
	chunkOrdinal,
	type DocumentCard,
	type KnowledgeBaseEffort,
	knowledgeBaseSearch,
	knowledgeSettings,
	listDocuments,
	PersonTokenRefusedError,
	picturesOf,
	type RetrievalRefusal,
	readDocument as readLibraryDocument,
	retrieve,
	type SearchOptions,
} from "@platform/knowledge";
import { STAGE_MEDIA_ROUTE } from "./surfaces";

/**
 * The knowledge base as the stage sees it: a search whose pictures are
 * addressed by path on this deployment's own media route, grouped into the
 * cards the library draws, and one document rendered for the reader. The
 * knowledge search tool and the `/library` routes read through here, so the
 * agent and the interface are handed the same documents under the same ids.
 */

const MAX_PASSAGES = 6;

/**
 * Where the browser asks for a picture: the web app's media route
 * (`STAGE_MEDIA_ROUTE`) and then the picture's blob in the library
 * container. A path, never a URL into the store, so nothing a client holds
 * can open a blob, and short enough that a model retyping it into a stage
 * control does not damage it.
 */
export function mediaPath(path: string | null | undefined): string | null {
	return path
		? `${STAGE_MEDIA_ROUTE}${path.split("/").map(encodeURIComponent).join("/")}`
		: null;
}

export interface LibraryPassage {
	/** `<document>:<page>`: names the passage in a tool result; it is never written into an answer. */
	id: string;
	documentId: string;
	title: string;
	text: string;
	tags: string[];
	mediaUrl: string | null;
}

export interface LibraryDocument {
	id: string;
	title: string;
	summary: string;
	tags: string[];
	thumbnailUrl?: string;
}

/** A card as the sources under an answer show it: the id the chip opens, the title it reads, the picture it carries. */
export function sourceOf(card: LibraryDocument): DocumentSource {
	return {
		id: card.id,
		title: card.title,
		...(card.thumbnailUrl ? { thumbnailUrl: card.thumbnailUrl } : {}),
	};
}

export interface LibrarySearch {
	passages: LibraryPassage[];
	documents: LibraryDocument[];
	unmatchedTerms: string[];
	refused: RetrievalRefusal | null;
}

/** One card per document, in the order it first appeared, showing the first picture any of its passages had. */
function documentsOf(
	passages: LibraryPassage[],
	summaries: Map<string, string>,
) {
	const documents = new Map<string, LibraryDocument>();
	for (const passage of passages) {
		const card = documents.get(passage.documentId) ?? {
			id: passage.documentId,
			title: passage.title,
			summary: summaries.get(passage.documentId) ?? "",
			tags: passage.tags,
		};
		card.thumbnailUrl ??= passage.mediaUrl ?? undefined;
		documents.set(passage.documentId, card);
	}
	return [...documents.values()];
}

/** The catalogue's cards, whether it holds more than they show, and why it shows none when it was refused. */
export interface LibraryListing {
	documents: LibraryDocument[];
	truncated: boolean;
	refused: RetrievalRefusal | null;
}

/**
 * The catalogue as the caller may read it, as the library's cards: every
 * document, no query, no ranker. A picture is its own thumbnail; a
 * document's thumbnail is the first picture its first chunk shows, lifted
 * as a search lifts a passage's. A caller who may read nothing gets no
 * cards and the reason; `truncated` says the cards are not the whole
 * catalogue.
 */
export async function listLibrary(
	access: CallerAccess | null,
	options: { tags?: readonly string[] } = {},
): Promise<LibraryListing> {
	const listing = await listDocuments(access, options);
	return {
		documents: listing.documents.map(libraryDocument),
		truncated: listing.truncated,
		refused: listing.refused,
	};
}

function libraryDocument(card: DocumentCard): LibraryDocument {
	return {
		id: card.id,
		title: card.title,
		summary: card.summary,
		tags: card.tags,
		...(card.picture
			? { thumbnailUrl: mediaPath(card.picture.path) ?? undefined }
			: {}),
	};
}

/**
 * A search as the caller: who is asking rides to the readers clause, so
 * under enforcement a person reads what their groups may and nothing else,
 * and a turn nobody verified gets no passages and a refusal, never the open
 * corpus. Tags are a constraint the caller set, so they ride as the search's
 * filter. The library's cards ask for one passage a document, so a long one
 * does not crowd the others off.
 */
export async function searchLibrary(
	query: string,
	access: CallerAccess | null,
	options: {
		tags?: readonly string[];
		topK?: number;
		maxPerDocument?: number;
		/**
		 * `knowledgeBase`: the knowledge base chooses the chunks
		 * (`knowledgeBaseSearch`); the readers clause and the served filter
		 * still apply to what it chose. The hybrid query otherwise.
		 */
		engine?: "hybrid" | "knowledgeBase";
		/** The effort a `knowledgeBase` search is asked at. */
		effort?: KnowledgeBaseEffort;
		/** The bound on one search request; absent: the process's search deadline. */
		deadlineMs?: number;
		/** When the caller's whole request ends, where it makes several searches under one budget (`retrieve`). */
		endsAt?: number;
	} = {},
): Promise<LibrarySearch> {
	const tags = options.tags?.filter((t) => t.trim()) ?? [];
	const onBase = options.engine === "knowledgeBase";
	const result = await retrieve(query, {
		topK: options.topK ?? MAX_PASSAGES,
		maxPerDocument: options.maxPerDocument,
		deadlineMs: options.deadlineMs,
		endsAt: options.endsAt,
		access,
		...(tags.length ? { spec: { tags } } : {}),
		...(onBase
			? {
					search: (opts: SearchOptions) =>
						knowledgeBaseSearch(opts, options.effort ?? "minimal"),
				}
			: {}),
	});
	// A passage is its chunk whole. The chunk's size is the indexer's
	// `chunkChars` (at most 8000), the one setting that bounds a passage, so
	// a call hands the model at most `topK` chunks of that size. No second
	// cap is applied here: one would cut a hit short of the sentence the
	// question was about, in a chunk every search finds and none can return
	// whole.
	const passages = result.hits.map((hit) => ({
		id: `${hit.documentId}:${chunkOrdinal(hit.chunkId)}`,
		documentId: hit.documentId,
		title: hit.title,
		text: hit.text,
		tags: hit.tags,
		mediaUrl: mediaPath(picturesOf(hit)[0]?.path),
	}));
	return {
		passages,
		documents: documentsOf(
			passages,
			new Map(result.hits.map((h) => [h.documentId, h.summary])),
		),
		unmatchedTerms: result.unmatchedTerms,
		refused: result.refused,
	};
}

/**
 * The most single-word searches one empty library search is followed by: a
 * bound on what one request spends, each an embedding and a reranked query.
 *
 * ponytail: the first words of the query, function words among them; the
 * words past the bound are not searched.
 */
const MAX_TERM_SEARCHES = 8;
/** A word shorter than this is not searched alone: "of", "km", an initial. */
const MIN_TERM_LENGTH = 3;

/**
 * The query's distinct words, in its order, as the searches an empty answer
 * is followed by. A combining mark is part of its word, composed where it
 * can be: a script written with marks has words, and a lowercased dotted
 * capital I is an i and a mark.
 */
function termsOf(query: string): string[] {
	const words = query
		.normalize("NFC")
		.toLowerCase()
		.split(/[^\p{L}\p{N}\p{M}]+/u)
		.filter((word) => word.length >= MIN_TERM_LENGTH);
	return [...new Set(words)].slice(0, MAX_TERM_SEARCHES);
}

/**
 * The library's cards for a query: one passage a document, so a card is a
 * document. A query that names several unrelated subjects scores every
 * document below the reranker's floor, each being about one of them, and
 * the cards would say the library holds nothing it does hold. So a query of
 * more than one word that finds nothing is asked again a word at a time,
 * and the cards are the documents those searches found: in the order of the
 * words, then each search's own, a document once. Every one is this same
 * search as this same caller under these same tags, so the cards are what
 * the person would have found asking for each word themselves, and nothing
 * else. A search that found a document is returned as it is; a refused one
 * is not asked again.
 *
 * The whole request has one budget of time, twice `retrieval.deadlineMs`
 * from its start: the first search has all of it, a request under tags
 * being at most two queries of one deadline each (`retrieve`), and the
 * words, asked together, have what it left. A word's query is bound by what
 * is left when it is sent, and one with nothing left is not sent; either is
 * a word's search that failed, below. So a slow service costs a request two
 * deadlines at most, not one for every query in a row.
 *
 * The follow-up is bounded as the first search is. A word's search under
 * tags is asked again without them when it finds nothing (`retrieve`), so
 * under tags half as many words are asked and the queries stay within the
 * bound; and the cards are at most the first search's own most. A word's
 * search that fails is left out and said on stderr, since the first search
 * answered and the cards are no worse for a word not asked. Two answers are
 * not a miss and are never returned as one: a word's search refused for the
 * caller is the whole answer, no cards and the reason, and a person's token
 * Search refused is thrown as it came.
 */
export async function searchLibraryCards(
	query: string,
	access: CallerAccess | null,
	options: { tags?: readonly string[] } = {},
): Promise<Pick<LibrarySearch, "documents" | "refused">> {
	const endsAt =
		Date.now() + 2 * (await knowledgeSettings()).retrieval.deadlineMs;
	const search = (text: string) =>
		searchLibrary(text, access, {
			tags: options.tags,
			maxPerDocument: 1,
			endsAt,
		});
	const whole = await search(query);
	const tagged = options.tags?.some((t) => t.trim()) ?? false;
	const terms = termsOf(query).slice(
		0,
		tagged ? MAX_TERM_SEARCHES / 2 : MAX_TERM_SEARCHES,
	);
	if (whole.refused || whole.documents.length || terms.length < 2) return whole;
	const documents = new Map<string, LibraryDocument>();
	for (const found of await Promise.allSettled(terms.map(search))) {
		if (found.status === "rejected") {
			const err: unknown = found.reason;
			if (err instanceof PersonTokenRefusedError) throw err;
			console.error(
				`[backend] a library search for one word of a query failed and was left out: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`,
			);
			continue;
		}
		if (found.value.refused)
			return { documents: [], refused: found.value.refused };
		for (const card of found.value.documents)
			if (!documents.has(card.id)) documents.set(card.id, card);
	}
	return {
		documents: [...documents.values()].slice(0, MAX_PASSAGES),
		refused: null,
	};
}

export interface DocumentMedia {
	type: "image";
	url: string;
	title?: string;
}

export interface DocumentView extends LibraryDocument {
	sections: { heading: string; text: string }[];
	/** The sections' text is Markdown, for the reader to render; otherwise it is shown as written. */
	markdown: boolean;
	media: DocumentMedia[];
}

/**
 * One document for the reader: its sections in order and its pictures as
 * media. Null for a document that is absent or not this caller's to read —
 * the two are one answer, so an id cannot be probed.
 */
export async function readDocument(
	id: string,
	access: CallerAccess | null,
): Promise<DocumentView | null> {
	const document = await readLibraryDocument(id, access);
	if (!document) return null;
	const media = document.pictures.flatMap((picture) => {
		const url = mediaPath(picture.path);
		return url
			? [
					{
						type: "image" as const,
						url,
						...(picture.title ? { title: picture.title } : {}),
					},
				]
			: [];
	});
	return {
		id: document.id,
		title: document.title,
		summary: document.summary,
		tags: document.tags,
		...(media[0] ? { thumbnailUrl: media[0].url } : {}),
		sections: document.sections,
		markdown: document.markdown,
		media,
	};
}
