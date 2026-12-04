import { afterEach, expect, test } from "bun:test";
import {
	stagedAccessSettings,
	stagedSettings,
} from "@platform/knowledge/testing";
import { scopedEnv } from "@platform/test-support";
import { searchTokenOf } from "./caller";
import {
	assertEnforceable,
	assertEnforceableSettled,
	enforcementRefusal,
	serviceToolRefusal,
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

const READERS = {
	enforceAccessControl: true,
	enforcedBy: "readersClause",
} as const;

test("the Agent Service's own search is refused by name unless people sign in with Entra, Search enforces the readers and the project has the tool's connection", () => {
	expect(serviceToolRefusal("own", READERS, "local", undefined)).toBeNull();
	expect(serviceToolRefusal("foundry", SEARCH, "entra", "kb")).toBeNull();
	expect(serviceToolRefusal("foundry", SEARCH, "local", "kb")).toContain(
		"retrieval.tool is foundry and AUTH_MODE is local",
	);
	// Under the readers clause, or with enforcement off, the service's tool would return every document.
	for (const access of [READERS, { ...SEARCH, enforceAccessControl: false }])
		expect(serviceToolRefusal("foundry", access, "entra", "kb")).toContain(
			"retrieval.tool is foundry and Azure AI Search does not enforce the readers",
		);
	expect(serviceToolRefusal("foundry", SEARCH, "entra", undefined)).toContain(
		"FOUNDRY_KNOWLEDGE_CONNECTION is empty",
	);
});

test("the Agent Service's own search is refused beside its own tracing, naming both settings: the traces may hold the person's Search token", () => {
	const refusal = serviceToolRefusal("foundry", SEARCH, "entra", "kb", true);
	expect(refusal).toContain(
		"retrieval.tool is foundry and AGENT_TRACING is on",
	);
	expect(refusal).toContain("traces of the response may hold it");
	expect(
		serviceToolRefusal("foundry", SEARCH, "entra", "kb", false),
	).toBeNull();
	// The backend's own search sends the token to Azure AI Search alone.
	expect(serviceToolRefusal("own", SEARCH, "entra", "kb", true)).toBeNull();
});

test("the backend's start and the job's steps fail on a stored retrieval.tool the deployment cannot serve, and pass once it can", async () => {
	const staged = (access: object, connection?: string, tracing?: string) => {
		restoreEnv();
		restoreSettings();
		restoreEnv = scopedEnv({
			APP_CONFIG_ENDPOINT: undefined,
			AUTH_MODE: "entra",
			FOUNDRY_KNOWLEDGE_CONNECTION: connection,
			AGENT_TRACING: tracing,
		});
		restoreSettings = stagedSettings({
			access,
			knowledge: { retrieval: { tool: "foundry" } },
		});
	};
	staged(READERS, "knowledge-base");
	await expect(assertEnforceable()).rejects.toThrow(
		"Azure AI Search does not enforce the readers",
	);
	await expect(assertEnforceableSettled()).rejects.toThrow(
		"Azure AI Search does not enforce the readers",
	);
	staged(SEARCH);
	await expect(assertEnforceable()).rejects.toThrow(
		"FOUNDRY_KNOWLEDGE_CONNECTION is empty",
	);
	staged(SEARCH, "knowledge-base");
	await assertEnforceable();
	await assertEnforceableSettled();
	// The template's `string(bool)` and a person's `true` both read as on.
	for (const tracing of ["True", "true"]) {
		staged(SEARCH, "knowledge-base", tracing);
		await expect(assertEnforceable()).rejects.toThrow("AGENT_TRACING is on");
		await expect(assertEnforceableSettled()).rejects.toThrow(
			"AGENT_TRACING is on",
		);
	}
	staged(SEARCH, "knowledge-base", "False");
	await assertEnforceable();
	await assertEnforceableSettled();
});
