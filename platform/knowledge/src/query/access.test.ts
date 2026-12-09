import { afterEach, expect, spyOn, test } from "bun:test";
import { resetAppConfigClient, setAppConfigClient } from "@platform/config";
import { resetAccessSettings } from "../config/access";
import { resetSearchClients } from "../index/client";
import { stagedAccessSettings } from "../testing/fake-config";
import {
	fakePersonToken,
	fakeSearchClient,
	trimmed,
} from "../testing/fake-search";
import {
	accessClauseFor,
	accessFilter,
	callerTokenRefusal,
	permissionResidue,
	readableSettings,
	readerAdmits,
	readFor,
	servedFilter,
} from "./access";

let restore = () => {};

afterEach(() => {
	restore();
	restore = () => {};
	resetAccessSettings();
	resetSearchClients();
});

const GLOBAL = { globalDocumentAccess: true };

test("the clause admits the caller by oid or by any of their groups, `all` included", () => {
	expect(accessFilter({ oid: "p-1", groups: ["g-1", "g-2"] }, GLOBAL)).toBe(
		"(oids/any(t: t eq 'p-1') or groups/any(t: search.in(t, 'g-1|g-2|all', '|')))",
	);
});

test("every literal is quoted by the one OData helper: a quote in a group id is doubled, never a boundary", () => {
	expect(accessFilter({ oid: "o'brien", groups: ["g'1"] }, GLOBAL)).toBe(
		"(oids/any(t: t eq 'o''brien') or groups/any(t: search.in(t, 'g''1|all', '|')))",
	);
});

test("`all` is in the list only while global access is on; an empty id and a repeat are dropped; no groups is the oid alone", () => {
	expect(
		accessFilter(
			{ oid: "p-1", groups: ["g-1", "", "g-1"] },
			{ globalDocumentAccess: false },
		),
	).toBe(
		"(oids/any(t: t eq 'p-1') or groups/any(t: search.in(t, 'g-1', '|')))",
	);
	expect(
		accessFilter({ oid: "p-1", groups: [] }, { globalDocumentAccess: false }),
	).toBe("(oids/any(t: t eq 'p-1'))");
});

test("with enforcement off there is no clause, whoever is asking", async () => {
	expect(await accessClauseFor({ oid: "p-1", groups: ["g-1"] })).toEqual({
		kind: "open",
	});
	expect(await accessClauseFor(null)).toEqual({ kind: "open" });
});

test("with enforcement on the clause is the caller's, and nobody is refused rather than widened", async () => {
	restore = stagedAccessSettings({ enforceAccessControl: true });
	expect(await accessClauseFor({ oid: "p-1", groups: ["g-1"] })).toEqual({
		kind: "filter",
		filter:
			"(oids/any(t: t eq 'p-1') or groups/any(t: search.in(t, 'g-1|all', '|')))",
	});
	const error = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(await accessClauseFor(null)).toEqual({
			kind: "refused",
			code: "unidentified_caller",
		});
		expect(await accessClauseFor({ oid: "", groups: ["g-1"] })).toEqual({
			kind: "refused",
			code: "unidentified_caller",
		});
		expect(error).toHaveBeenCalledTimes(2);
	} finally {
		error.mockRestore();
	}
});

test("a row in hand is admitted by the same rule as the clause: off, everybody; on, the oid, a group, or `all` while global access is on", () => {
	const on = { enforceAccessControl: true, globalDocumentAccess: true };
	const strict = { enforceAccessControl: true, globalDocumentAccess: false };
	const off = { enforceAccessControl: false, globalDocumentAccess: false };
	const staff = { oids: [], groups: ["g-1"] };
	const everyone = { oids: [], groups: ["all"] };
	const mine = { oids: ["p-1"], groups: [] };
	expect(readerAdmits(staff, null, off)).toBe(true);
	expect(readerAdmits(staff, null, on)).toBe(false);
	expect(readerAdmits(staff, { oid: "p-1", groups: ["g-1"] }, on)).toBe(true);
	expect(readerAdmits(staff, { oid: "p-1", groups: ["g-9"] }, on)).toBe(false);
	expect(readerAdmits(mine, { oid: "p-1", groups: [] }, strict)).toBe(true);
	expect(readerAdmits(everyone, { oid: "p-2", groups: [] }, on)).toBe(true);
	expect(readerAdmits(everyone, { oid: "p-2", groups: [] }, strict)).toBe(
		false,
	);
});

test("a model is handed only what Prompt Shields read and found clean, whoever asks and whatever enforcement says", () => {
	expect(servedFilter({ kind: "open" })).toBe(
		"injection eq false and documentId ne null",
	);
	expect(
		servedFilter({ kind: "filter", filter: "(oids/any(t: t eq 'p-1'))" }),
	).toBe(
		"injection eq false and documentId ne null and (oids/any(t: t eq 'p-1'))",
	);
});

test("a store that has never answered refuses every caller, since whether enforcement is on is not known", async () => {
	setAppConfigClient({
		getConfigurationSetting: async () => {
			throw new Error("the store is unreachable");
		},
	} as unknown as Parameters<typeof setAppConfigClient>[0]);
	restore = resetAppConfigClient;
	resetAccessSettings();
	const said = spyOn(console, "error").mockImplementation(() => {});
	const warned = spyOn(console, "warn").mockImplementation(() => {});
	try {
		expect(await accessClauseFor({ oid: "p-1", groups: ["g-1"] })).toEqual({
			kind: "refused",
			code: "access_unreadable",
		});
		expect(await accessClauseFor(null)).toEqual({
			kind: "refused",
			code: "access_unreadable",
		});
		expect(await readableSettings()).toBeNull();
	} finally {
		said.mockRestore();
		warned.mockRestore();
	}
});

const SEARCH_PERMISSIONS = {
	enforceAccessControl: true,
	enforcedBy: "searchPermissions",
} as const;

test("while Search's permissions enforce, the clause is the person's token and no readers clause: only what a token cannot say rides as a filter", async () => {
	restore = stagedAccessSettings(SEARCH_PERMISSIONS);
	trimmed(fakeSearchClient());
	const token = fakePersonToken("p-1");
	const clause = await accessClauseFor({
		oid: "p-1",
		groups: ["g-1"],
		searchToken: token,
	});
	expect(clause).toEqual({
		kind: "permissions",
		token,
		filter: "not oids/any(t: t eq 'all')",
	});
	if (clause.kind !== "permissions") throw new Error("unreachable");
	// Search trims; the served filter still ANDs with it, and names nobody.
	expect(servedFilter(clause)).toBe(
		"injection eq false and documentId ne null and not oids/any(t: t eq 'all')",
	);
	expect(readFor(clause).options).toEqual({
		requestOptions: {
			headers: { "x-ms-query-source-authorization": token },
		},
	});
});

test("`all` opens a document to Search in either field; the filter keeps it to what the readers clause honours", () => {
	// An object id spelled `all` is nobody's under the clause, so it never opens a document.
	expect(permissionResidue({ globalDocumentAccess: true })).toBe(
		"not oids/any(t: t eq 'all')",
	);
	// With global access off the group `all` is not honoured either.
	expect(permissionResidue({ globalDocumentAccess: false })).toBe(
		"not oids/any(t: t eq 'all') and not groups/any(t: t eq 'all')",
	);
});

test("no token, an unreadable one, somebody else's, or one that has run out is refused by name before any query: never searched as nobody", async () => {
	restore = stagedAccessSettings(SEARCH_PERMISSIONS);
	const index = trimmed(fakeSearchClient());
	const said = spyOn(console, "error").mockImplementation(() => {});
	try {
		const ask = (searchToken?: string | null) =>
			accessClauseFor({ oid: "p-1", groups: [], searchToken });
		for (const none of [undefined, null, "", "not-a-token", "a.b.c"])
			expect(await ask(none)).toEqual({
				kind: "refused",
				code: "caller_token_missing",
			});
		expect(await ask(fakePersonToken("p-2"))).toEqual({
			kind: "refused",
			code: "caller_token_missing",
		});
		const now = Math.floor(Date.now() / 1000);
		for (const exp of [now - 10, now + 30, "soon"])
			expect(await ask(fakePersonToken("p-1", { exp }))).toEqual({
				kind: "refused",
				code: "caller_token_expired",
			});
		// Nobody verified is refused as under the readers clause, whatever token rides along.
		expect(await accessClauseFor(null)).toEqual({
			kind: "refused",
			code: "unidentified_caller",
		});
		expect(index.searches).toEqual([]);
		// The refusals name the reason and never the token.
		const lines = said.mock.calls.map((call) => String(call[0])).join("\n");
		expect(lines).toContain("carries no Search token");
		expect(lines).toContain("has run out");
		expect(lines).not.toContain(fakePersonToken("p-2").split(".")[1] ?? "x");
	} finally {
		said.mockRestore();
	}
});

test("a read refused for the token alone is told from any other, only where Search's permissions ask for one, without a query or a line on stderr", async () => {
	const said = spyOn(console, "error").mockImplementation(() => {});
	const spent = fakePersonToken("p-1", {
		exp: Math.floor(Date.now() / 1000) - 10,
	});
	const of = (searchToken?: string | null) =>
		callerTokenRefusal({ oid: "p-1", groups: [], searchToken });
	try {
		restore = stagedAccessSettings(SEARCH_PERMISSIONS);
		// An index that does not trim: the token is still not what refuses.
		const index = fakeSearchClient();
		expect(await of()).toBe("caller_token_missing");
		expect(await of(fakePersonToken("p-2"))).toBe("caller_token_missing");
		expect(await of(spent)).toBe("caller_token_expired");
		expect(await of(fakePersonToken("p-1"))).toBeNull();
		expect(await callerTokenRefusal(null)).toBeNull();
		// Enforcement off, or the readers clause enforcing: no token is asked for, so none is missed.
		for (const settings of [
			{ ...SEARCH_PERMISSIONS, enforceAccessControl: false },
			{ enforceAccessControl: true, enforcedBy: "readersClause" },
		] as const) {
			restore();
			restore = stagedAccessSettings(settings);
			expect(await of()).toBeNull();
			expect(await of(spent)).toBeNull();
		}
		expect(index.searches).toEqual([]);
		expect(said).not.toHaveBeenCalled();
	} finally {
		said.mockRestore();
	}
});

test("an index that does not trim, or that the job never marked, refuses every search: the token alone would return every document", async () => {
	restore = stagedAccessSettings(SEARCH_PERMISSIONS);
	const said = spyOn(console, "error").mockImplementation(() => {});
	try {
		const ask = () =>
			accessClauseFor({
				oid: "p-1",
				groups: [],
				searchToken: fakePersonToken("p-1"),
			});
		// Never marked: the setting changed and the job's index step has not run.
		fakeSearchClient();
		expect(await ask()).toEqual({ kind: "refused", code: "index_untrimmed" });
		// Marked, and the option not enforcing.
		resetSearchClients();
		trimmed(fakeSearchClient()).trimming = false;
		expect(await ask()).toEqual({ kind: "refused", code: "index_untrimmed" });
		expect(String(said.mock.calls.at(-1)?.[0])).toContain(
			"run the job's index step",
		);
	} finally {
		said.mockRestore();
	}
});

test("an enforcer the document does not name, or enforcement off, is not Search's: the readers clause and the open read stand", async () => {
	restore = stagedAccessSettings({
		enforceAccessControl: false,
		enforcedBy: "searchPermissions",
	});
	expect(await accessClauseFor({ oid: "p-1", groups: [] })).toEqual({
		kind: "open",
	});
	restore();
	restore = stagedAccessSettings({
		enforceAccessControl: true,
		enforcedBy: "search" as never,
	});
	expect(await accessClauseFor({ oid: "p-1", groups: [] })).toMatchObject({
		kind: "filter",
	});
});
