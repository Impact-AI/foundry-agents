import type { CallerIdentity } from "../turn/scope";

/**
 * The person's own Search token for a turn whose knowledge search the Agent
 * Service runs: the service puts it on the tool's calls, and Azure AI
 * Search trims what comes back to that person. Null when the turn has none
 * to give, and the search is then not handed over: the service, given an
 * empty token, would answer with the documents open to everyone, as if
 * that were this person's view.
 *
 * What the token says of itself is read unverified — Search verifies it —
 * to decide early: a token that is absent, unreadable or names anybody but
 * the verified caller is no token, and one with too little of its life
 * left would end under the turn, which the service answers by failing the
 * whole response.
 */

/** A typed turn's token has at least this left: a response sent with it could otherwise outlive it. */
const TURN_TOKEN_LIFE_MS = 60_000;

export function personSearchToken(
	caller: CallerIdentity | null,
): string | null {
	const token = caller?.searchToken;
	let claims: { oid?: unknown; exp?: unknown } | null = null;
	try {
		claims = JSON.parse(
			Buffer.from(token?.split(".")[1] ?? "", "base64url").toString("utf8"),
		);
	} catch {}
	return token &&
		caller?.oid &&
		claims?.oid === caller.oid &&
		typeof claims.exp === "number" &&
		claims.exp * 1000 - Date.now() > TURN_TOKEN_LIFE_MS
		? token
		: null;
}
