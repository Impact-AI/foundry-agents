import {
	type AccessSettings,
	AccessSettingsUnreadError,
	accessSettings,
	searchTrims,
} from "../config/access";
import { personRead, plainRead, type SearchRead } from "../index/client";
import { FIELD } from "../index/definition";
import { anyOf, group, hasValue } from "../index/odata";
import { indexTrims } from "../index/permissions";
import { type DocumentAccess, GLOBAL_ACCESS_GROUP } from "../types";

/**
 * The readers clause: who is asking, as a `$filter` every search carries
 * while access control is enforced. Built from the caller's verified claims
 * — the object id and the group ids the identity provider put on the token
 * — and never from anything a request body said. It is not part of the
 * query's spec on purpose: the relaxation ladder drops a spec's constraints
 * one by one to find rows, and this is the one constraint no empty result
 * may loosen.
 */

/** Who is asking, as the identity provider knows them. */
export interface CallerAccess {
	oid: string;
	groups: readonly string[];
	/**
	 * The person's own access token for Azure AI Search, as their sign-in
	 * issued it and the web app's server forwarded it. Read only while
	 * Search's permissions enforce (`access.enforcedBy`), when it rides on
	 * every query as the identity the service trims to. Never logged, never
	 * stored, and never shown to a model.
	 */
	searchToken?: string | null;
}

/** Why a search returned nothing without being run. */
export type RetrievalRefusal =
	/** Enforcement is on and nobody is asking. */
	| "unidentified_caller"
	/** The `access` document has never been read, so whether enforcement is on is not known. */
	| "access_unreadable"
	/** Search's permissions enforce, and the request carries no token of this person's for Search. */
	| "caller_token_missing"
	/** Search's permissions enforce, and this person's token for Search has run out. */
	| "caller_token_expired"
	/** Search's permissions enforce, and the index does not trim: the job's `index` step has not run since the setting changed. */
	| "index_untrimmed";

export type AccessClause =
	/** Enforcement is off: no clause. */
	| { kind: "open" }
	| { kind: "filter"; filter: string }
	/**
	 * Search trims to `token`'s person; `filter` is what a token cannot say
	 * ({@link permissionResidue}). No readers clause: the service resolves
	 * the person's groups itself.
	 */
	| { kind: "permissions"; token: string; filter: string }
	/** Nothing may be read: nobody is asking under enforcement, or the settings are unread. */
	| { kind: "refused"; code: RetrievalRefusal };

/**
 * `oids/any(t: t eq '<oid>') or groups/any(t: search.in(t, '<g1>|<g2>|all', '|'))`,
 * every literal quoted by `odata.ts`. The group `all` is in the list only
 * while global document access is on, so switching it off hides every
 * document written as global at once rather than from the next ingest.
 */
export function accessFilter(
	access: CallerAccess,
	settings: Pick<AccessSettings, "globalDocumentAccess">,
): string {
	const groups = new Set(access.groups.filter((g) => g.length > 0));
	if (settings.globalDocumentAccess) groups.add(GLOBAL_ACCESS_GROUP);
	const byGroup = groups.size ? ` or ${anyOf("groups", [...groups])}` : "";
	return group(`${hasValue("oids", access.oid)}${byGroup}`);
}

/**
 * The same rule decided for one row in hand rather than sent to the index:
 * whether a document's declared readers admit the caller. For a read by id,
 * which no search filter ever sees.
 */
export function readerAdmits(
	readers: DocumentAccess,
	access: CallerAccess | null | undefined,
	settings: Pick<
		AccessSettings,
		"enforceAccessControl" | "globalDocumentAccess"
	>,
): boolean {
	if (!settings.enforceAccessControl) return true;
	if (!access?.oid) return false;
	if (readers.oids.includes(access.oid)) return true;
	const groups = new Set(access.groups);
	if (settings.globalDocumentAccess) groups.add(GLOBAL_ACCESS_GROUP);
	return readers.groups.some((g) => groups.has(g));
}

/**
 * The chunks Prompt Shields has read and found clean. A chunk it has not
 * read yet has no `injection` at all, and `null` is not `false`, so a chunk
 * the indexer has only just cut is never handed to a model.
 */
export const SHIELDED_CLEAN = `${FIELD.injection} eq false`;

/**
 * The chunks of a file a load described. The indexer reads every blob in
 * the container, and one nobody described — uploaded by hand, or under a
 * prefix no load has run for — is projected with no id, no library and no
 * readers; it belongs to no document, so it is never served.
 */
const DESCRIBED = `${FIELD.documentId} ne null`;

/** What every read of the index for a person or a model starts from. */
const SERVABLE = `${SHIELDED_CLEAN} and ${DESCRIBED}`;

/**
 * What every search carries: clean
 * chunks of described files only, and under enforcement the caller's readers
 * clause beside it.
 */
export function servedFilter(
	clause: Exclude<AccessClause, { kind: "refused" }>,
): string {
	return clause.kind === "open" ? SERVABLE : `${SERVABLE} and ${clause.filter}`;
}

/** The client a read under `clause` goes through, with the person's token on it where Search trims. */
export function readFor(
	clause: Exclude<AccessClause, { kind: "refused" }>,
): SearchRead {
	return clause.kind === "permissions" ? personRead(clause.token) : plainRead();
}

export async function accessClauseFor(
	access: CallerAccess | null | undefined,
): Promise<AccessClause> {
	const settings = await readableSettings();
	if (!settings) return refuseUnreadable();
	if (!settings.enforceAccessControl) return { kind: "open" };
	if (!access?.oid) return refuseUnidentified();
	if (searchTrims(settings)) return permissionsClause(access, settings);
	return { kind: "filter", filter: accessFilter(access, settings) };
}

/**
 * What Search's permissions leave to a filter, so the two enforcers admit
 * the same people. To the service `all` opens a document in either field;
 * to the readers clause it is a group, honoured only while global document
 * access is on, and an object id spelled `all` is nobody's. So `all` among
 * the object ids never opens a document, and with global access off `all`
 * among the groups does not either — which also withholds a document that
 * names `all` beside other readers, where the clause would still admit
 * those readers.
 */
export function permissionResidue(
	settings: Pick<AccessSettings, "globalDocumentAccess">,
): string {
	const sealed = (field: string) =>
		`not ${hasValue(field, GLOBAL_ACCESS_GROUP)}`;
	return settings.globalDocumentAccess
		? sealed(FIELD.oids)
		: `${sealed(FIELD.oids)} and ${sealed(FIELD.groups)}`;
}

/** A token within this of its end is spent: a request sent with it could outlive it. */
const TOKEN_MARGIN_MS = 60_000;

/**
 * What a token says of itself, unverified: Search verifies it, and this
 * reads only whose it claims to be and when it ends, to refuse early and by
 * name what the service would refuse late.
 */
function tokenClaims(token: string): { oid?: unknown; exp?: unknown } | null {
	const parts = token.split(".");
	if (parts.length !== 3) return null;
	try {
		const claims = JSON.parse(
			Buffer.from(parts[1] ?? "", "base64url").toString("utf8"),
		);
		return typeof claims === "object" && claims !== null ? claims : null;
	} catch {
		return null;
	}
}

/** The two refusals that are the person's token itself, which a new sign-in puts right. */
export type CallerTokenRefusal = Extract<
	RetrievalRefusal,
	"caller_token_missing" | "caller_token_expired"
>;

/** Why the caller's Search token cannot go on a query, or null for one that can. */
function tokenRefusal(access: CallerAccess): CallerTokenRefusal | null {
	const token = access.searchToken;
	const claims = token ? tokenClaims(token) : null;
	if (!token || !claims || claims.oid !== access.oid)
		return "caller_token_missing";
	if (
		typeof claims.exp !== "number" ||
		claims.exp * 1000 - TOKEN_MARGIN_MS <= Date.now()
	)
		return "caller_token_expired";
	return null;
}

/**
 * Whether a read as this caller is refused for their Search token alone,
 * and which way: what {@link accessClauseFor} refuses with the same two
 * codes, for a read whose answer does not carry the refusal (a document
 * read by id is null for absent and refused alike). Null wherever no token
 * is asked for (enforcement off, the readers clause enforcing, nobody
 * asking, the settings unread) and for a token that can go on a query.
 * Says nothing on stderr: the read it explains has said it.
 */
export async function callerTokenRefusal(
	access: CallerAccess | null | undefined,
): Promise<CallerTokenRefusal | null> {
	const settings = await readableSettings();
	if (!settings || !searchTrims(settings) || !access?.oid) return null;
	return tokenRefusal(access);
}

/**
 * The clause while Search's permissions enforce: the person's token, or a
 * refusal. A token that is absent, unreadable or somebody else's is no
 * token; one that has run out says so, since a live session outlives its
 * token and the person must be told why the library stopped answering. A
 * query is never sent without one: the service would answer it with the
 * documents open to everyone, as if that were this person's view. And none
 * is sent to an index that does not trim, which would answer with every
 * document.
 */
async function permissionsClause(
	access: CallerAccess,
	settings: AccessSettings,
): Promise<AccessClause> {
	const token = access.searchToken;
	const unusable = tokenRefusal(access);
	if (!token || unusable === "caller_token_missing")
		return refuse(
			"caller_token_missing",
			"Search's permissions enforce access and the request carries no Search token of the caller's (the web app forwards one only with AUTH_SEARCH_PERMISSIONS on and a sign-in made since)",
		);
	if (unusable === "caller_token_expired")
		return refuse(
			"caller_token_expired",
			"Search's permissions enforce access and the caller's Search token has run out",
		);
	if (!(await indexTrims()))
		return refuse(
			"index_untrimmed",
			"Search's permissions enforce access and the index does not trim to them: run the job's index step",
		);
	return { kind: "permissions", token, filter: permissionResidue(settings) };
}

/**
 * Whether Azure AI Search itself holds every query on this index to the
 * person asking: the settings say its permissions enforce, and the index is
 * seen to trim. What a search no filter of the backend's reaches — the
 * Agent Service's own knowledge-base tool — may be offered on, and nothing
 * else: on an index that does not trim it would return every document.
 */
export async function searchHoldsReaders(): Promise<boolean> {
	const settings = await readableSettings();
	return Boolean(settings && searchTrims(settings)) && (await indexTrims());
}

/** A refusal, said once on stderr where it happens; the caller carries the code onward. */
function refuse(
	code: RetrievalRefusal,
	why: string,
): AccessClause & { kind: "refused" } {
	console.error(`[knowledge] search refused: ${why}`);
	return { kind: "refused", code };
}

/** The settings, or null while they have never been read; any other failure is the caller's. */
export async function readableSettings(): Promise<AccessSettings | null> {
	try {
		return await accessSettings();
	} catch (err) {
		if (err instanceof AccessSettingsUnreadError) return null;
		throw err;
	}
}

function refuseUnreadable(): AccessClause & { kind: "refused" } {
	console.error(
		"[knowledge] search refused: the access document has not been read, so whether access control is enforced is not known",
	);
	return { kind: "refused", code: "access_unreadable" };
}

/** The refusal, said once on stderr where it happens; the caller carries the code onward. */
function refuseUnidentified(): AccessClause & { kind: "refused" } {
	console.error(
		"[knowledge] search refused: access control is enforced and the caller is unidentified",
	);
	return { kind: "refused", code: "unidentified_caller" };
}
