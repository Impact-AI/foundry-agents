import { envFlag, envString } from "@platform/config/env";
import { authMode } from "@platform/identity/claims";

/**
 * The person's own access token for Azure AI Search, for a deployment whose
 * documents Search itself trims to the person asking
 * (`access.enforcedBy: "searchPermissions"`). Search evaluates a document's
 * permissions against a signed-in person's delegated token and refuses an
 * application's, so the token has to come from the sign-in, and this app's
 * server is the one party that holds the sign-in: with
 * `AUTH_SEARCH_PERMISSIONS` on, the sign-in asks for the delegated
 * permission and a refresh token, the refresh token stays in the encrypted
 * session cookie and never reaches a page or the session a browser can
 * read, and the server redeems it here for a Search token, forwarded to the
 * backend beside the caller assertion (`backend/client.ts`).
 *
 * The person's token for the Foundry project travels the same way, with
 * `AUTH_FOUNDRY_DELEGATION` on: redeemed here from the same refresh token
 * and forwarded beside the Search token, for a deployment whose agents'
 * search the Agent Service runs as the person (`retrieval.tool:
 * "foundry"`). One sign-in request names one resource, so with both
 * switches on the sign-in asks for the Search permission and the Foundry
 * one rests on the consent an administrator gave for the tenant.
 *
 * Edge-safe: `auth.config.ts` reads the switches and the scopes.
 */

/** The delegated permission on Azure AI Search a person's token is issued for. */
export const SEARCH_SCOPE = "https://search.azure.com/user_impersonation";

/** What the sign-in asks for beyond `openid profile email` when the switch is on: the permission, so consent is settled at the door, and a refresh token. */
export const SEARCH_SIGN_IN_SCOPE = `offline_access ${SEARCH_SCOPE}`;

/** Whether this deployment asks a sign-in for a Search token: the switch, under the provider's sign-in only. */
export function searchPermissionsOn(): boolean {
	return envFlag("AUTH_SEARCH_PERMISSIONS") && authMode() === "entra";
}

/** The delegated permission on the Foundry API a person's token for the project is issued for. */
export const FOUNDRY_SCOPE = "https://ai.azure.com/user_impersonation";

/** Whether this deployment redeems a token for the Foundry project for each person: its switch, under the provider's sign-in only. */
export function foundryDelegationOn(): boolean {
	return envFlag("AUTH_FOUNDRY_DELEGATION") && authMode() === "entra";
}

/**
 * What the sign-in asks for beyond `openid profile email`, or nothing: a
 * refresh token and one resource's permission — Search's when its switch
 * is on, the Foundry one when only that is.
 */
export function signInScope(): string {
	if (searchPermissionsOn()) return ` ${SEARCH_SIGN_IN_SCOPE}`;
	return foundryDelegationOn() ? ` offline_access ${FOUNDRY_SCOPE}` : "";
}

/** A resource a person's token is redeemed for: its scope, and how a refusal is said. */
interface Resource {
	scope: string;
	code: "search_token" | "foundry_token";
	name: string;
	/** What the person goes without until a sign-in that carries the permission. */
	without: string;
}

const SEARCH: Resource = {
	scope: SEARCH_SCOPE,
	code: "search_token",
	name: "Azure AI Search",
	without: "the library is not searched for this person",
};

const FOUNDRY: Resource = {
	scope: FOUNDRY_SCOPE,
	code: "foundry_token",
	name: "the Foundry project",
	without: "this person's turns and live sessions are refused",
};

interface Held {
	token: string;
	expiresAt: number;
}

/** The tokens this process holds, by resource and account, most recently redeemed last; and the redemptions in flight. */
const held = new Map<string, Held>();
const redeeming = new Map<string, Promise<string | null>>();

/** People whose token is held at once; past it the oldest is redeemed again when next needed. */
const MAX_HELD = 2_000;

/** A token with less than this left is redeemed again: a turn it is sent with can run for minutes. */
const MIN_LIFE_MS = 5 * 60_000;

/**
 * The life a live voice session's token is asked to have left: more than
 * the longest session the limits allow by default
 * (`realtime.maxSessionSeconds`, an hour on the premium tier), as near as a
 * provider that issues tokens of an hour to an hour and a half can give. So
 * a session is opened on a token just redeemed, never on the tail of one.
 */
export const LIVE_SESSION_TOKEN_LIFE_MS = 55 * 60_000;

function tokenEndpoint(): string | null {
	const issuer = envString("AUTH_MICROSOFT_ENTRA_ID_ISSUER");
	return issuer
		? `${issuer.replace(/\/+$/, "").replace(/\/v2\.0$/, "")}/oauth2/v2.0/token`
		: null;
}

async function redeem(
	resource: Resource,
	refreshToken: string,
): Promise<Held | null> {
	const endpoint = tokenEndpoint();
	const clientId = envString("AUTH_MICROSOFT_ENTRA_ID_ID");
	const clientSecret = envString("AUTH_MICROSOFT_ENTRA_ID_SECRET");
	if (!endpoint || !clientId || !clientSecret) return null;
	const response = await fetch(endpoint, {
		method: "POST",
		body: new URLSearchParams({
			grant_type: "refresh_token",
			client_id: clientId,
			client_secret: clientSecret,
			refresh_token: refreshToken,
			scope: resource.scope,
		}),
		signal: AbortSignal.timeout(5_000),
		cache: "no-store",
	});
	const body = (await response.json().catch(() => null)) as {
		access_token?: unknown;
		expires_in?: unknown;
		error?: unknown;
	} | null;
	if (
		!response.ok ||
		typeof body?.access_token !== "string" ||
		typeof body.expires_in !== "number"
	) {
		// The provider's error code only: its description can name the account.
		console.error(
			`[auth] ${resource.code}.refused: the identity provider issued no token for ${resource.name} (${response.status}${typeof body?.error === "string" ? ` ${body.error}` : ""}); ${resource.without} until a sign-in that carries the permission`,
		);
		return null;
	}
	return {
		token: body.access_token,
		expiresAt: Date.now() + body.expires_in * 1000,
	};
}

/**
 * A Search token for the account, with at least `minLifeMs` left: the held
 * one, or one redeemed with the session's refresh token. Null when the
 * provider issues none — consent withdrawn, the permission never granted,
 * the provider unreachable — which the backend answers by refusing the
 * search by name, never by searching as nobody.
 */
export function searchTokenFor(
	accountId: string,
	refreshToken: string,
	minLifeMs = MIN_LIFE_MS,
): Promise<string | null> {
	return tokenFor(SEARCH, accountId, refreshToken, minLifeMs);
}

/** The same for the Foundry project: null is answered by the backend refusing the turn by name, never by asking as itself. */
export function foundryTokenFor(
	accountId: string,
	refreshToken: string,
	minLifeMs = MIN_LIFE_MS,
): Promise<string | null> {
	return tokenFor(FOUNDRY, accountId, refreshToken, minLifeMs);
}

async function tokenFor(
	resource: Resource,
	account: string,
	refreshToken: string,
	minLifeMs: number,
): Promise<string | null> {
	const accountId = `${resource.code} ${account}`;
	const have = held.get(accountId);
	if (have && have.expiresAt - Date.now() > minLifeMs) return have.token;
	let pending = redeeming.get(accountId);
	if (!pending) {
		pending = redeem(resource, refreshToken)
			.then((got) => {
				held.delete(accountId);
				if (!got) return null;
				held.set(accountId, got);
				for (const oldest of held.keys()) {
					if (held.size <= MAX_HELD) break;
					held.delete(oldest);
				}
				return got.token;
			})
			.catch((err) => {
				console.error(
					`[auth] ${resource.code}.unreachable: ${err instanceof Error ? err.name : "error"} redeeming a token for ${resource.name}`,
				);
				return null;
			})
			.finally(() => redeeming.delete(accountId));
		redeeming.set(accountId, pending);
	}
	return pending;
}

/** Forget every held token. For tests. */
export function resetSearchTokens(): void {
	held.clear();
	redeeming.clear();
}
