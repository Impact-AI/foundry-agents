import type { CallerIdentity } from "../turn/scope";

/**
 * The person's own bearer for the project, for a turn or a live session
 * whose knowledge search the Agent Service runs: the service searches as
 * whoever called it, so the call has to be the person's. The backend's
 * identity is never used in its place: the service would answer such a
 * call with the documents open to everyone, as if that were this person's
 * view.
 *
 * What the token says of itself is read unverified — the service verifies
 * it — to refuse early and by name: a token that is absent, unreadable or
 * names anybody but the verified caller is no token, and one with too
 * little of its life left would end under the work it is for.
 */

export type PersonTokenRefusal =
	/** The request carries no token of this person's for the project. */
	| "foundry_token_missing"
	/** The token ends before the turn or the session could. */
	| "foundry_token_expired";

/** A typed turn's token has at least this left: a request sent with it could otherwise outlive it. */
export const TURN_TOKEN_LIFE_MS = 60_000;

/**
 * A live session's has this, or the session's own length when that is
 * shorter: the socket is opened once and the service searches on that
 * token for as long as the session lasts. The web app asks the identity
 * provider for one with 55 minutes left, of the hour to hour and a half a
 * token lives; the rest is the way here.
 */
export const LIVE_TOKEN_LIFE_MS = 50 * 60_000;

export function personToken(
	caller: CallerIdentity | null,
	minLifeMs: number,
): { token: string } | { refusal: PersonTokenRefusal } {
	const token = caller?.foundryToken;
	let claims: { oid?: unknown; exp?: unknown } | null = null;
	try {
		claims = JSON.parse(
			Buffer.from(token?.split(".")[1] ?? "", "base64url").toString("utf8"),
		);
	} catch {}
	if (!token || !caller?.oid || claims?.oid !== caller.oid)
		return { refusal: "foundry_token_missing" };
	return typeof claims.exp === "number" &&
		claims.exp * 1000 - Date.now() > minLifeMs
		? { token }
		: { refusal: "foundry_token_expired" };
}
