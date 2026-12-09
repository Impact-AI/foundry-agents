import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { runInTurnScope, UNSCOPED_TURN } from "@platform/agent/testing";
import {
	resetKnowledgeBaseRetriever,
	resetSearchClients,
	setKnowledgeBaseRetriever,
} from "@platform/knowledge";
import {
	chunk,
	fakePersonToken,
	fakeSearchClient,
	stagedKnowledgeSettings,
	stagedSettings,
	trimmed,
} from "@platform/knowledge/testing";
import { scopedEnv } from "@platform/test-support";
import { SURFACES } from "../surfaces";
import { knowledgeSearch, serviceKnowledgeBase } from "./knowledge-search";

/**
 * The one decision both channels take: `retrieval.engine` names the engine,
 * and this function asks it for a typed turn and a live session alike, at
 * the effort the channel's setting names, a live session's search bound by
 * `retrieval.voiceDeadlineMs`.
 */

let restoreEnv = () => {};
let restoreSettings = () => {};
let asked: string[] = [];
let efforts: string[] = [];

beforeEach(() => {
	restoreEnv = scopedEnv({
		AZURE_SEARCH_ENDPOINT: "https://search.test",
		AZURE_SEARCH_INDEX: undefined,
		APP_CONFIG_ENDPOINT: undefined,
		AZURE_OPENAI_RESOURCE_NAME: "acct",
		AZURE_OPENAI_KNOWLEDGE_BASE_DEPLOYMENT: "knowledge",
		AZURE_OPENAI_KNOWLEDGE_BASE_MODEL: "gpt-5-mini",
	});
	const index = fakeSearchClient();
	index.documents.set(
		"c_depot_pages_0",
		chunk({
			chunkId: "c_depot_pages_0",
			documentId: "a".repeat(32),
			title: "Depot checklist",
			chunk: "The shift lead arrives thirty minutes before the first driver.",
		}),
	);
	asked = [];
	efforts = [];
	setKnowledgeBaseRetriever({
		async retrieve(query, effort) {
			asked.push(query);
			efforts.push(effort);
			return [{ key: "c_depot_pages_0", rerankerScore: 3.9 }];
		},
	});
});

afterEach(() => {
	restoreSettings();
	resetSearchClients();
	resetKnowledgeBaseRetriever();
	restoreEnv();
});

type Result = { passages: { documentId: string }[] };

test("on retrieval.engine knowledgeBase the function asks the knowledge base, and its document is the source", async () => {
	restoreSettings = stagedKnowledgeSettings({
		retrieval: { engine: "knowledgeBase" },
	});
	const result = (await knowledgeSearch.execute({
		query: "When does the shift lead arrive?",
	})) as Result;
	expect(asked).toEqual(["When does the shift lead arrive?"]);
	expect(result.passages.map((p) => p.documentId)).toEqual(["a".repeat(32)]);
	expect(knowledgeSearch.sources?.(result)).toEqual([
		{ id: "a".repeat(32), title: "Depot checklist" },
	]);
});

test("on the hybrid engine the function never asks the knowledge base", async () => {
	restoreSettings = stagedKnowledgeSettings({
		retrieval: { engine: "hybrid" },
	});
	await knowledgeSearch.execute({ query: "arrival" });
	expect(asked).toEqual([]);
});

const live = <T>(fn: () => T): T =>
	runInTurnScope({ ...UNSCOPED_TURN, surface: SURFACES.live }, fn);
const typed = <T>(fn: () => T): T =>
	runInTurnScope({ ...UNSCOPED_TURN, surface: SURFACES.web }, fn);

test("each channel asks at its own effort: a typed turn at reasoningEffort, a live session at voiceReasoningEffort, or the typed one when it names none", async () => {
	restoreSettings = stagedKnowledgeSettings({
		retrieval: {
			engine: "knowledgeBase",
			reasoningEffort: "low",
			voiceReasoningEffort: "medium",
		},
	});
	await typed(() => knowledgeSearch.execute({ query: "arrival" }));
	await live(() => knowledgeSearch.execute({ query: "arrival" }));
	expect(efforts).toEqual(["low", "medium"]);
	restoreSettings();
	restoreSettings = stagedKnowledgeSettings({
		retrieval: { engine: "knowledgeBase", reasoningEffort: "low" },
	});
	await live(() => knowledgeSearch.execute({ query: "arrival" }));
	expect(efforts.at(-1)).toBe("low");
});

test("a live session's search is bounded by voiceDeadlineMs, and a typed turn's is not", async () => {
	restoreSettings = stagedKnowledgeSettings({
		retrieval: { engine: "knowledgeBase", voiceDeadlineMs: 1000 },
	});
	setKnowledgeBaseRetriever({
		retrieve: (_query, _effort, signal) =>
			new Promise((resolve, reject) => {
				const done = setTimeout(
					() => resolve([{ key: "c_depot_pages_0", rerankerScore: 3 }]),
					1300,
				);
				signal.addEventListener("abort", () => {
					clearTimeout(done);
					reject(new Error("aborted"));
				});
			}),
	});
	await expect(
		live(() => knowledgeSearch.execute({ query: "arrival" })),
	).rejects.toThrow("knowledge base did not answer within 1000ms");
	const result = (await typed(() =>
		knowledgeSearch.execute({ query: "arrival" }),
	)) as Result;
	expect(result.passages.map((p) => p.documentId)).toEqual(["a".repeat(32)]);
});

const CALLER = { oid: "p-1", groups: [], tier: "base" as const };
type Noticed = { passages: unknown[]; notice?: string };

/** The tool run for `caller`, with the refusals it says on stderr kept off the test's own. */
async function searchAs(caller: typeof CALLER & { searchToken?: string }) {
	const said = spyOn(console, "error").mockImplementation(() => {});
	const reported = spyOn(console, "log").mockImplementation(() => {});
	try {
		return (await runInTurnScope({ ...UNSCOPED_TURN, caller }, () =>
			knowledgeSearch.execute({ query: "When does the shift lead arrive?" }),
		)) as Noticed;
	} finally {
		said.mockRestore();
		reported.mockRestore();
	}
}

test("while Search's permissions enforce, the search runs as the person whose token the turn carries, on either engine", async () => {
	for (const engine of ["hybrid", "knowledgeBase"] as const) {
		restoreSettings();
		restoreSettings = stagedSettings({
			access: { enforceAccessControl: true, enforcedBy: "searchPermissions" },
			knowledge: { retrieval: { engine } },
		});
		resetSearchClients();
		const index = trimmed(fakeSearchClient());
		index.documents.set(
			"c_depot_pages_0",
			chunk({
				chunkId: "c_depot_pages_0",
				documentId: "a".repeat(32),
				title: "Depot checklist",
				oids: ["p-1"],
				groups: [],
			}),
		);
		const mine = await searchAs({
			...CALLER,
			searchToken: fakePersonToken("p-1"),
		});
		expect(mine.passages).toHaveLength(1);
		expect(mine).not.toHaveProperty("notice");
		const theirs = await searchAs({
			...CALLER,
			oid: "p-2",
			searchToken: fakePersonToken("p-2"),
		});
		expect(theirs.passages).toEqual([]);
	}
});

test("a search refused for the person's token tells the model why, so a live session that outlived its token says so instead of finding nothing", async () => {
	restoreSettings = stagedSettings({
		access: { enforceAccessControl: true, enforcedBy: "searchPermissions" },
	});
	resetSearchClients();
	trimmed(fakeSearchClient());
	const expired = await searchAs({
		...CALLER,
		searchToken: fakePersonToken("p-1", {
			exp: Math.floor(Date.now() / 1000) - 5,
		}),
	});
	expect(expired.passages).toEqual([]);
	expect(expired.notice).toContain("sign-in for it has run out");
	expect((await searchAs(CALLER)).notice).toContain(
		"carries no permission for it",
	);
	// A token Search itself refuses: unavailable, said as such.
	const refused = await searchAs({
		...CALLER,
		searchToken: fakePersonToken("p-1", { idtyp: "app" }),
	});
	expect(refused.passages).toEqual([]);
	expect(refused.notice).toContain("do not say that nothing was found");
});

test("the knowledge base is handed to the Agent Service only on retrieval.tool foundry, with the connection made and Search seen to hold the index to the person: the base's MCP address, the connection and the tool guardrail, in place of knowledgeSearch", async () => {
	const SEARCH = {
		enforceAccessControl: true,
		enforcedBy: "searchPermissions",
	};
	const staged = (access: object, tool: string, connection?: string) => {
		restoreSettings();
		restoreSettings = stagedSettings({
			access,
			knowledge: { retrieval: { tool } },
		});
		return scopedEnv({
			FOUNDRY_KNOWLEDGE_CONNECTION: connection,
		});
	};
	resetSearchClients();
	trimmed(fakeSearchClient());
	let restore = staged(SEARCH, "foundry", "knowledge-base");
	try {
		const handed = await serviceKnowledgeBase();
		// The sources under an answer, read from the tool's result as the service writes it.
		expect(
			await handed?.sources?.(
				JSON.stringify({
					documents: [
						{ content: JSON.stringify({ documentId: "d1", title: "Depot" }) },
					],
				}),
			),
		).toEqual([{ id: "d1", title: "Depot" }]);
		expect(handed).toMatchObject({
			replaces: "knowledgeSearch",
			serverUrl:
				"https://search.test/knowledgebases/chunks-kb/mcp?api-version=2026-10-01",
			connection: "knowledge-base",
		});
		// The backend's search by default, and wherever the hand-over cannot be served.
		for (const [access, tool, connection] of [
			[SEARCH, "own", "knowledge-base"],
			[SEARCH, "foundry", undefined],
			// The readers clause, or no enforcement: the service's tool would return every document.
			[{ ...SEARCH, enforcedBy: "readersClause" }, "foundry", "knowledge-base"],
			[{ ...SEARCH, enforceAccessControl: false }, "foundry", "knowledge-base"],
		] as const) {
			restore();
			restore = staged(access, tool, connection);
			expect(
				await serviceKnowledgeBase(),
				JSON.stringify([access, tool]),
			).toBeNull();
		}
		// The settings alone are not trusted: an index that is not seen to trim keeps the backend's search.
		restore();
		restore = staged(SEARCH, "foundry", "knowledge-base");
		resetSearchClients();
		fakeSearchClient();
		expect(await serviceKnowledgeBase()).toBeNull();
	} finally {
		restore();
	}
});

test("asked whether Search refuses the turn's person's token, the hand-over answers from one query of the index as that person: refused for a token Search refuses or one that has run out, not refused for one it answers, and a search that fails otherwise is thrown", async () => {
	restoreSettings = stagedSettings({
		access: { enforceAccessControl: true, enforcedBy: "searchPermissions" },
		knowledge: { retrieval: { tool: "foundry" } },
	});
	const restore = scopedEnv({ FOUNDRY_KNOWLEDGE_CONNECTION: "knowledge-base" });
	resetSearchClients();
	const index = trimmed(fakeSearchClient());
	const said = spyOn(console, "error").mockImplementation(() => {});
	const refusedFor = async (searchToken: string) => {
		const handed = await serviceKnowledgeBase();
		return runInTurnScope(
			{ ...UNSCOPED_TURN, caller: { ...CALLER, searchToken } },
			() => handed?.personTokenRefused?.(),
		);
	};
	try {
		expect(await refusedFor(fakePersonToken("p-1"))).toBe(false);
		expect(await refusedFor(fakePersonToken("p-1", { idtyp: "app" }))).toBe(
			true,
		);
		expect(
			await refusedFor(
				fakePersonToken("p-1", { exp: Math.floor(Date.now() / 1000) - 5 }),
			),
		).toBe(true);
		// The index not answering is not the token refused.
		const down = spyOn(index.client, "search").mockRejectedValue(
			Object.assign(new Error("service unavailable"), { statusCode: 503 }),
		);
		try {
			await expect(refusedFor(fakePersonToken("p-1"))).rejects.toThrow(
				"service unavailable",
			);
		} finally {
			down.mockRestore();
		}
	} finally {
		said.mockRestore();
		restore();
	}
});
