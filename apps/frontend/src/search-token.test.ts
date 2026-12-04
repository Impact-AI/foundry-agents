import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { scopedEnv } from "@platform/test-support";
import {
	LIVE_SESSION_TOKEN_LIFE_MS,
	resetSearchTokens,
	SEARCH_SCOPE,
	searchPermissionsOn,
	searchTokenFor,
} from "./search-token";

/**
 * The person's Search token, redeemed against a token endpoint stood in for
 * on this machine: what is asked of the provider, what is held and for how
 * long, and what a refusal comes to.
 */

let server: ReturnType<typeof Bun.serve>;
let asked: URLSearchParams[] = [];
let answer: () => Response = () => new Response(null, { status: 500 });
let restoreEnv = () => {};

const issued = (token: string, expiresIn: number) => () =>
	Response.json({ access_token: token, expires_in: expiresIn });

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req) {
			if (new URL(req.url).pathname !== "/tenant-1/oauth2/v2.0/token")
				return new Response(null, { status: 404 });
			asked.push(new URLSearchParams(await req.text()));
			return answer();
		},
	});
	restoreEnv = scopedEnv({
		AUTH_MODE: "entra",
		AUTH_SEARCH_PERMISSIONS: "1",
		AUTH_MICROSOFT_ENTRA_ID_ID: "client-1",
		AUTH_MICROSOFT_ENTRA_ID_SECRET: "client-secret",
		AUTH_MICROSOFT_ENTRA_ID_ISSUER: `http://127.0.0.1:${server.port}/tenant-1/v2.0`,
	});
});

afterEach(() => {
	asked = [];
	resetSearchTokens();
});

afterAll(() => {
	restoreEnv();
	server.stop(true);
});

test("the switch asks for a token only under the provider's sign-in", () => {
	expect(searchPermissionsOn()).toBe(true);
	const local = scopedEnv({ AUTH_MODE: "local" });
	expect(searchPermissionsOn()).toBe(false);
	local();
	const off = scopedEnv({ AUTH_SEARCH_PERMISSIONS: undefined });
	expect(searchPermissionsOn()).toBe(false);
	off();
});

test("the refresh token is redeemed at the tenant's token endpoint for the Search permission, as this app's registration", async () => {
	answer = issued("search-token-1", 3600);
	expect(await searchTokenFor("oid-1", "refresh-1")).toBe("search-token-1");
	expect(asked).toHaveLength(1);
	expect(Object.fromEntries(asked[0] ?? [])).toEqual({
		grant_type: "refresh_token",
		client_id: "client-1",
		client_secret: "client-secret",
		refresh_token: "refresh-1",
		scope: SEARCH_SCOPE,
	});
	expect(SEARCH_SCOPE).toBe("https://search.azure.com/user_impersonation");
});

test("a held token is handed out until it is too near its end for what it is asked for; one person's is never another's", async () => {
	answer = issued("first", 3600);
	expect(await searchTokenFor("oid-1", "refresh-1")).toBe("first");
	answer = issued("second", 3600);
	// A turn: an hour's token is held.
	expect(await searchTokenFor("oid-1", "refresh-1")).toBe("first");
	expect(asked).toHaveLength(1);
	// A live session wants more left than an hour's token has once anything is taken off it.
	expect(await searchTokenFor("oid-1", "refresh-1", 60 * 60_000)).toBe(
		"second",
	);
	expect(LIVE_SESSION_TOKEN_LIFE_MS).toBeGreaterThan(30 * 60_000);
	answer = issued("theirs", 3600);
	expect(await searchTokenFor("oid-2", "refresh-2")).toBe("theirs");
	expect(await searchTokenFor("oid-1", "refresh-1")).toBe("second");
	// A token with four minutes left is not sent with a turn.
	answer = issued("short", 240);
	expect(await searchTokenFor("oid-3", "refresh-3")).toBe("short");
	answer = issued("renewed", 3600);
	expect(await searchTokenFor("oid-3", "refresh-3")).toBe("renewed");
});

test("requests arriving together redeem once", async () => {
	answer = issued("once", 3600);
	const tokens = await Promise.all([
		searchTokenFor("oid-1", "refresh-1"),
		searchTokenFor("oid-1", "refresh-1"),
		searchTokenFor("oid-1", "refresh-1"),
	]);
	expect(tokens).toEqual(["once", "once", "once"]);
	expect(asked).toHaveLength(1);
});

test("a provider that issues none is no token, said once with its code and nothing of the person's; it is not asked again for that sign-in for a short while, and is asked at once for a sign-in made since", async () => {
	const said = spyOn(console, "error").mockImplementation(() => {});
	const now = spyOn(Date, "now");
	try {
		answer = () =>
			Response.json(
				{
					error: "invalid_grant",
					error_description: "AADSTS65001: ada@example.com has not consented",
				},
				{ status: 400 },
			);
		expect(await searchTokenFor("oid-1", "refresh-1")).toBeNull();
		const line = String(said.mock.calls.at(-1)?.[0]);
		expect(line).toStartWith("[auth] search_token.refused: ");
		expect(line).toContain("400 invalid_grant");
		expect(line).not.toContain("ada@example.com");
		expect(line).not.toContain("refresh-1");
		// The person's next requests: no token, and the provider is not asked.
		answer = issued("after-consent", 3600);
		expect(await searchTokenFor("oid-1", "refresh-1")).toBeNull();
		expect(await searchTokenFor("oid-1", "refresh-1", 60 * 60_000)).toBeNull();
		expect(asked).toHaveLength(1);
		// Another person's is asked for all the same, and is theirs alone.
		expect(await searchTokenFor("oid-2", "refresh-2")).toBe("after-consent");
		expect(await searchTokenFor("oid-1", "refresh-1")).toBeNull();
		expect(asked).toHaveLength(2);
		// A sign-in made since carries another refresh token.
		answer = issued("signed-in-again", 3600);
		expect(await searchTokenFor("oid-1", "refresh-1b")).toBe("signed-in-again");
		expect(asked).toHaveLength(3);
		// Once the while has passed the same sign-in is asked again.
		answer = () => new Response(null, { status: 503 });
		expect(await searchTokenFor("oid-3", "refresh-3")).toBeNull();
		expect(await searchTokenFor("oid-3", "refresh-3")).toBeNull();
		expect(asked).toHaveLength(4);
		const later = Date.now() + 31_000;
		now.mockImplementation(() => later);
		answer = issued("later", 3600);
		expect(await searchTokenFor("oid-3", "refresh-3")).toBe("later");
		expect(asked).toHaveLength(5);
	} finally {
		now.mockRestore();
		said.mockRestore();
	}
});

test("an endpoint that cannot be reached is no token, never a throw into the page", async () => {
	const said = spyOn(console, "error").mockImplementation(() => {});
	const elsewhere = scopedEnv({
		AUTH_MICROSOFT_ENTRA_ID_ISSUER: "http://127.0.0.1:9/tenant-1/v2.0",
	});
	try {
		expect(await searchTokenFor("oid-1", "refresh-1")).toBeNull();
		expect(String(said.mock.calls.at(-1)?.[0])).toStartWith(
			"[auth] search_token.unreachable: ",
		);
		// Nor is it tried again by the requests that follow at once.
		expect(await searchTokenFor("oid-1", "refresh-1")).toBeNull();
		expect(said).toHaveBeenCalledTimes(1);
	} finally {
		elsewhere();
		said.mockRestore();
	}
});
