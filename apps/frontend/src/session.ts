import { envString } from "@platform/config/env";
import { parseTier } from "@platform/identity/claims";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { Session } from "next-auth";
import { getToken } from "next-auth/jwt";
import { auth } from "@/auth";
import { holdsSession } from "@/auth.config";
import type { Caller } from "./backend/client";
import { getUserLocale } from "./i18n/locale";
import type { Locale } from "./i18n/locales";
import {
	foundryDelegationOn,
	foundryTokenFor,
	searchPermissionsOn,
	searchTokenFor,
} from "./search-token";

/**
 * The session draws the interface; it never authorizes. The claims it carries
 * are the snapshot baked at sign-in, and everything that costs something is
 * re-resolved by the backend against the database on every call.
 */
export function callerFromSession(
	session: Session | null | undefined,
	locale: Locale,
): Caller | null {
	if (!session || !holdsSession(session)) return null;
	const { user } = session;
	return {
		claims: {
			sub: user.id,
			email: user.email ?? null,
			roles: user.roles ?? [],
			groups: user.groups ?? [],
			tier: parseTier(user.tier),
			...(typeof user.signedInAt === "number"
				? { signedInAt: user.signedInAt }
				: {}),
		},
		locale,
	};
}

/**
 * The refresh token the sign-in left on the session's encrypted token, read
 * from this request's cookie: the session object never carries it, since
 * that is what `/api/auth/session` answers a browser with. The cookie's
 * name depends on whether the page is served over TLS, so both are tried.
 */
async function sessionRefreshToken(accountId: string): Promise<string | null> {
	const req = { headers: await headers() };
	const secret = envString("AUTH_SECRET");
	for (const secureCookie of [true, false]) {
		const token = await getToken({ req, secret, secureCookie });
		if (token)
			return token.sub === accountId &&
				typeof token.searchRefreshToken === "string"
				? token.searchRefreshToken
				: null;
	}
	return null;
}

/**
 * The verified caller behind this request, in this request's language, or
 * null when nobody is signed in on a session that holds. Where the
 * deployment asks a sign-in for them, the caller carries the person's
 * Search token and their token for the Foundry project, each with at least
 * `searchTokenLifeMs` left (absent: a turn's worth); a session signed in
 * before a switch has neither, and neither does one the provider will not
 * issue a token for.
 */
export async function readCaller(
	options: { searchTokenLifeMs?: number } = {},
): Promise<Caller | null> {
	const [session, locale] = await Promise.all([auth(), getUserLocale()]);
	const caller = callerFromSession(session, locale);
	const [search, foundry] = [searchPermissionsOn(), foundryDelegationOn()];
	if (!caller || !(search || foundry)) return caller;
	const { sub } = caller.claims;
	const refreshToken = await sessionRefreshToken(sub);
	if (!refreshToken) return caller;
	const life = options.searchTokenLifeMs;
	const [searchToken, foundryToken] = await Promise.all([
		search ? searchTokenFor(sub, refreshToken, life) : null,
		foundry ? foundryTokenFor(sub, refreshToken, life) : null,
	]);
	return {
		...caller,
		...(searchToken ? { searchToken } : {}),
		...(foundryToken ? { foundryToken } : {}),
	};
}

/** For pages: the caller, or the door. */
export async function requireCaller(): Promise<Caller> {
	const caller = await readCaller();
	if (!caller) redirect("/login");
	return caller;
}

/** What a page may show about the account; drawn from the session, never authorized from it. */
export async function readAccountView(): Promise<{
	name: string | null;
	email: string | null;
	tier: "base" | "premium";
} | null> {
	const session = await auth();
	if (!session || !holdsSession(session)) return null;
	const { user } = session;
	return {
		name: user.name ?? null,
		email: user.email ?? null,
		tier: parseTier(user.tier),
	};
}
