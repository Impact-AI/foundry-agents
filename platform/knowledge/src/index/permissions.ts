import type { SearchClient } from "@azure/search-documents";
import { processSingleton, withDeadline } from "@platform/config";
import { searchTrims, settledAccessSettings } from "../config/access";
import { knowledgeSettings } from "../config/knowledge";
import {
	elevatedRead,
	PERSON_TOKEN_HEADER,
	permissionSearchClient,
	plainRead,
	type SearchRead,
	TRIMMING_PROBE,
} from "./client";
import { FIELD } from "./definition";
import type { ChunkDocument } from "./documents";
import { oneOf } from "./odata";

/**
 * Azure AI Search's own document permissions, as the second way a search is
 * held to a document's readers (`access.enforcedBy: "searchPermissions"`).
 * The index's `oids` and `groups` are marked as its `userIds` and
 * `groupIds` permission filters and the option is enabled (`client.ts`,
 * `withPermissionFilters`); every query for a person then carries that
 * person's own Search token, and the service returns only the chunks whose
 * fields name them, a group of theirs it resolves through Microsoft Graph,
 * or `all`. A query with no token is answered with the `all` chunks only.
 *
 * In this mode the backend sends no readers clause, so everything rests on
 * the index trimming. That is a property of the index's definition, which a
 * serving identity cannot read, so it is shown by what the index answers
 * ({@link probeTrimming}) before any search relies on it.
 */

/**
 * Two chunks the job's `index` step writes for the probe, of no document
 * and flagged, so nothing ever serves them: one everybody may read, one
 * nobody may. `none` is the service's own value for a field that grants
 * nobody.
 */
export const PERMISSION_CANARIES = {
	open: "permission-canary-open",
	sealed: "permission-canary-sealed",
} as const;

export const PERMISSION_CANARY_READERS = {
	[PERMISSION_CANARIES.open]: { oids: [], groups: ["all"] },
	[PERMISSION_CANARIES.sealed]: { oids: ["none"], groups: ["none"] },
} as const;

export type IndexTrimming =
	/** The open chunk came back and the sealed one did not: Search trims this index. */
	| "trimmed"
	/** The sealed chunk came back: nothing is trimmed, and a search with no readers clause would return every document. */
	| "untrimmed"
	/** Neither came back: the job's `index` step has not marked this index. */
	| "unmarked";

/**
 * What the index answers a query that carries nobody's token. A trimmed
 * index answers it with the chunks open to everyone and no others; an
 * untrimmed one with every chunk the filter admits.
 */
export async function probeTrimming(
	client: SearchClient<ChunkDocument> = permissionSearchClient(),
): Promise<IndexTrimming> {
	const { deadlineMs } = (await knowledgeSettings()).retrieval;
	const found = await withDeadline(
		(abortSignal) =>
			client.search("*", {
				filter: oneOf(FIELD.key, Object.values(PERMISSION_CANARIES)),
				select: [FIELD.key],
				top: 2,
				abortSignal,
			}),
		deadlineMs,
		() =>
			new Error(
				`the index did not say whether it trims within ${deadlineMs}ms`,
			),
	);
	const seen = new Set<string>();
	for await (const hit of found.results) seen.add(hit.document.chunkId);
	if (seen.has(PERMISSION_CANARIES.sealed)) return "untrimmed";
	return seen.has(PERMISSION_CANARIES.open) ? "trimmed" : "unmarked";
}

/**
 * How long one answer of the probe stands. An index stops trimming only by
 * the job's `index` step run with the setting changed back, which waits
 * this long, and the settings memo's own life, before it does
 * (`pipeline/ensure.ts`).
 */
export const TRIMMING_PROBE_TTL_MS = 30_000;

interface HeldProbe {
	at: number;
	trimming: Promise<IndexTrimming>;
}

/**
 * Whether Search trims this index, asked at most once per
 * {@link TRIMMING_PROBE_TTL_MS} per process. A probe that fails is asked
 * again by the next search, and fails that search as any failed request to
 * the index does.
 */
export async function indexTrims(): Promise<boolean> {
	const held = processSingleton(
		TRIMMING_PROBE,
		(): { probe: HeldProbe | null } => ({
			probe: null,
		}),
	);
	let probe = held.probe;
	if (!probe || Date.now() - probe.at >= TRIMMING_PROBE_TTL_MS) {
		const asked: HeldProbe = { at: Date.now(), trimming: probeTrimming() };
		asked.trimming.catch(() => {
			if (held.probe === asked) held.probe = null;
		});
		held.probe = asked;
		probe = asked;
	}
	return (await probe.trimming) === "trimmed";
}

/**
 * How the migrate job reads the index: every chunk, whoever its readers
 * are, which on an index Search trims is an elevated read. The job's
 * identity holds Search Index Data Contributor, the role the service asks
 * for it; nothing that answers a person calls this.
 */
export async function jobRead(): Promise<SearchRead> {
	return searchTrims(await settledAccessSettings())
		? elevatedRead()
		: plainRead();
}

/** Why Search would not evaluate the token a query carried for its person. */
export type PersonTokenRefusal =
	/** An application's or a managed identity's token: Search evaluates people only. */
	| "not_a_person"
	/** Not a token the service could read. */
	| "unreadable"
	/** A token for another audience than Search's. */
	| "wrong_audience"
	/** The request went to a service version without Search's permissions. */
	| "unsupported_api_version"
	/** Refused for the header, in words this code does not know. */
	| "refused"
	/** A knowledge base's `retrieve` failed its query of the index while carrying the token, and does not say why. */
	| "unexplained_by_base";

export const PERSON_TOKEN_REFUSED = "knowledge.person_token_refused";

/**
 * Search refused the person's token, so the search failed: never an empty
 * result, which would read as "the library holds nothing for you", and
 * never retried without the token, which would answer with the public
 * documents as if they were the person's whole view.
 */
export class PersonTokenRefusedError extends Error {
	readonly code = PERSON_TOKEN_REFUSED;
	constructor(
		readonly reason: PersonTokenRefusal,
		cause: unknown,
	) {
		super(`${PERSON_TOKEN_REFUSED}: ${REFUSALS[reason]}`, { cause });
		this.name = "PersonTokenRefusedError";
	}
}

const REFUSALS: Record<PersonTokenRefusal, string> = {
	not_a_person:
		"Azure AI Search refused the token as a service principal's; it evaluates a signed-in person's delegated token only",
	unreadable:
		"Azure AI Search could not read the token sent for the person asking",
	wrong_audience:
		"the token sent for the person asking is not for Azure AI Search (audience https://search.azure.com)",
	unsupported_api_version:
		"the request went to a service version that does not carry Azure AI Search's document permissions",
	refused: "Azure AI Search refused the token sent for the person asking",
	unexplained_by_base:
		"the knowledge base's query of the index failed while it carried the person's token, and the base does not pass on why; it answers a token the index refuses for its signature, its audience or its age this way",
};

/** The service's own words for each refusal, as its index queries and a knowledge base's `retrieve` answer them. */
const SAID: [RegExp, PersonTokenRefusal][] = [
	[/service principal token/i, "not_a_person"],
	[/BearerReadAccessTokenFailed/i, "unreadable"],
	[/InvalidAudience/i, "wrong_audience"],
	[/PermissionFilterNotSupportedInApiVersion/i, "unsupported_api_version"],
	[new RegExp(PERSON_TOKEN_HEADER, "i"), "refused"],
];

function refusalIn(err: unknown): PersonTokenRefusal | null {
	if (!(err instanceof Error)) return null;
	const { code } = err as { code?: unknown };
	const said = `${typeof code === "string" ? code : ""} ${err.message}`;
	return SAID.find(([words]) => words.test(said))?.[1] ?? null;
}

/**
 * What a knowledge base's `retrieve` answers when its own query of the
 * index failed: a 502 that names the source and, for most refusals of a
 * token, nothing else. Observed behavior, not a documented contract: the
 * index's `InvalidSignature`, `InvalidAudience` and
 * `BearerReadAccessTokenFailed` all arrive as these words.
 */
const BASE_QUERY_FAILED = /answered 502:[\s\S]*Failed to query search index/i;

/**
 * For the `catch` of a request that carried a person's token: a refusal of
 * that token is thrown as {@link PersonTokenRefusedError}, said once on
 * stderr with the service's words (which never hold the token); anything
 * else is thrown as it came. With `carriedToken`, a knowledge base's
 * unexplained failure to query the index is one too: the base hides the
 * index's reason, and a search that failed with the person's token on it
 * is answered as the library being unavailable, never as a tool that broke.
 */
export function throwExplained(
	err: unknown,
	options: { carriedToken?: boolean } = {},
): never {
	const reason =
		refusalIn(err) ??
		(options.carriedToken &&
		err instanceof Error &&
		BASE_QUERY_FAILED.test(err.message)
			? "unexplained_by_base"
			: null);
	if (!reason) throw err;
	const refused = new PersonTokenRefusedError(reason, err);
	console.error(
		`[knowledge] ${refused.message}; the search failed and returned nothing. The service said: ${(err as Error).message.slice(0, 300)}`,
	);
	throw refused;
}
