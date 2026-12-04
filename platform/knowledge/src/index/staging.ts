import { createHash } from "node:crypto";
import { verdictStands } from "../shield/scan";
import {
	elevatedRead,
	permissionSearchClient,
	type SearchRead,
	stagingSearchClient,
} from "./client";
import { FIELD } from "./definition";
import type { ChunkDocument } from "./documents";
import { oneOf } from "./odata";
import { PERMISSION_CANARIES } from "./permissions";
import { JOB_PAGE_DEADLINE_MS, walkChunks } from "./reads";

/**
 * The staging index copied into the one index, while Azure AI Search
 * enforces the readers. The service lets an indexer over Blob Storage write
 * no document into an index that carries a permission filter, and takes the
 * same document, readers included, from the push API: so the indexer fills
 * the staging index, which carries none, and after each run that succeeded
 * the job makes the one index hold the same chunks. A chunk the staging
 * index holds and the one index does not, or holds otherwise, is merged or
 * uploaded with its vector; a chunk only the one index holds is deleted.
 * A second run finds nothing to do, and one that stopped half way is
 * finished by the next.
 *
 * Only a chunk Prompt Shields has read and found clean is copied. The job
 * scans the staging index before this (`library/load.ts`), so every chunk
 * carries its verdict there, and one that is flagged, or has none yet, is
 * not copied. A verdict counts only beside the hash of the text the chunk
 * holds now: the indexer can rewrite a chunk's text and leave the verdict
 * of its earlier text on it, and a read made before the scan's write shows
 * can still see that, so such a chunk is one with no verdict. A chunk that
 * is not copied is deleted from the one index where it is there, and stays
 * in the staging index: a flagged one under its verdict, and one with no
 * verdict — a scan that could not ask Prompt Shields withdraws it — until
 * the next load reads the staged text and copies it. Its earlier copy is
 * not left to be served meanwhile: that carries the readers of the earlier
 * text, and a reader the file has since lost would go on finding it. The
 * verdict travels with the chunk. So nothing that asks
 * the one index can be handed such a chunk, whatever filter it does or does
 * not send: the backend's own search, which filters on the verdict as well,
 * and a knowledge base asked by the Agent Service, which cannot.
 *
 * One kind of chunk the staging index lacks is not deleted: a file the
 * indexer failed in the run being copied (`spare`). A staging index filled
 * for the first time holds no chunk of such a file, and that says nothing
 * about the file: the chunks the one index holds of it, found clean, stay
 * as they are until a run reads the file. A chunk the staging index does
 * hold, flagged or unread, is deleted whichever file it is of. A staging
 * index another run is still writing is read the same way: what the read
 * does not show is not deleted for it (`spare: "all"`).
 *
 * The staging index is read twice, every chunk for the comparison and the
 * changed ones again with their vectors, and it can be written between the
 * two. A changed chunk the second read no longer finds clean, or no longer
 * finds, is not copied, and the copy the one index holds of it is deleted.
 *
 * The same rule holds before any copy ({@link withdrawUnclean}): an index
 * that was filled under the readers clause keeps a flagged chunk, since
 * every query there filters on the verdict, and so holds some when Search
 * starts to enforce.
 */

/** What a chunk is compared by and copied with, beside its key and its vector. */
const COPIED = [
	FIELD.parent,
	FIELD.documentId,
	FIELD.path,
	FIELD.library,
	FIELD.kind,
	FIELD.title,
	FIELD.summary,
	FIELD.tags,
	FIELD.chunk,
	FIELD.oids,
	FIELD.groups,
	FIELD.injection,
	FIELD.shieldedHash,
] as const satisfies readonly (keyof ChunkDocument)[];

/** Keys to a delete request, which the service caps at 1000 documents. */
const DELETE_BATCH = 1000;

/** Chunks to a request: each carries its vector, and the service caps a request's size. */
export const COPY_BATCH = 100;

/**
 * A chunk as the comparison sees it. The readers in lower case: an index
 * that carries the permission filters answers with a reader's id lowered
 * (observed behavior, not a documented contract), and a chunk that differs
 * from its copy only by that is the same chunk.
 */
function print(chunk: Pick<ChunkDocument, (typeof COPIED)[number]>): string {
	const lowered = (ids: string[] | undefined) =>
		(ids ?? []).map((id) => id.toLowerCase());
	return createHash("sha256")
		.update(
			JSON.stringify(
				COPIED.map((field) =>
					field === FIELD.oids || field === FIELD.groups
						? lowered(chunk[field])
						: (chunk[field] ?? null),
				),
			),
		)
		.digest("base64");
}

/** Whether Prompt Shields read the text the chunk holds now, and found it clean. */
function clean(
	chunk: Pick<ChunkDocument, "chunk" | "injection" | "shieldedHash">,
): boolean {
	return chunk.injection === false && verdictStands(chunk);
}

/** The probe's two chunks: the one index's own, flagged by design, of no document. */
const CANARIES: ReadonlySet<string> = new Set(
	Object.values(PERMISSION_CANARIES),
);

/** Chunks deleted from the one index by key, a request's worth at a time. */
export async function deleteServed(keys: readonly string[]): Promise<void> {
	for (let at = 0; at < keys.length; at += DELETE_BATCH)
		await permissionSearchClient().deleteDocuments(
			FIELD.key,
			keys.slice(at, at + DELETE_BATCH),
			{ throwOnAnyFailure: true },
		);
}

/**
 * Every chunk of the one index that Prompt Shields flagged or has not read
 * as its text is now, deleted, the probe's two aside; answers how many. The
 * rule is the copy's (`clean`), so every chunk is read: a verdict of clean
 * left on text rewritten since is one no filter on the verdict shows. While
 * Azure AI Search enforces the readers a knowledge base asked by the Agent
 * Service filters on no verdict, so the index may hold no such chunk at any
 * time, not only after a copy. The job's `index` step calls this as it switches the index
 * to trimming, and every scan of the one index after it. A chunk deleted
 * here that the library still holds comes back with the copy, once it has
 * been read in the staging index and found clean.
 */
export async function withdrawUnclean(): Promise<number> {
	const keys: string[] = [];
	for await (const chunk of walkChunks(
		null,
		[FIELD.chunk, FIELD.injection, FIELD.shieldedHash],
		elevatedRead(),
		JOB_PAGE_DEADLINE_MS,
	))
		if (!clean(chunk) && !CANARIES.has(chunk.chunkId)) keys.push(chunk.chunkId);
	await deleteServed(keys);
	return keys.length;
}

export interface CopyOptions {
	/**
	 * The files the indexer failed in the run this copy follows, by blob
	 * name: the chunks the one index holds of them, clean, are not deleted
	 * for being absent from the staging index. `"all"` when a failure named
	 * no file, or when the staging index was still being written as it was
	 * read: which chunks it lacks for good is unknown, so nothing is deleted
	 * for being absent.
	 */
	spare?: ReadonlySet<string> | "all";
}

export async function copyStaged(options: CopyOptions = {}): Promise<{
	copied: number;
	deleted: number;
}> {
	const { spare } = options;
	const staging: SearchRead = { client: stagingSearchClient(), options: {} };
	/** What the one index holds and the staging index has not shown clean: the print, and what sparing a chunk is decided by. */
	const held = new Map<
		string,
		{ print: string; path: string; clean: boolean }
	>();
	// The probe's two chunks are the one index's own.
	for await (const chunk of walkChunks(
		null,
		COPIED,
		elevatedRead(),
		JOB_PAGE_DEADLINE_MS,
	))
		if (!CANARIES.has(chunk.chunkId))
			held.set(chunk.chunkId, {
				print: print(chunk),
				path: chunk.path,
				clean: clean(chunk),
			});
	const changed: string[] = [];
	/** Changed, and held by the one index as it was: deleted from it unless the read below still finds the chunk clean. */
	const replaced = new Set<string>();
	/** Staged, and flagged or unread: deleted from the one index whatever is spared. */
	const withheld = new Set<string>();
	for await (const chunk of walkChunks(
		null,
		COPIED,
		staging,
		JOB_PAGE_DEADLINE_MS,
	)) {
		// Flagged, or its text as it is now not read yet: not copied, and left
		// in `held`, so deleted from the one index where it is there.
		if (!clean(chunk)) {
			if (held.has(chunk.chunkId)) withheld.add(chunk.chunkId);
			continue;
		}
		if (held.get(chunk.chunkId)?.print !== print(chunk)) {
			changed.push(chunk.chunkId);
			if (held.has(chunk.chunkId)) replaced.add(chunk.chunkId);
		}
		held.delete(chunk.chunkId);
	}
	let copied = 0;
	for (let at = 0; at < changed.length; at += COPY_BATCH) {
		const batch: ChunkDocument[] = [];
		// Flagged, rewritten or deleted since the walk above: not copied, and
		// left in `replaced`, so the copy the one index holds is deleted.
		for await (const chunk of walkChunks(
			oneOf(FIELD.key, changed.slice(at, at + COPY_BATCH)),
			[...COPIED, FIELD.vector],
			staging,
			JOB_PAGE_DEADLINE_MS,
		))
			if (clean(chunk)) {
				batch.push(chunk);
				replaced.delete(chunk.chunkId);
			}
		if (batch.length)
			await permissionSearchClient().mergeOrUploadDocuments(batch, {
				throwOnAnyFailure: true,
			});
		copied += batch.length;
	}
	// From the one index alone: a chunk that was not copied stays in the
	// staging index, a flagged one kept from the next copy by its verdict.
	const gone: string[] = [...replaced];
	const spared = new Set<string>();
	let sparedChunks = 0;
	for (const [key, chunk] of held) {
		// Spared: absent from the staging index, clean as the one index holds
		// it, and of a file the run failed, or of any file when a failure
		// named none.
		if (
			!withheld.has(key) &&
			chunk.clean &&
			(spare === "all" || spare?.has(chunk.path))
		) {
			spared.add(chunk.path);
			sparedChunks++;
		} else gone.push(key);
	}
	await deleteServed(gone);
	if (sparedChunks > 0)
		console.warn(
			spare === "all"
				? `[index] the indexer's run failed an item that names no file, or the staging index was still being written, so no chunk was deleted for being absent from the staging index: ${sparedChunks} chunk(s) of ${spared.size} file(s) stay in the index as it held them, until a run with no such failure is copied`
				: `[index] ${sparedChunks} chunk(s) of ${spared.size} file(s) the indexer failed (${[...spared].join(", ")}) stay in the index as it held them, until a run reads the file`,
		);
	return { copied, deleted: gone.length };
}
