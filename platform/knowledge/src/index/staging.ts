import { createHash } from "node:crypto";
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
import { deleteChunks } from "./writes";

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
 * `injection` and `shieldedHash` are not copied: they are the job's own,
 * written on the one index, and a merge leaves them as they are, so a chunk
 * new to the index has no verdict and is unserved until Prompt Shields has
 * read it, and one whose text changed under its key is read again.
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
] as const satisfies readonly (keyof ChunkDocument)[];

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
		if (held.get(chunk.chunkId) !== print(chunk)) changed.push(chunk.chunkId);
		held.delete(chunk.chunkId);
	}
	for (let at = 0; at < changed.length; at += COPY_BATCH) {
		const batch: ChunkDocument[] = [];
		for await (const chunk of walkChunks(
			oneOf(FIELD.key, changed.slice(at, at + COPY_BATCH)),
			[...COPIED, FIELD.vector],
			staging,
		))
			batch.push(chunk);
		// A chunk the indexer deleted since the walk is not there to copy.
		if (batch.length)
			await permissionSearchClient().mergeOrUploadDocuments(batch, {
				throwOnAnyFailure: true,
			});
	}
	return {
		copied: changed.length,
		deleted: await deleteChunks([...held.keys()]),
	};
}
