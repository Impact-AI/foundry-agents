import { expect, test } from "bun:test";
import {
	LIVE_TOKEN_LIFE_MS,
	personToken,
	TURN_TOKEN_LIFE_MS,
} from "./person-token";

/** A token as the identity provider shapes one, unsigned: only what it says of itself is read here. */
function tokenOf(oid: string, lifeMs: number): string {
	const part = (value: object) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${part({ alg: "none" })}.${part({ oid, exp: Math.floor((Date.now() + lifeMs) / 1000) })}.sig`;
}

const HOUR = 60 * 60_000;

test("the person's token is used only when it names the verified caller and has the life the work needs; anything else is refused by name", () => {
	const caller = (foundryToken?: string | null) => ({
		oid: "oid-1",
		groups: [],
		tier: "base" as const,
		foundryToken,
	});
	const good = tokenOf("oid-1", HOUR);
	expect(personToken(caller(good), TURN_TOKEN_LIFE_MS)).toEqual({
		token: good,
	});
	for (const absent of [
		undefined,
		null,
		"",
		"not-a-token",
		"a.b.c",
		// Somebody else's token, whoever forwarded it.
		tokenOf("oid-2", HOUR),
	])
		expect(personToken(caller(absent), TURN_TOKEN_LIFE_MS)).toEqual({
			refusal: "foundry_token_missing",
		});
	expect(personToken(null, TURN_TOKEN_LIFE_MS)).toEqual({
		refusal: "foundry_token_missing",
	});
	// Enough for a turn is not enough for a live session, which searches on it to its end.
	const short = tokenOf("oid-1", 10 * 60_000);
	expect(personToken(caller(short), TURN_TOKEN_LIFE_MS)).toEqual({
		token: short,
	});
	expect(personToken(caller(short), LIVE_TOKEN_LIFE_MS)).toEqual({
		refusal: "foundry_token_expired",
	});
	expect(
		personToken(caller(tokenOf("oid-1", 30_000)), TURN_TOKEN_LIFE_MS),
	).toEqual({ refusal: "foundry_token_expired" });
	expect(
		personToken(caller(tokenOf("oid-1", -HOUR)), TURN_TOKEN_LIFE_MS),
	).toEqual({ refusal: "foundry_token_expired" });
	expect(LIVE_TOKEN_LIFE_MS).toBe(50 * 60_000);
});
