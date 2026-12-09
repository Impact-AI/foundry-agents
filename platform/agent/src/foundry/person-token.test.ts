import { expect, test } from "bun:test";
import { personSearchToken } from "./person-token";

/** A token as the identity provider shapes one, unsigned: only what it says of itself is read. */
function tokenOf(oid: string, lifeMs: number): string {
	const part = (value: object) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${part({ alg: "none" })}.${part({ oid, exp: Math.floor((Date.now() + lifeMs) / 1000) })}.sig`;
}

const HOUR = 60 * 60_000;

test("a turn's Search token is the verified caller's own with life left, and anything else is no token", () => {
	const caller = (searchToken?: string | null) => ({
		oid: "oid-1",
		groups: [],
		tier: "base" as const,
		searchToken,
	});
	const good = tokenOf("oid-1", HOUR);
	expect(personSearchToken(caller(good))).toBe(good);
	for (const absent of [
		undefined,
		null,
		"",
		"not-a-token",
		"a.b.c",
		// Somebody else's, however it reached this request.
		tokenOf("oid-2", HOUR),
		// It would end under the turn, or has ended.
		tokenOf("oid-1", 30_000),
		tokenOf("oid-1", -HOUR),
	])
		expect(personSearchToken(caller(absent))).toBeNull();
	expect(personSearchToken(null)).toBeNull();
});
