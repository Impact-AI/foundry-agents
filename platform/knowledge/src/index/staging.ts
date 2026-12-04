import { createHash } from "node:crypto";
import { textHash } from "../shield/scan";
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
import { walkChunks } from "./reads";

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
	return (
		chunk.injection === false &&
		chunk.shieldedHash === textHash(chunk.chunk ?? "")
	);
}

export async function copyStaged(): Promise<{
	copied: number;
	deleted: number;
}> {
	const staging: SearchRead = { client: stagingSearchClient(), options: {} };
	const held = new Map<string, string>();
	for await (const chunk of walkChunks(null, COPIED, elevatedRead()))
		held.set(chunk.chunkId, print(chunk));
	// The probe's two chunks are the one index's own.
	for (const canary of Object.values(PERMISSION_CANARIES)) held.delete(canary);
	const changed: string[] = [];
	for await (const chunk of walkChunks(null, COPIED, staging)) {
		// Flagged, or its text as it is now not read yet: not copied, and left
		// in `held`, so deleted from the one index where it is there.
		if (!clean(chunk)) continue;
		if (held.get(chunk.chunkId) !== print(chunk)) changed.push(chunk.chunkId);
		held.delete(chunk.chunkId);
	}
	for (let at = 0; at < changed.length; at += COPY_BATCH) {
		const batch: ChunkDocument[] = [];
		// Flagged or rewritten since the walk above: not copied; the next copy deletes it.
		for await (const chunk of walkChunks(
			oneOf(FIELD.key, changed.slice(at, at + COPY_BATCH)),
			[...COPIED, FIELD.vector],
			staging,
		))
			if (clean(chunk)) batch.push(chunk);
		// A chunk the indexer deleted since the walk is not there to copy.
		if (batch.length)
			await permissionSearchClient().mergeOrUploadDocuments(batch, {
				throwOnAnyFailure: true,
			});
	}
	// From the one index alone: a chunk that was not copied stays in the
	// staging index, a flagged one kept from the next copy by its verdict.
	const gone = [...held.keys()];
	for (let at = 0; at < gone.length; at += DELETE_BATCH)
		await permissionSearchClient().deleteDocuments(
			FIELD.key,
			gone.slice(at, at + DELETE_BATCH),
			{ throwOnAnyFailure: true },
		);
	return { copied: changed.length, deleted: gone.length };
}
