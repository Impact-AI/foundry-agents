import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { scopedEnv } from "@platform/test-support";
import { resetSearchClients } from "../index/client";
import { stagedAccessSettings } from "../testing/fake-config";
import {
	chunk,
	type FakeIndex,
	fakePersonToken,
	fakeSearchClient,
	trimmed,
} from "../testing/fake-search";
import { compileFilter } from "../testing/odata";
import { knowledgeBaseRetrieveUrl } from "./definition";
import {
	knowledgeBaseSearch,
	referencedChunks,
	resetKnowledgeBaseRetriever,
	retrieveHeaders,
	retrieveRequest,
	setKnowledgeBaseRetriever,
	toolResultDocuments,
} from "./search";

let restoreEnv = () => {};
let restoreSettings = () => {};
beforeEach(() => {
	restoreEnv = scopedEnv({
		AZURE_SEARCH_ENDPOINT: "https://svc.search.windows.net",
		AZURE_SEARCH_INDEX: undefined,
		APP_CONFIG_ENDPOINT: undefined,
	});
});
afterEach(() => {
	restoreSettings();
	resetSearchClients();
	resetKnowledgeBaseRetriever();
	restoreEnv();
});

test("the base's retrieve route is on the version the base is written on", () => {
	expect(knowledgeBaseRetrieveUrl()).toBe(
		"https://svc.search.windows.net/knowledgebases/chunks-kb/retrieve?api-version=2026-08-01-preview",
	);
});

test("every effort is a call's on the one base; minimal sends the question as an intent, and above it as a message, extractive, the effort on the call", () => {
	expect(retrieveRequest("what is it?", "minimal")).toEqual({
		intents: [{ type: "semantic", search: "what is it?" }],
		retrievalReasoningEffort: { kind: "minimal" },
	});
	for (const effort of ["low", "medium"] as const)
		expect(retrieveRequest("what is it?", effort)).toEqual({
			messages: [
				{ role: "user", content: [{ type: "text", text: "what is it?" }] },
			],
			outputMode: "extractiveData",
			retrievalReasoningEffort: { kind: effort },
		});
});

test("a readers clause goes on the call as the source's filterAddOn, at every effort; none, no params", () => {
	const clause = "(oids/any(t: t eq 'o'))";
	for (const effort of ["minimal", "low", "medium"] as const) {
		expect(retrieveRequest("q", effort, clause).knowledgeSourceParams).toEqual([
			{
				knowledgeSourceName: "chunks-source",
				kind: "searchIndex",
				filterAddOn: clause,
			},
		]);
		expect(retrieveRequest("q", effort)).not.toHaveProperty(
			"knowledgeSourceParams",
		);
		expect(retrieveRequest("q", effort, null)).not.toHaveProperty(
			"knowledgeSourceParams",
		);
	}
});

/**
 * The base stood in for as the service runs it: it chooses among the
 * index's chunks those its `filterAddOn` admits, in the index's order, and
 * records the filter each call carried.
 */
function filteringBase(index: FakeIndex): (string | null | undefined)[] {
	const filters: (string | null | undefined)[] = [];
	setKnowledgeBaseRetriever({
		async retrieve(_query, _effort, _signal, filter) {
			filters.push(filter);
			const admits = compileFilter(filter ?? undefined);
			return [...index.documents.values()]
				.filter((doc) => admits(doc as unknown as Record<string, unknown>))
				.map((doc) => ({ key: doc.chunkId, rerankerScore: 2 }));
		},
	});
	return filters;
}

test("under enforcement the base is asked with the caller's readers clause, so it never chooses another's chunk, and a reader still gets theirs", async () => {
	restoreSettings = stagedAccessSettings({ enforceAccessControl: true });
	const index = fakeSearchClient();
	index.documents.set(
		"c_board_pages_0",
		chunk({
			chunkId: "c_board_pages_0",
			documentId: "b".repeat(32),
			groups: ["board"],
		}),
	);
	index.documents.set(
		"c_crew_pages_0",
		chunk({
			chunkId: "c_crew_pages_0",
			documentId: "a".repeat(32),
			groups: ["crew"],
		}),
	);
	const filters = filteringBase(index);
	const info = console.info;
	const said: unknown[] = [];
	console.info = (...args: unknown[]) => said.push(...args);
	try {
		const crew = await knowledgeBaseSearch({
			query: "q",
			access: { oid: "o", groups: ["crew"] },
		});
		expect(crew.map((h) => h.chunkId)).toEqual(["c_crew_pages_0"]);
		const board = await knowledgeBaseSearch({
			query: "q",
			access: { oid: "p", groups: ["board"] },
		});
		expect(board.map((h) => h.chunkId)).toEqual(["c_board_pages_0"]);
		// The base chose nothing the caller may not read, so the read-back dropped nothing.
		expect(said.join("\n")).not.toContain("cited_unserved");
	} finally {
		console.info = info;
	}
	expect(filters).toHaveLength(2);
	expect(filters[0]).toStartWith(
		"injection eq false and documentId ne null and (",
	);
	expect(filters[0]).toContain("'o'");
	expect(filters[0]).toContain("'crew");
	expect(filters[0]).not.toContain("board");
	expect(filters[1]).toContain("'p'");
});

test("with enforcement off the base is asked with the served filter alone", async () => {
	restoreSettings = stagedAccessSettings({ enforceAccessControl: false });
	const index = fakeSearchClient();
	index.documents.set(
		"c_board_pages_0",
		chunk({ chunkId: "c_board_pages_0", groups: ["board"] }),
	);
	const filters = filteringBase(index);
	const hits = await knowledgeBaseSearch({
		query: "q",
		access: { oid: "o", groups: ["crew"] },
	});
	expect(hits.map((h) => h.chunkId)).toEqual(["c_board_pages_0"]);
	expect(filters).toEqual(["injection eq false and documentId ne null"]);
});

test("a retrieve answer's references name chunks by key, in order; anything else names nothing", () => {
	// The shape the service answers with: `docKey` is the chunk's key.
	expect(
		referencedChunks({
			response: [{ content: [{ type: "text", text: "[]" }] }],
			references: [
				{
					type: "searchIndex",
					id: "0",
					docKey: "k_pages_1",
					rerankerScore: 3.9,
				},
				{ type: "web", id: "1", url: "https://example.com" },
				{ type: "searchIndex", id: "2", docKey: "" },
				{ type: "searchIndex", id: "3", docKey: "k_pages_0" },
			],
		}),
	).toEqual([
		{ key: "k_pages_1", rerankerScore: 3.9 },
		{ key: "k_pages_0", rerankerScore: null },
	]);
	expect(referencedChunks(null)).toEqual([]);
	expect(referencedChunks({ references: "no" })).toEqual([]);
});

test("under access control the base's choice is read under the readers clause, and a caller nobody verified is refused before the base is asked", async () => {
	restoreSettings = stagedAccessSettings({ enforceAccessControl: true });
	const index = fakeSearchClient();
	index.documents.set(
		"c_mine_pages_0",
		chunk({
			chunkId: "c_mine_pages_0",
			documentId: "a".repeat(32),
			groups: ["crew"],
		}),
	);
	index.documents.set(
		"c_theirs_pages_0",
		chunk({
			chunkId: "c_theirs_pages_0",
			documentId: "b".repeat(32),
			groups: ["board"],
		}),
	);
	const asked: string[] = [];
	setKnowledgeBaseRetriever({
		async retrieve(query, effort) {
			asked.push(`${effort}:${query}`);
			return [
				{ key: "c_theirs_pages_0", rerankerScore: 3 },
				{ key: "c_mine_pages_0", rerankerScore: 2 },
			];
		},
	});
	const original = console.info;
	console.info = () => {};
	try {
		const hits = await knowledgeBaseSearch(
			{ query: "q", access: { oid: "o", groups: ["crew"] } },
			"medium",
		);
		expect(hits.map((h) => h.chunkId)).toEqual(["c_mine_pages_0"]);
		expect(hits[0]?.rerankerScore).toBe(2);

		expect(await knowledgeBaseSearch({ query: "q", access: null })).toEqual([]);
		expect(asked).toEqual(["medium:q"]);
	} finally {
		console.info = original;
	}
});

test("a base that does not answer within the search deadline fails the search, as a slow index does", async () => {
	restoreEnv();
	restoreEnv = scopedEnv({
		AZURE_SEARCH_ENDPOINT: "https://svc.search.windows.net",
		APP_CONFIG_ENDPOINT: undefined,
	});
	fakeSearchClient();
	setKnowledgeBaseRetriever({
		retrieve: (_query, _effort, signal) =>
			new Promise((_resolve, reject) =>
				signal.addEventListener("abort", () => reject(new Error("aborted"))),
			),
	});
	await expect(
		knowledgeBaseSearch({ query: "q", deadlineMs: 20 }),
	).rejects.toThrow("knowledge base did not answer within 20ms");
});

test("a chunk the shield flagged, has not read, or no load described is never chosen by a base that honors the filter", async () => {
	restoreSettings = stagedAccessSettings({ enforceAccessControl: false });
	const index = fakeSearchClient();
	index.documents.set(
		"c_flagged_pages_0",
		chunk({ chunkId: "c_flagged_pages_0", injection: true }),
	);
	index.documents.set(
		"c_unread_pages_0",
		chunk({ chunkId: "c_unread_pages_0", injection: null }),
	);
	index.documents.set(
		"c_stray_pages_0",
		chunk({
			chunkId: "c_stray_pages_0",
			documentId: null as unknown as string,
		}),
	);
	index.documents.set("c_clean_pages_0", chunk({ chunkId: "c_clean_pages_0" }));
	filteringBase(index);
	const info = console.info;
	const said: unknown[] = [];
	console.info = (...args: unknown[]) => said.push(...args);
	try {
		const hits = await knowledgeBaseSearch({ query: "q" });
		expect(hits.map((h) => h.chunkId)).toEqual(["c_clean_pages_0"]);
		expect(said.join("\n")).not.toContain("cited_unserved");
	} finally {
		console.info = info;
	}
});

const SEARCH_PERMISSIONS = {
	enforceAccessControl: true,
	enforcedBy: "searchPermissions",
} as const;

test("a retrieve call carries the backend's bearer, and the person's token raw where Search trims; never the header that lifts the trimming", () => {
	expect(retrieveHeaders("bearer")).toEqual({
		Authorization: "Bearer bearer",
		"Content-Type": "application/json",
	});
	expect(retrieveHeaders("bearer", null)).not.toHaveProperty(
		"x-ms-query-source-authorization",
	);
	expect(retrieveHeaders("bearer", "eyJ.person.token")).toEqual({
		Authorization: "Bearer bearer",
		"Content-Type": "application/json",
		"x-ms-query-source-authorization": "eyJ.person.token",
	});
});

test("while Search's permissions enforce, the base is asked with the person's token and the served filter alone, and its choice is read back under the same token", async () => {
	restoreSettings = stagedAccessSettings(SEARCH_PERMISSIONS);
	const index = trimmed(fakeSearchClient());
	index.memberships.set("p-1", ["crew"]);
	for (const [id, groups] of [
		["crew", ["crew"]],
		["board", ["board"]],
	] as const)
		index.documents.set(
			`c_${id}_pages_0`,
			chunk({
				chunkId: `c_${id}_pages_0`,
				documentId: id.padEnd(32, "0"),
				groups: [...groups],
			}),
		);
	const asked: { filter?: string | null; token?: string | null }[] = [];
	// A base that ignored the token and chose both: the read-back still trims.
	setKnowledgeBaseRetriever({
		async retrieve(_query, _effort, _signal, filter, token) {
			asked.push({ filter, token });
			return [
				{ key: "c_board_pages_0", rerankerScore: 3 },
				{ key: "c_crew_pages_0", rerankerScore: 2 },
			];
		},
	});
	const token = fakePersonToken("p-1");
	const info = spyOn(console, "info").mockImplementation(() => {});
	try {
		const hits = await knowledgeBaseSearch({
			query: "q",
			access: { oid: "p-1", groups: [], searchToken: token },
		});
		expect(hits.map((h) => h.chunkId)).toEqual(["c_crew_pages_0"]);
		expect(String(info.mock.calls.at(-1)?.[0])).toContain("cited_unserved");
	} finally {
		info.mockRestore();
	}
	expect(asked).toEqual([
		{
			filter:
				"injection eq false and documentId ne null and not oids/any(t: t eq 'all')",
			token,
		},
	]);
	const readBack = index.searches.at(-1);
	expect(readBack?.options.requestOptions).toEqual({
		headers: { "x-ms-query-source-authorization": token },
	});
	expect(String(readBack?.options.filter)).not.toContain("p-1");
});

test("while Search's permissions enforce, a caller with no token is refused before the base is asked, and the base's 502 for a refused token is the token's refusal, not an empty answer", async () => {
	restoreSettings = stagedAccessSettings(SEARCH_PERMISSIONS);
	trimmed(fakeSearchClient());
	let calls = 0;
	setKnowledgeBaseRetriever({
		async retrieve() {
			calls++;
			// As the route answers a token the index refuses.
			throw new Error(
				"knowledge base retrieve answered 502: All retrieval tasks failed. Invalid header: 'x-ms-query-source-authorization'. JWT token is invalid, please confirm that you are not using a service principal token.",
			);
		},
	});
	const said = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(
			await knowledgeBaseSearch({
				query: "q",
				access: { oid: "p-1", groups: ["crew"] },
			}),
		).toEqual([]);
		expect(calls).toBe(0);
		await expect(
			knowledgeBaseSearch({
				query: "q",
				access: {
					oid: "p-1",
					groups: [],
					searchToken: fakePersonToken("p-1"),
				},
			}),
		).rejects.toMatchObject({
			name: "PersonTokenRefusedError",
			reason: "not_a_person",
		});
		expect(calls).toBe(1);
	} finally {
		said.mockRestore();
	}
});

test("the base's unexplained 502 is the token's refusal for a search that carried one, and the base's own failure under the readers clause", async () => {
	const hidden =
		"knowledge base retrieve answered 502: All retrieval tasks failed. Failures:\r\n Knowledge source 'chunks-source': Failed to query search index 'chunks'";
	setKnowledgeBaseRetriever({
		async retrieve() {
			throw new Error(hidden);
		},
	});
	const said = spyOn(console, "error").mockImplementation(() => {});
	try {
		restoreSettings = stagedAccessSettings(SEARCH_PERMISSIONS);
		trimmed(fakeSearchClient());
		await expect(
			knowledgeBaseSearch({
				query: "q",
				access: {
					oid: "p-1",
					groups: [],
					searchToken: fakePersonToken("p-1"),
				},
			}),
		).rejects.toMatchObject({
			name: "PersonTokenRefusedError",
			reason: "unexplained_by_base",
		});
		restoreSettings();
		restoreSettings = stagedAccessSettings({ enforceAccessControl: true });
		await expect(
			knowledgeBaseSearch({
				query: "q",
				access: { oid: "p-1", groups: [] },
			}),
		).rejects.toThrow(hidden);
	} finally {
		said.mockRestore();
	}
});

test("under the readers clause the base is never handed a person's token", async () => {
	restoreSettings = stagedAccessSettings({ enforceAccessControl: true });
	fakeSearchClient();
	const tokens: unknown[] = [];
	setKnowledgeBaseRetriever({
		async retrieve(_query, _effort, _signal, _filter, token) {
			tokens.push(token);
			return [];
		},
	});
	await knowledgeBaseSearch({
		query: "q",
		access: { oid: "o", groups: [], searchToken: fakePersonToken("o") },
	});
	expect(tokens).toEqual([null]);
});

test("the documents behind the base's own tool result are read from each passage's fields: each once, in order, and nothing from a result of another shape", () => {
	const passage = (fields: object) => ({
		id: crypto.randomUUID(),
		content: JSON.stringify(fields, null, 2),
		url: "https://svc.search.windows.net/indexes/chunks/docs/c1?api-version=2026-10-01",
	});
	const output = JSON.stringify({
		documents: [
			passage({ chunkId: "c1", documentId: "doc-a", title: "Depot checklist" }),
			passage({ chunkId: "c2", documentId: "doc-a", title: "Depot checklist" }),
			passage({ chunkId: "c3", documentId: "doc-b", title: "Shift plan" }),
			// A passage that names no document, and one whose content is not its fields.
			passage({ chunkId: "c4" }),
			{ content: "plain words" },
		],
	});
	const expected = [
		{ documentId: "doc-a", title: "Depot checklist" },
		{ documentId: "doc-b", title: "Shift plan" },
	];
	expect(toolResultDocuments(output)).toEqual(expected);
	// A live session's result: a bare list, each passage under its document's title and no id.
	expect(
		toolResultDocuments(
			JSON.stringify([
				{ ref_id: 0, title: "Depot checklist", content: "Arrive early." },
				{ ref_id: 1, title: "Depot checklist", content: "Lock up." },
				{ ref_id: 2, title: "Shift plan", content: "Mondays." },
				{ ref_id: 3, content: "No title." },
			]),
		),
	).toEqual([
		{ documentId: null, title: "Depot checklist" },
		{ documentId: null, title: "Shift plan" },
	]);
	for (const other of ["not json", "{}", '{"documents":"x"}', null, 3])
		expect(toolResultDocuments(other)).toEqual([]);
});
