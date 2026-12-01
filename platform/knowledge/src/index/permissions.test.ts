import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { stagedAccessSettings, stagedSettings } from "../testing/fake-config";
import {
	chunk,
	fakePersonToken,
	fakeSearchClient,
	trimmed,
} from "../testing/fake-search";
import {
	ELEVATED_READ_HEADER,
	elevatedRead,
	PERSON_TOKEN_HEADER,
	personRead,
	plainRead,
	resetSearchClients,
	withPermissionFilters,
} from "./client";
import {
	indexTrims,
	jobRead,
	PERMISSION_CANARIES,
	PersonTokenRefusedError,
	probeTrimming,
	throwExplained,
} from "./permissions";
import { walkChunks } from "./reads";

let restoreSettings = () => {};
beforeEach(() => {
	restoreSettings = stagedSettings({});
});
afterEach(() => {
	restoreSettings();
	resetSearchClients();
});

const SEARCH_PERMISSIONS = {
	enforceAccessControl: true,
	enforcedBy: "searchPermissions",
} as const;

test("the readers fields are marked as Search's user and group filters while the option is enabled, and unmarked with it disabled; nothing else of the definition moves", () => {
	const body = {
		name: "chunks",
		fields: [
			{ name: "chunkId", type: "Edm.String", key: true },
			{ name: "oids", type: "Collection(Edm.String)", filterable: true },
			{ name: "groups", type: "Collection(Edm.String)", filterable: true },
			{ name: "tags", type: "Collection(Edm.String)", filterable: true },
		],
		semantic: { configurations: [] },
	};
	expect<unknown>(withPermissionFilters(body, "enabled")).toEqual({
		name: "chunks",
		fields: [
			{ name: "chunkId", type: "Edm.String", key: true },
			{
				name: "oids",
				type: "Collection(Edm.String)",
				filterable: true,
				permissionFilter: "userIds",
			},
			{
				name: "groups",
				type: "Collection(Edm.String)",
				filterable: true,
				permissionFilter: "groupIds",
			},
			{ name: "tags", type: "Collection(Edm.String)", filterable: true },
		],
		semantic: { configurations: [] },
		permissionFilterOption: "enabled",
	});
	// Switching back takes the marks off with the option: an indexer cannot write a marked field.
	const off = withPermissionFilters(body, "disabled");
	expect(off.permissionFilterOption).toBe("disabled");
	expect<unknown>(off.fields[1]).toMatchObject({ permissionFilter: null });
	expect<unknown>(off.fields[2]).toMatchObject({ permissionFilter: null });
	expect(off.fields[3]).not.toHaveProperty("permissionFilter");
});

test("a person's read carries their token raw, with no Bearer before it and no elevation; a plain read carries nothing", () => {
	const fake = fakeSearchClient();
	const token = fakePersonToken("p-1");
	expect(personRead(token)).toEqual({
		client: fake.client,
		options: { requestOptions: { headers: { [PERSON_TOKEN_HEADER]: token } } },
	});
	expect(PERSON_TOKEN_HEADER).toBe("x-ms-query-source-authorization");
	expect(plainRead().options).toEqual({});
	expect(elevatedRead().options).toEqual({
		requestOptions: { headers: { [ELEVATED_READ_HEADER]: "true" } },
	});
});

test("the probe reads what the index answers nobody's token: trimmed, untrimmed, or never marked", async () => {
	const index = fakeSearchClient();
	expect(await probeTrimming()).toBe("unmarked");
	trimmed(index);
	expect(await probeTrimming()).toBe("trimmed");
	// The request carries no token and no elevation: it asks as nobody.
	expect(index.searches.at(-1)?.options).not.toHaveProperty("requestOptions");
	index.trimming = false;
	expect(await probeTrimming()).toBe("untrimmed");
	index.documents.delete(PERMISSION_CANARIES.open);
	index.documents.delete(PERMISSION_CANARIES.sealed);
	expect(await probeTrimming()).toBe("unmarked");
});

test("whether the index trims is asked once per window, and a failed probe is asked again", async () => {
	const index = trimmed(fakeSearchClient());
	expect(await indexTrims()).toBe(true);
	expect(await indexTrims()).toBe(true);
	expect(index.searches).toHaveLength(1);

	resetSearchClients();
	const failing = fakeSearchClient(() => {
		throw new Error("unreachable");
	});
	await expect(indexTrims()).rejects.toThrow("unreachable");
	await expect(indexTrims()).rejects.toThrow("unreachable");
	expect(failing.searches).toHaveLength(2);
});

test("the job reads every chunk: an elevated read where Search trims, the plain one where it does not", async () => {
	const index = trimmed(fakeSearchClient());
	index.documents.set(
		"c_board",
		chunk({ chunkId: "c_board", oids: [], groups: ["board"] }),
	);
	const keys = async () => {
		const seen: string[] = [];
		for await (const doc of walkChunks(
			"documentId ne null",
			[],
			await jobRead(),
		))
			seen.push(doc.chunkId);
		return seen;
	};
	// The setting still names the readers clause: a plain read, which a trimming index answers with nothing restricted.
	expect(await keys()).toEqual([]);
	restoreSettings();
	restoreSettings = stagedAccessSettings(SEARCH_PERMISSIONS);
	expect(await keys()).toEqual(["c_board"]);
	expect(index.searches.at(-1)?.options.requestOptions).toEqual({
		headers: { [ELEVATED_READ_HEADER]: "true" },
	});
});

test("Search's refusals of a token are told apart from one another and from any other failure, and said once without the token", () => {
	const said = spyOn(console, "error").mockImplementation(() => {});
	try {
		const cases: [string, string][] = [
			[
				"Invalid header: 'x-ms-query-source-authorization'. JWT token is invalid, please confirm that you are not using a service principal token.",
				"not_a_person",
			],
			["BearerReadAccessTokenFailed", "unreadable"],
			["InvalidAudience: the audience is invalid", "wrong_audience"],
			["PermissionFilterNotSupportedInApiVersion", "unsupported_api_version"],
			// A knowledge base's `retrieve` wraps the index's refusal in a 502.
			[
				"knowledge base retrieve answered 502: All retrieval tasks failed. Invalid header: 'x-ms-query-source-authorization'.",
				"refused",
			],
		];
		for (const [message, reason] of cases) {
			let thrown: unknown;
			try {
				throwExplained(new Error(message));
			} catch (err) {
				thrown = err;
			}
			expect(thrown).toBeInstanceOf(PersonTokenRefusedError);
			expect((thrown as PersonTokenRefusedError).reason).toBe(reason as never);
			expect((thrown as PersonTokenRefusedError).code).toBe(
				"knowledge.person_token_refused",
			);
		}
		expect(said).toHaveBeenCalledTimes(cases.length);
		expect(String(said.mock.calls[0]?.[0])).toStartWith(
			"[knowledge] knowledge.person_token_refused: ",
		);
		// The service's code, where the SDK carries it apart from the message.
		expect(() =>
			throwExplained(
				Object.assign(new Error("Unauthorized"), { code: "InvalidAudience" }),
			),
		).toThrow(PersonTokenRefusedError);
		const other = new Error("the index did not answer");
		expect(() => throwExplained(other)).toThrow(other);
		// What a knowledge base answers for a token the index refuses for its
		// signature, audience or age: its own words only, so it is the token's
		// refusal only for a request that carried one.
		const hidden = new Error(
			'knowledge base retrieve answered 502: {"error":{"code":"","message":"All retrieval tasks failed. Failures:\\r\\n Knowledge source \'chunks-source\': Failed to query search index \'chunks\'"}}',
		);
		expect(() => throwExplained(hidden)).toThrow(hidden);
		let thrown: unknown;
		try {
			throwExplained(hidden, { carriedToken: true });
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toBeInstanceOf(PersonTokenRefusedError);
		expect((thrown as PersonTokenRefusedError).reason).toBe(
			"unexplained_by_base",
		);
	} finally {
		said.mockRestore();
	}
});

/** Every source file under `dir` that is not a test or a stand-in. */
function sources(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) {
			if (name !== "testing") sources(path, out);
		} else if (name.endsWith(".ts") && !name.endsWith(".test.ts"))
			out.push(path);
	}
	return out;
}

test("the read that lifts Search's trimming is the migrate job's alone: nothing that answers a person names it", () => {
	const root = join(import.meta.dir, "..");
	const naming = sources(root)
		.filter((path) =>
			/\b(?:elevatedRead|jobRead|ELEVATED_READ_HEADER)\b/.test(
				readFileSync(path, "utf8"),
			),
		)
		.map((path) => path.slice(root.length + 1))
		.sort();
	// The two that define it, and the job's own reads and writes: the shield's scan, a library's prune and removal, the copy of the staging index, and the merges and deletes they end in.
	expect(naming).toEqual([
		"index/client.ts",
		"index/permissions.ts",
		"index/staging.ts",
		"index/writes.ts",
		"library/load.ts",
		"shield/scan.ts",
	]);
});
