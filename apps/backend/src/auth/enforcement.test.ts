import { afterEach, expect, test } from "bun:test";
import { stagedAccessSettings } from "@platform/knowledge/testing";
import { scopedEnv } from "@platform/test-support";
import { searchTokenOf } from "./caller";
import {
	assertEnforceable,
	assertEnforceableSettled,
	enforcementRefusal,
} from "./enforcement";

let restoreEnv = () => {};
let restoreSettings = () => {};
afterEach(() => {
	restoreSettings();
	restoreEnv();
	restoreSettings = () => {};
	restoreEnv = () => {};
});

const SEARCH = {
	enforceAccessControl: true,
	enforcedBy: "searchPermissions",
} as const;

test("Search's permissions under the local sign-in are refused by name: nobody there has a token for Search to evaluate", () => {
	expect(enforcementRefusal(SEARCH, "local")).toContain(
		"access.enforcedBy is searchPermissions and AUTH_MODE is local",
	);
	expect(enforcementRefusal(SEARCH, "entra")).toBeNull();
	// Not enforced, or enforced by the readers clause: either sign-in runs.
	expect(
		enforcementRefusal({ ...SEARCH, enforceAccessControl: false }, "local"),
	).toBeNull();
	expect(
		enforcementRefusal(
			{ enforceAccessControl: true, enforcedBy: "readersClause" },
			"local",
		),
	).toBeNull();
});

test("the backend's start and the job's steps fail on the stored combination, and pass on any other", async () => {
	restoreEnv = scopedEnv({
		APP_CONFIG_ENDPOINT: undefined,
		AUTH_MODE: "local",
	});
	restoreSettings = stagedAccessSettings(SEARCH);
	await expect(assertEnforceable()).rejects.toThrow("AUTH_MODE is local");
	await expect(assertEnforceableSettled()).rejects.toThrow(
		"AUTH_MODE is local",
	);
	restoreEnv();
	restoreEnv = scopedEnv({
		APP_CONFIG_ENDPOINT: undefined,
		AUTH_MODE: "entra",
	});
	await assertEnforceable();
	await assertEnforceableSettled();
	restoreSettings();
	restoreEnv();
	restoreEnv = scopedEnv({
		APP_CONFIG_ENDPOINT: undefined,
		AUTH_MODE: "local",
	});
	restoreSettings = stagedAccessSettings({ enforceAccessControl: true });
	await assertEnforceable();
});

test("the person's Search token is the forwarded header, as it came; absent or blank is none", () => {
	const request = (headers: Record<string, string>) =>
		new Request("http://backend.test/agent/run", { headers });
	expect(searchTokenOf(request({ "x-search-authorization": "a.b.c" }))).toBe(
		"a.b.c",
	);
	expect(searchTokenOf(request({ "x-search-authorization": "  " }))).toBeNull();
	expect(searchTokenOf(request({}))).toBeNull();
});
