import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { resetBlobService } from "@platform/storage";
import { scopedEnv } from "@platform/test-support";
import {
	resetSearchClients,
	searchIndexClient,
	searchIndexerClient,
	setPermissionIndexWriter,
} from "../index/client";
import { FIELD } from "../index/definition";
import { PERMISSION_CANARIES, probeTrimming } from "../index/permissions";
import { ensureKnowledgeBase } from "../knowledge-base/ensure";
import { textHash } from "../shield/scan";
import { stagedSettings } from "../testing/fake-config";
import { chunk } from "../testing/fake-search";
import { PIPELINE_ENV, standInKnowledge } from "../testing/index";
import { ensurePipeline } from "./ensure";

let restoreEnv = () => {};
let restoreSettings = () => {};
beforeEach(() => {
	restoreEnv = scopedEnv({
		...PIPELINE_ENV,
		AZURE_SEARCH_ENDPOINT: "https://svc.search.windows.net",
		AZURE_SEARCH_INDEX: undefined,
		AZURE_STORAGE_CONTAINER: undefined,
		APP_CONFIG_ENDPOINT: undefined,
	});
	restoreSettings = stagedSettings({});
});
afterEach(() => {
	restoreSettings();
	restoreEnv();
	resetSearchClients();
	resetBlobService();
});

test("the index, the data source, the skillset and the indexer are made, each naming the last, and made again unchanged", async () => {
	const k = standInKnowledge();
	expect(await ensurePipeline()).toMatchObject({ rebuilt: false });
	expect(k.indexer.index?.name).toBe("chunks");
	expect(k.indexer.dataSource?.name).toBe("chunks-library");
	expect(k.indexer.skillset?.name).toBe("chunks-skillset");
	expect(k.indexer.indexer).toMatchObject({
		name: "chunks-indexer",
		dataSourceName: "chunks-library",
		skillsetName: "chunks-skillset",
		targetIndexName: "chunks",
	});
	expect(await ensurePipeline()).toMatchObject({ rebuilt: false });
	expect(k.indexer.deleted).toEqual([]);
	expect(k.indexer.resets).toBe(0);
});

test("an index keyed on another field is deleted and made again, and the indexer reset to read every blob", async () => {
	const k = standInKnowledge();
	await ensurePipeline();
	// The previous step's index, keyed on `id`.
	k.indexer.index = {
		name: "chunks",
		fields: [{ name: "id", type: "Edm.String", key: true }],
	};
	k.index.documents.set("old", chunk({ chunkId: "old" }));
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		expect(await ensurePipeline()).toMatchObject({ rebuilt: true });
	} finally {
		warn.mockRestore();
	}
	expect(k.indexer.deleted).toEqual(["chunks"]);
	expect(k.indexer.resets).toBe(1);
	expect(k.index.documents.size).toBe(0);
	expect(k.indexer.index?.fields.find((f) => "key" in f && f.key)?.name).toBe(
		FIELD.key,
	);
});

test("an index that does not store its vectors is deleted and made again, since every merge would erase them", async () => {
	const k = standInKnowledge();
	await ensurePipeline();
	const index = k.indexer.index as NonNullable<typeof k.indexer.index>;
	k.indexer.index = {
		...index,
		fields: index.fields.map((f) =>
			f.name === FIELD.vector ? { ...f, stored: false } : f,
		),
	};
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		expect(await ensurePipeline()).toMatchObject({ rebuilt: true });
	} finally {
		warn.mockRestore();
	}
	expect(k.indexer.deleted).toEqual(["chunks"]);
	expect(k.indexer.resets).toBe(1);
	expect(
		k.indexer.index?.fields.find((f) => f.name === FIELD.vector),
	).toMatchObject({ stored: true });
	expect(await ensurePipeline()).toMatchObject({ rebuilt: false });
});

test("a 409 on the data source write is the write already applied; a 500 is still a failure", async () => {
	standInKnowledge();
	const refuse = (statusCode: number) =>
		Promise.reject(
			Object.assign(new Error(`HTTP ${statusCode}`), { statusCode }),
		);
	const write = spyOn(
		searchIndexerClient(),
		"createOrUpdateDataSourceConnection",
	);
	try {
		write.mockReturnValueOnce(refuse(409));
		expect(await ensurePipeline()).toMatchObject({ rebuilt: false });
		write.mockReturnValueOnce(refuse(500));
		await expect(ensurePipeline()).rejects.toMatchObject({ statusCode: 500 });
	} finally {
		write.mockRestore();
	}
});

test("an index the knowledge base's source names is released before it is made again — the service refuses to delete it otherwise — and the next step makes them again", async () => {
	const k = standInKnowledge();
	restoreSettings();
	restoreSettings = stagedSettings({
		knowledge: { retrieval: { engine: "knowledgeBase" } },
	});
	await ensurePipeline();
	await ensureKnowledgeBase();
	expect(k.indexer.knowledgeBase?.name).toBe("chunks-kb");
	const index = k.indexer.index as NonNullable<typeof k.indexer.index>;
	k.indexer.index = {
		...index,
		fields: index.fields.map((f) =>
			f.name === FIELD.vector ? { ...f, stored: false } : f,
		),
	};
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		expect(await ensurePipeline()).toMatchObject({ rebuilt: true });
	} finally {
		warn.mockRestore();
	}
	expect(k.indexer.deleted).toEqual(["chunks"]);
	expect(k.indexer.knowledgeBase).toBeNull();
	expect(k.indexer.knowledgeSource).toBeNull();
	expect(await ensureKnowledgeBase()).toMatchObject({ made: "chunks-kb" });
	expect(k.indexer.knowledgeSource?.name).toBe("chunks-source");
	expect(k.indexer.knowledgeBase?.name).toBe("chunks-kb");
});

const SEARCH_PERMISSIONS = {
	access: { enforceAccessControl: true, enforcedBy: "searchPermissions" },
};

test("under the readers clause the index is written as before: no write on the permissions version, no probe chunk, no trimming", async () => {
	const k = standInKnowledge();
	expect(await ensurePipeline()).toMatchObject({ permissions: null });
	expect(k.indexer.permissionWrites).toEqual([]);
	expect(k.index.trimming).toBe(false);
	expect([...k.index.documents.keys()]).toEqual([]);
});

test("under the readers clause a look at the index that fails is not an index that does not trim: the write waits for the replicas, and nothing fails; an index that is not there is written at once", async () => {
	const k = standInKnowledge();
	// A first deploy: the job's role on the index's documents has not applied yet.
	k.index.answer = () => {
		throw Object.assign(new Error("Forbidden"), { statusCode: 403 });
	};
	const writesBefore = k.indexer.plainIndexWrites;
	let writesAtWarning: number | null = null;
	const warn = spyOn(console, "warn").mockImplementation(() => {
		writesAtWarning ??= k.indexer.plainIndexWrites - writesBefore;
	});
	try {
		expect(await ensurePipeline({ replicasMs: 0 })).toMatchObject({
			permissions: null,
		});
		expect(warn).toHaveBeenCalledTimes(1);
		expect(String(warn.mock.calls[0]?.[0])).toContain(
			"did not say whether it still trims",
		);
		expect<unknown>(writesAtWarning).toBe(0);
		expect(k.indexer.plainIndexWrites - writesBefore).toBe(1);
		expect(k.indexer.permissionWrites).toEqual([]);
		k.index.answer = () => {
			throw Object.assign(new Error("Not Found"), { statusCode: 404 });
		};
		// No replicasMs: a wait here would run past the test's own time.
		expect(await ensurePipeline()).toMatchObject({ permissions: null });
		expect(warn).toHaveBeenCalledTimes(1);
	} finally {
		warn.mockRestore();
	}
});

test("while Search's permissions enforce, the index is written with its permission filters enabled, in place, marked with the probe's two chunks and shown to trim", async () => {
	const k = standInKnowledge();
	await ensurePipeline();
	// Read by Prompt Shields as it is and found clean: the one kind of chunk the switch keeps.
	k.index.documents.set(
		"kept",
		chunk({
			chunkId: "kept",
			groups: ["crew"],
			shieldedHash: textHash("body"),
		}),
	);
	restoreSettings();
	restoreSettings = stagedSettings(SEARCH_PERMISSIONS);
	expect(await ensurePipeline({ settleMs: 0 })).toMatchObject({
		rebuilt: false,
		staged: true,
		permissions: "enabled",
	});
	expect(k.indexer.permissionWrites).toEqual(["enabled"]);
	expect(k.indexer.index?.name).toBe("chunks");
	expect(k.index.trimming).toBe(true);
	// In place: nothing deleted, and the index keeps what it held.
	expect(k.indexer.deleted).toEqual([]);
	expect(k.index.documents.has("kept")).toBe(true);
	// The indexer writes a staging index with no filter, whose vectors can be
	// read back, and is reset to fill it: it held nothing.
	expect(k.indexer.stagingIndex?.name).toBe("chunks-staging");
	expect(
		k.indexer.stagingIndex?.fields.find((f) => f.name === FIELD.vector),
	).toMatchObject({ hidden: false, stored: true });
	expect(k.indexer.staging.trimming).toBe(false);
	expect(k.indexer.indexer?.targetIndexName).toBe("chunks-staging");
	expect(
		k.indexer.skillset?.indexProjection?.selectors[0]?.targetIndexName,
	).toBe("chunks-staging");
	expect(k.indexer.resets).toBe(1);
	// Filled, it is left as it is: no reset, nothing for the caller to run.
	k.indexer.staging.documents.set("kept", chunk({ chunkId: "kept" }));
	expect(k.index.documents.get(PERMISSION_CANARIES.open)).toMatchObject({
		oids: [],
		groups: ["all"],
		injection: true,
	});
	expect(k.index.documents.get(PERMISSION_CANARIES.sealed)).toMatchObject({
		oids: ["none"],
		groups: ["none"],
		injection: true,
	});
	expect(await probeTrimming()).toBe("trimmed");
	// Neither chunk is a document's, clean, or unread: nothing serves or scans it.
	for (const key of Object.values(PERMISSION_CANARIES)) {
		const held = k.index.documents.get(key);
		expect(held?.documentId).toBeUndefined();
		expect(held?.shieldedHash).toBe(textHash(held?.chunk ?? ""));
	}
	// Run again: the same one write, the same state.
	expect(await ensurePipeline({ settleMs: 0 })).toMatchObject({
		staged: false,
		permissions: "enabled",
	});
	expect(k.indexer.permissionWrites).toEqual(["enabled", "enabled"]);
	expect(k.indexer.resets).toBe(1);
});

test("switched to Search's permissions, the index loses every chunk Prompt Shields flagged or has not read at the step itself, before any run or copy: a knowledge base filters on no verdict", async () => {
	const k = standInKnowledge();
	await ensurePipeline();
	// As the readers clause leaves them: kept in the index, and held back by every query's own filter.
	k.index.documents.set(
		"clean",
		chunk({ chunkId: "clean", shieldedHash: textHash("body") }),
	);
	k.index.documents.set(
		"flagged",
		chunk({
			chunkId: "flagged",
			injection: true,
			shieldedHash: textHash("body"),
		}),
	);
	k.index.documents.set(
		"unread",
		chunk({ chunkId: "unread", injection: null }),
	);
	restoreSettings();
	restoreSettings = stagedSettings(SEARCH_PERMISSIONS);
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		expect(await ensurePipeline({ settleMs: 0 })).toMatchObject({
			staged: true,
			permissions: "enabled",
		});
		expect(String(warn.mock.calls[0]?.[0])).toContain(
			"2 chunk(s) Prompt Shields flagged or has not read deleted",
		);
	} finally {
		warn.mockRestore();
	}
	expect(k.indexer.runs).toBe(0);
	// The probe's two are flagged by design, and stay.
	expect([...k.index.documents.keys()].sort()).toEqual(
		["clean", ...Object.values(PERMISSION_CANARIES)].sort(),
	);
});

test("a refusal of the permission filters fails the step by name and says the way on; the index is not deleted for it", async () => {
	const k = standInKnowledge();
	await ensurePipeline();
	k.indexer.permissionRefusal =
		"Existing field 'oids' cannot be changed to a permission filter.";
	restoreSettings();
	restoreSettings = stagedSettings(SEARCH_PERMISSIONS);
	await expect(ensurePipeline({ settleMs: 0 })).rejects.toThrow(
		/was not given Search's permission filters .*cannot be changed to a permission filter.*delete the index and run this step again/,
	);
	expect(k.indexer.deleted).toEqual([]);
	expect(k.index.trimming).toBe(false);
});

test("an index that carries the filters and still returns a chunk nobody may read fails the step: nothing may rely on its trimming", async () => {
	const k = standInKnowledge();
	// A service that accepts the option and does not enforce it.
	setPermissionIndexWriter(async (definition) => {
		k.indexer.index = definition;
	});
	restoreSettings();
	restoreSettings = stagedSettings(SEARCH_PERMISSIONS);
	await expect(ensurePipeline({ settleMs: 0 })).rejects.toThrow(
		/does not trim by them/,
	);
});

test("back under the readers clause, an index still trimming stops only after the replicas' wait: nothing is written to it before, and the plain write that follows ends the trimming and keeps the chunks", async () => {
	const k = standInKnowledge();
	restoreSettings();
	restoreSettings = stagedSettings(SEARCH_PERMISSIONS);
	await ensurePipeline({ settleMs: 0 });
	k.index.documents.set("kept", chunk({ chunkId: "kept", groups: ["crew"] }));
	restoreSettings();
	restoreSettings = stagedSettings({
		access: { enforceAccessControl: true, enforcedBy: "readersClause" },
	});
	const writesBefore = k.indexer.plainIndexWrites;
	// What the index was doing when the wait was announced: a write before
	// it would have ended the trimming under replicas that still send no
	// readers clause.
	let atWarning: { trimming: boolean; writes: number } | null = null;
	const warn = spyOn(console, "warn").mockImplementation(() => {
		atWarning ??= {
			trimming: k.index.trimming,
			writes: k.indexer.plainIndexWrites - writesBefore,
		};
	});
	try {
		expect(await ensurePipeline({ replicasMs: 0 })).toMatchObject({
			rebuilt: false,
			permissions: "disabled",
		});
		expect(String(warn.mock.calls.at(-1)?.[0])).toContain(
			"once every replica has read the setting",
		);
	} finally {
		warn.mockRestore();
	}
	expect<unknown>(atWarning).toEqual({ trimming: true, writes: 0 });
	expect(k.indexer.plainIndexWrites - writesBefore).toBe(1);
	// The plain write ended it; nothing was left for the permissions version to take off.
	expect(k.indexer.permissionWrites).toEqual(["enabled"]);
	expect(k.index.trimming).toBe(false);
	expect(k.index.documents.has("kept")).toBe(true);
	// The indexer writes the one index again, from where it stood, and the
	// staging index, which held every chunk's readers, is gone.
	expect(k.indexer.indexer?.targetIndexName).toBe("chunks");
	expect(
		k.indexer.skillset?.indexProjection?.selectors[0]?.targetIndexName,
	).toBe("chunks");
	expect(k.indexer.resets).toBe(1);
	expect(k.indexer.stagingIndex).toBeNull();
	expect(k.indexer.deleted).toEqual(["chunks-staging"]);
	// The next run finds nothing to switch off.
	expect(await ensurePipeline({ replicasMs: 0 })).toMatchObject({
		permissions: null,
	});
	expect(k.indexer.permissionWrites).toEqual(["enabled"]);
});

test("where the service keeps the filters through the plain write, they are taken off on the version that carries them", async () => {
	const k = standInKnowledge();
	restoreSettings();
	restoreSettings = stagedSettings(SEARCH_PERMISSIONS);
	await ensurePipeline({ settleMs: 0 });
	restoreSettings();
	restoreSettings = stagedSettings({
		access: { enforceAccessControl: true, enforcedBy: "readersClause" },
	});
	// A service whose plain write leaves the index trimming.
	const plain = searchIndexClient();
	const write = plain.createOrUpdateIndex.bind(plain);
	plain.createOrUpdateIndex = (async (definition: never) => {
		const answer = await write(definition);
		k.index.trimming = true;
		return answer;
	}) as typeof plain.createOrUpdateIndex;
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		expect(await ensurePipeline({ replicasMs: 0 })).toMatchObject({
			permissions: "disabled",
		});
	} finally {
		warn.mockRestore();
	}
	expect(k.indexer.permissionWrites).toEqual(["enabled", "disabled"]);
	expect(k.index.trimming).toBe(false);
});
