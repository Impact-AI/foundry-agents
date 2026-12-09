import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { resetBlobService } from "@platform/storage";
import { scopedEnv } from "@platform/test-support";
import { resetSearchClients } from "../index/client";
import { textHash } from "../shield/scan";
import { stagedSettings } from "../testing/fake-config";
import { chunk, trimmed } from "../testing/fake-search";
import { PIPELINE_ENV, standInKnowledge } from "../testing/index";
import { PERMISSION_CANARIES } from "./permissions";
import { COPY_BATCH, copyStaged, withdrawUnclean } from "./staging";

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

/** A chunk of the staging index as the copy finds it: written by the indexer with its vector, then read by Prompt Shields there and found clean, unless `overrides` say otherwise. */
function staged(n: number, overrides: Parameters<typeof chunk>[0] = {}) {
	const doc = chunk({
		chunkId: `key-${String(n).padStart(4, "0")}`,
		path: `lib/${n}.md`,
		vector: [n, 0.5],
		oids: ["a1"],
		groups: [],
		injection: false,
		...overrides,
	});
	// The verdict is about the text the chunk holds, unless `overrides` say otherwise.
	if (!("shieldedHash" in overrides)) doc.shieldedHash = textHash(doc.chunk);
	k.indexer.staging.documents.set(doc.chunkId, doc);
	return doc;
}

test("a chunk the staging index holds clean is uploaded with its readers, its vector and its verdict", async () => {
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

test("changed readers under the same key replace the old ones, and the verdict stays", async () => {
	const doc = staged(1);
	staged(2);
	await copyStaged();
	staged(1, { oids: ["b2"], groups: ["crew"] });
	expect(await copyStaged()).toEqual({ copied: 1, deleted: 0 });
	expect(k.index.documents.get(doc.chunkId)).toMatchObject({
		oids: ["b2"],
		groups: ["crew"],
		vector: [1, 0.5],
		injection: false,
		shieldedHash: textHash(doc.chunk),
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

test("a chunk Prompt Shields flagged, or has not read, is never copied; one the index holds is deleted once it is flagged, from that index alone", async () => {
	const clean = staged(1);
	const flagged = staged(2, { injection: true });
	const unread = staged(3, { injection: null, shieldedHash: null });
	expect(await copyStaged()).toEqual({ copied: 1, deleted: 0 });
	expect(k.index.documents.has(clean.chunkId)).toBe(true);
	expect(k.index.documents.has(flagged.chunkId)).toBe(false);
	expect(k.index.documents.has(unread.chunkId)).toBe(false);
	// Read and found clean since: copied now.
	staged(3);
	expect(await copyStaged()).toEqual({ copied: 1, deleted: 0 });
	// Found to carry an attack since: it leaves the index, and stays staged under its verdict.
	staged(1, { injection: true });
	expect(await copyStaged()).toEqual({ copied: 0, deleted: 1 });
	expect(k.index.documents.has(clean.chunkId)).toBe(false);
	expect(k.indexer.staging.documents.has(clean.chunkId)).toBe(true);
});

test("a verdict given about other text is no verdict: the rewritten chunk is not copied, and its earlier copy leaves the one index", async () => {
	const doc = staged(1);
	staged(2);
	await copyStaged();
	// The indexer rewrote the text and the verdict of the earlier text stayed on it.
	staged(1, {
		chunk: "rewritten, unread",
		shieldedHash: textHash(doc.chunk),
	});
	expect(await copyStaged()).toEqual({ copied: 0, deleted: 1 });
	expect(k.index.documents.has(doc.chunkId)).toBe(false);
	// Read and found clean since: copied.
	staged(1, { chunk: "rewritten, unread" });
	expect(await copyStaged()).toEqual({ copied: 1, deleted: 0 });
	expect(k.index.documents.get(doc.chunkId)?.chunk).toBe("rewritten, unread");
});

test("a chunk whose verdict was withdrawn leaves the one index with the readers its earlier text had, until it is read", async () => {
	const doc = staged(1, { groups: ["crew"] });
	await copyStaged();
	// The file changed and lost a reader; Prompt Shields could not be asked about the new text.
	staged(1, {
		chunk: "changed, unread",
		groups: [],
		injection: null,
		shieldedHash: null,
	});
	expect(await copyStaged()).toEqual({ copied: 0, deleted: 1 });
	expect(k.index.documents.has(doc.chunkId)).toBe(false);
	expect(k.indexer.staging.documents.has(doc.chunkId)).toBe(true);
});

test("a changed chunk flagged, rewritten or deleted between the copy's two reads of the staging index is not copied, and its earlier copy leaves the one index", async () => {
	const flagged = staged(1, { groups: ["crew"] });
	const deleted = staged(2);
	const steady = staged(3);
	await copyStaged();
	// Each changed, and found clean by the first read.
	staged(1, { groups: [] });
	staged(2, { oids: ["b2"] });
	staged(3, { oids: ["b2"] });
	const search = k.indexer.staging.client.search.bind(k.indexer.staging.client);
	const read = spyOn(k.indexer.staging.client, "search").mockImplementation(
		(text, options) => {
			// The read by key, of the changed chunks: another run wrote in between.
			if (options?.filter) {
				staged(1, { groups: [], injection: true });
				k.indexer.staging.documents.delete(deleted.chunkId);
			}
			return search(text, options);
		},
	);
	try {
		expect(await copyStaged()).toEqual({ copied: 1, deleted: 2 });
	} finally {
		read.mockRestore();
	}
	expect(k.index.documents.has(flagged.chunkId)).toBe(false);
	expect(k.index.documents.has(deleted.chunkId)).toBe(false);
	expect(k.index.documents.get(steady.chunkId)?.oids).toEqual(["b2"]);
});

test("a file the run failed keeps the clean chunks the one index holds of it; one the staging index holds flagged, or the index holds unclean, is deleted all the same", async () => {
	staged(1);
	const failed = chunk({
		chunkId: "key-failed",
		path: "lib/failed.md",
		shieldedHash: textHash("body"),
	});
	const removed = chunk({
		chunkId: "key-removed",
		path: "lib/removed.md",
		shieldedHash: textHash("body"),
	});
	// Of the failed file too: one flagged where it is staged, one the index holds on a verdict about other text.
	const flagged = staged(2, { path: "lib/failed.md", injection: true });
	const stale = chunk({
		chunkId: "key-stale",
		path: "lib/failed.md",
		shieldedHash: textHash("other text"),
	});
	for (const doc of [failed, removed, stale, { ...flagged, injection: false }])
		k.index.documents.set(doc.chunkId, doc);
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		expect(await copyStaged({ spare: new Set(["lib/failed.md"]) })).toEqual({
			copied: 1,
			deleted: 3,
		});
		expect(String(warn.mock.calls[0]?.[0])).toContain(
			"1 chunk(s) of 1 file(s) the indexer failed (lib/failed.md) stay in the index",
		);
	} finally {
		warn.mockRestore();
	}
	expect(k.index.documents.has(failed.chunkId)).toBe(true);
	expect(k.index.documents.has(removed.chunkId)).toBe(false);
	expect(k.index.documents.has(flagged.chunkId)).toBe(false);
	expect(k.index.documents.has(stale.chunkId)).toBe(false);
});

test("a failure that names no file spares every clean chunk the staging index lacks, and says so; a chunk staged flagged still leaves", async () => {
	staged(1);
	const absent = chunk({
		chunkId: "key-absent",
		path: "lib/absent.md",
		shieldedHash: textHash("body"),
	});
	const flagged = staged(2, { injection: true });
	k.index.documents.set(absent.chunkId, absent);
	k.index.documents.set(flagged.chunkId, { ...flagged, injection: false });
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		expect(await copyStaged({ spare: "all" })).toEqual({
			copied: 1,
			deleted: 1,
		});
		expect(String(warn.mock.calls[0]?.[0])).toContain(
			"so no chunk was deleted for being absent from the staging index",
		);
	} finally {
		warn.mockRestore();
	}
	expect(k.index.documents.has(absent.chunkId)).toBe(true);
	expect(k.index.documents.has(flagged.chunkId)).toBe(false);
});

test("every chunk the one index holds flagged or unread is deleted from it, the probe's two aside", async () => {
	const clean = chunk({ chunkId: "key-clean", shieldedHash: textHash("body") });
	const flagged = chunk({ chunkId: "key-flagged", injection: true });
	const unread = chunk({ chunkId: "key-unread", injection: null });
	for (const doc of [clean, flagged, unread])
		k.index.documents.set(doc.chunkId, doc);
	expect(await withdrawUnclean()).toBe(2);
	expect([...k.index.documents.keys()].sort()).toEqual(
		[clean.chunkId, ...Object.values(PERMISSION_CANARIES)].sort(),
	);
});

test("a chunk the one index holds as clean on a verdict about other text is deleted from it: no filter on the verdict shows it", async () => {
	const clean = chunk({ chunkId: "key-clean", shieldedHash: textHash("body") });
	const stale = chunk({
		chunkId: "key-stale",
		chunk: "rewritten, unread",
		shieldedHash: textHash("body"),
	});
	for (const doc of [clean, stale]) k.index.documents.set(doc.chunkId, doc);
	expect(await withdrawUnclean()).toBe(1);
	expect(k.index.documents.has(stale.chunkId)).toBe(false);
	expect(k.index.documents.has(clean.chunkId)).toBe(true);
});
