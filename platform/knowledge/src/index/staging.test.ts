import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { resetBlobService } from "@platform/storage";
import { scopedEnv } from "@platform/test-support";
import { resetSearchClients } from "../index/client";
import { stagedSettings } from "../testing/fake-config";
import { chunk, trimmed } from "../testing/fake-search";
import { PIPELINE_ENV, standInKnowledge } from "../testing/index";
import { PERMISSION_CANARIES } from "./permissions";
import { COPY_BATCH, copyStaged } from "./staging";

/**
 * The copy of the staging index into the one index, over the stand-ins: the
 * one index trimming, as it does whenever there is a staging index.
 */

let restoreEnv = () => {};
let restoreSettings = () => {};
let k: ReturnType<typeof standInKnowledge>;

beforeEach(() => {
	restoreEnv = scopedEnv({
		...PIPELINE_ENV,
		AZURE_SEARCH_ENDPOINT: "https://search.test",
		AZURE_SEARCH_INDEX: undefined,
		APP_CONFIG_ENDPOINT: undefined,
	});
	restoreSettings = stagedSettings({
		access: { enforceAccessControl: true, enforcedBy: "searchPermissions" },
	});
	k = standInKnowledge();
	trimmed(k.index);
});

afterEach(() => {
	restoreSettings();
	restoreEnv();
	resetSearchClients();
	resetBlobService();
});

/** A chunk as the indexer writes one into the staging index: with a vector, and no verdict. */
function staged(n: number, overrides: Parameters<typeof chunk>[0] = {}) {
	const {
		injection: _i,
		shieldedHash: _h,
		...doc
	} = chunk({
		chunkId: `key-${String(n).padStart(4, "0")}`,
		path: `lib/${n}.md`,
		vector: [n, 0.5],
		oids: ["a1"],
		groups: [],
		...overrides,
	});
	k.indexer.staging.documents.set(doc.chunkId, doc);
	return doc;
}

test("a chunk the staging index holds is uploaded with its readers and its vector, and without a verdict: unserved until it is scanned", async () => {
	const doc = staged(1);
	expect(await copyStaged()).toEqual({ copied: 1, deleted: 0 });
	expect(k.index.documents.get(doc.chunkId)).toEqual(doc);
	// The probe's two chunks are the one index's own: never deleted for being absent from the staging index.
	for (const canary of Object.values(PERMISSION_CANARIES))
		expect(k.index.documents.has(canary)).toBe(true);
});

test("a second copy writes nothing", async () => {
	staged(1);
	staged(2);
	await copyStaged();
	const upload = spyOn(k.index.client, "mergeOrUploadDocuments");
	const remove = spyOn(k.index.client, "deleteDocuments");
	try {
		expect(await copyStaged()).toEqual({ copied: 0, deleted: 0 });
		expect(upload).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
	} finally {
		upload.mockRestore();
		remove.mockRestore();
	}
});

test("a reader's id the one index answers in lower case is the same reader: nothing is copied for it", async () => {
	const doc = staged(1, { oids: ["51908CD0-9A02"] });
	await copyStaged();
	k.index.documents.set(doc.chunkId, { ...doc, oids: ["51908cd0-9a02"] });
	expect(await copyStaged()).toEqual({ copied: 0, deleted: 0 });
});

test("changed readers under the same key replace the old ones, and the verdict the job wrote stays", async () => {
	const doc = staged(1);
	staged(2);
	await copyStaged();
	k.index.documents.set(doc.chunkId, {
		...doc,
		injection: false,
		shieldedHash: "read",
	});
	staged(1, { oids: ["b2"], groups: ["crew"] });
	expect(await copyStaged()).toEqual({ copied: 1, deleted: 0 });
	expect(k.index.documents.get(doc.chunkId)).toMatchObject({
		oids: ["b2"],
		groups: ["crew"],
		vector: [1, 0.5],
		injection: false,
		shieldedHash: "read",
	});
});

test("a chunk gone from the staging index is deleted from the one index", async () => {
	const doc = staged(1);
	staged(2);
	await copyStaged();
	k.indexer.staging.documents.delete(doc.chunkId);
	expect(await copyStaged()).toEqual({ copied: 0, deleted: 1 });
	expect([...k.index.documents.keys()].sort()).toEqual(
		["key-0002", ...Object.values(PERMISSION_CANARIES)].sort(),
	);
});

test("one more chunk than a request carries goes in two requests, none lost", async () => {
	for (let n = 0; n <= COPY_BATCH; n++) staged(n);
	const upload = spyOn(k.index.client, "mergeOrUploadDocuments");
	try {
		expect(await copyStaged()).toEqual({
			copied: COPY_BATCH + 1,
			deleted: 0,
		});
		expect(upload.mock.calls.map(([docs]) => docs.length)).toEqual([
			COPY_BATCH,
			1,
		]);
	} finally {
		upload.mockRestore();
	}
	expect(k.index.documents.size).toBe(COPY_BATCH + 1 + 2);
});
