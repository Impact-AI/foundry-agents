import type { SearchIndex } from "@azure/search-documents";
import { configTtlMs, isConflict, isNotFound } from "@platform/config";
import { searchTrims, settledAccessSettings } from "../config/access";
import { knowledgeSettings } from "../config/knowledge";
import {
	permissionIndexWriter,
	permissionSearchClient,
	searchClient,
	searchIndexClient,
	searchIndexerClient,
	stagingSearchClient,
} from "../index/client";
import {
	chunkIndexDefinition,
	FIELD,
	stagingIndexDefinition,
	stagingIndexName,
} from "../index/definition";
import type { ChunkDocument } from "../index/documents";
import {
	type IndexTrimming,
	PERMISSION_CANARY_READERS,
	probeTrimming,
	TRIMMING_PROBE_TTL_MS,
} from "../index/permissions";
import { copyStaged, withdrawUnclean } from "../index/staging";
import {
	knowledgeBaseDefinition,
	knowledgeSourceDefinition,
	retiredKnowledgeBaseNames,
} from "../knowledge-base/definition";
import { textHash } from "../shield/scan";
import {
	dataSourceDefinition,
	indexerDefinition,
	pipelineNames,
	skillsetDefinition,
} from "./definitions";

/**
 * The job's `index` step: the index, the data source, the skillset and the
 * indexer, made or brought up to date, in the order each names the last.
 *
 * An index keyed on another field, or whose vector field is not stored, is
 * one this definition cannot update in place — the service refuses to change
 * a key, and a field's `stored` is set once — and it is a projection of the
 * library, nothing more, so it is deleted and made again, and the indexer
 * reset so its next run reads every blob rather than only those changed since
 * a run that filled the index just deleted. The knowledge base and source
 * over the index are deleted first, since the service will not delete an
 * index a source names. That run is the caller's: the
 * job's `index` step refills a rebuilt index at once (`refillIndex`).
 *
 * Who enforces a document's readers is part of the definition
 * (`access.enforcedBy`). While Search's permissions do, the index is
 * written with its two readers fields marked as permission filters and the
 * option enabled, in place: the service adds the marks to fields that
 * already hold their values. The step then
 * writes the probe's two chunks and waits until the index answers as a
 * trimmed one, and fails if it never does. While they do not, an index
 * still trimming from an earlier setting stops, once every replica has had
 * time to read the setting and go back to its own readers clause
 * (`permissions` below).
 *
 * The service lets an indexer over Blob Storage write nothing into an index
 * that carries a permission filter. So while Search's permissions enforce,
 * the skillset and the indexer are pointed at a staging index of the same
 * shape and no filter, made here, and every run's chunks are copied from it
 * into the one index (`index/staging.ts`). A staging index that holds
 * nothing is one just made, or one whose first fill never ran: the indexer
 * is reset to read every blob into it, and that run is the caller's too
 * (`staged`). Until it has succeeded the one index keeps what it held,
 * less every chunk Prompt Shields flagged or has not read: under the
 * readers clause the index keeps those, since every query there filters on
 * the verdict, and a knowledge base asked by the Agent Service filters on
 * none, so the step deletes them as it switches the index to trimming
 * (`withdrawUnclean`), and again at every run. The probe's two chunks are
 * flagged by design and stay: one is open to nobody, and the other holds
 * no text, no vector and no document, so no query matches it.
 *
 * A one index that holds nothing but the probe's chunks beside a staging
 * index that holds some was deleted and has just been made again: the step
 * copies the staging index into it there and then, so it is not left empty
 * until the next load.
 * Back under the readers clause the indexer is pointed at the one index
 * again, which holds every chunk under the key the indexer gave it, and the
 * staging index is deleted.
 */
export interface EnsureOptions {
	/** How long a probe waits between looks, and how many it takes, for the index to show a change of its option. */
	settleMs?: number;
	/** How long replicas are given to read a changed `access` document before trimming is switched off; absent: the settings memo's life and the probe's. */
	replicasMs?: number;
}

export async function ensurePipeline(options: EnsureOptions = {}): Promise<{
	names: ReturnType<typeof pipelineNames>;
	rebuilt: boolean;
	/** The staging index holds nothing and the indexer was reset to fill it: the caller runs it. */
	staged: boolean;
	/** What this run did to Search's trimming of the index; null when it was and stays off. */
	permissions: "enabled" | "disabled" | null;
}> {
	const names = pipelineNames();
	const indexes = searchIndexClient();
	const indexers = searchIndexerClient();
	const { indexer: settings } = await knowledgeSettings();

	const rebuilt = await dropIncompatibleIndex(names.index);
	// After a rebuild the index was just deleted, so a conflict on its PUT can
	// only be the lost-response retry below: the first PUT made it.
	const definition = await chunkIndexDefinition();
	let permissions: "enabled" | "disabled" | null = null;
	const trims = searchTrims(await settledAccessSettings());
	let staged = false;
	if (trims) {
		await enablePermissions(definition, options);
		permissions = "enabled";
		// What the index kept under the readers clause and may not hold now.
		const withdrawn = await withdrawUnclean();
		if (withdrawn > 0)
			console.warn(
				`[index] ${withdrawn} chunk(s) Prompt Shields flagged or has not read deleted from "${definition.name}": while Azure AI Search enforces the readers the index holds only chunks found clean`,
			);
		await applied(indexes.createOrUpdateIndex(await stagingIndexDefinition()));
		staged = (await stagingSearchClient().getDocumentsCount()) === 0;
		// The one index made again beside a staging index that was kept.
		if (
			!staged &&
			(await permissionSearchClient().getDocumentsCount()) <= PROBE_CHUNKS
		) {
			const { copied } = await copyStaged();
			console.warn(
				`[index] "${definition.name}" held no chunk and the staging index holds some: ${copied} chunk(s) copied into it`,
			);
		}
	} else {
		// Before the write: the write itself ends the trimming (below).
		const left = !rebuilt && (await awaitReplicas(definition, options));
		await applied(indexes.createOrUpdateIndex(definition));
		if (left) {
			await disableLeftPermissions(definition);
			permissions = "disabled";
		}
	}
	await applied(
		indexers.createOrUpdateDataSourceConnection(dataSourceDefinition()),
	);
	const target = trims ? stagingIndexName() : names.index;
	await applied(
		indexers.createOrUpdateSkillset(await skillsetDefinition(settings, target)),
	);
	await applied(
		indexers.createOrUpdateIndexer(indexerDefinition(settings, target)),
	);
	if (rebuilt || staged) await indexers.resetIndexer(names.indexer);
	// Once nothing names it: it holds every chunk's readers, and nothing reads it.
	if (!trims) await indexes.deleteIndex(stagingIndexName());
	return { names, rebuilt, staged, permissions };
}

/** How many chunks the index holds when it holds the probe's alone. */
const PROBE_CHUNKS = Object.keys(PERMISSION_CANARY_READERS).length;

/** Looks the probe takes for the index to answer as trimmed after its option changed. */
const SETTLE_LOOKS = 15;

/**
 * The index with Search's permission filters, shown to trim. A refusal of
 * the marks on an index that exists is the service saying its fields cannot
 * take them in place; the index is a projection of the library, so the way
 * on is to delete it and run the step again, which makes it with them and
 * fills it: from the blobs through a staging index just made, or from a
 * staging index that already holds the chunks. That is said, not done
 * here: a refusal for any other reason must not cost an index.
 */
async function enablePermissions(
	definition: SearchIndex,
	options: EnsureOptions,
): Promise<void> {
	try {
		await applied(permissionIndexWriter()(definition, "enabled"));
	} catch (err) {
		throw new Error(
			`the index "${definition.name}" was not given Search's permission filters (access.enforcedBy is searchPermissions): ${err instanceof Error ? err.message : String(err)}. If the service refuses to mark the fields of an existing index, delete the index and run this step again: it is made with them and filled again.`,
			{ cause: err },
		);
	}
	const hash = textHash("");
	await permissionSearchClient().mergeOrUploadDocuments(
		Object.entries(PERMISSION_CANARY_READERS).map(
			([chunkId, readers]) =>
				({
					chunkId,
					oids: [...readers.oids],
					groups: [...readers.groups],
					chunk: "",
					// Flagged and of no document: no search serves it, and the shield has nothing to read in it.
					injection: true,
					shieldedHash: hash,
				}) as Partial<ChunkDocument> as ChunkDocument,
		),
		// Both or neither: the open chunk alone would read as a trimmed index.
		{ throwOnAnyFailure: true },
	);
	const settleMs = options.settleMs ?? 2_000;
	for (let look = 0; look < SETTLE_LOOKS; look++) {
		if ((await probeTrimming()) === "trimmed") return;
		await new Promise((r) => setTimeout(r, settleMs));
	}
	throw new Error(
		`the index "${definition.name}" carries Search's permission filters and does not trim by them: a query with nobody's token still returns a chunk nobody may read. Every search is refused (index_untrimmed) until it does.`,
	);
}

/**
 * An index still trimming while the setting no longer asks for it: every
 * search under the readers clause would be answered from the documents open
 * to everyone alone, and the indexer cannot write a field that carries a
 * permission filter, so the trimming has to end. Not at once: a replica
 * that has not read the changed setting yet still sends no readers clause,
 * and an index that stopped trimming under it would answer with every
 * document. So the step waits out the settings memo and the probe before
 * it writes the index at all, since the plain write that follows is what
 * ends the trimming: the SDK's service version carries no permission
 * filter, and the service answers its write of an index by clearing the
 * marks and the option (observed behavior, not a documented contract).
 * Answers whether the index was seen trimming.
 */
async function awaitReplicas(
	definition: SearchIndex,
	options: EnsureOptions,
): Promise<boolean> {
	// One look. A look that fails does not say the index is not trimming, and
	// the write follows either way, so it is waited for as if it were: on a
	// first deploy the job's own role on the index may not have applied yet,
	// which costs that run the wait and nothing else. An index that is not
	// there trims nothing.
	let trimming: IndexTrimming | null = null;
	try {
		trimming = await probeTrimming(searchClient());
	} catch (err) {
		if (isNotFound(err)) return false;
	}
	if (trimming && trimming !== "trimmed") return false;
	const wait = options.replicasMs ?? configTtlMs() + TRIMMING_PROBE_TTL_MS;
	console.warn(
		trimming
			? `[index] "${definition.name}" still trims by Search's permissions and access.enforcedBy no longer asks for them: ending the trimming in ${Math.round(wait / 1000)}s, once every replica has read the setting`
			: `[index] "${definition.name}" did not say whether it still trims by Search's permissions, and the write that follows ends any trimming: writing it in ${Math.round(wait / 1000)}s, once every replica has read the setting`,
	);
	await new Promise((r) => setTimeout(r, wait));
	return trimming === "trimmed";
}

/**
 * After the plain write of an index that was trimming: where the service
 * kept the filters through it, they are taken off on the version that
 * carries them, marks and option both, so the indexer can write the two
 * readers fields again.
 */
async function disableLeftPermissions(definition: SearchIndex): Promise<void> {
	const trimming = await probeTrimming(searchClient()).catch(() => null);
	if (trimming === "trimmed")
		await applied(permissionIndexWriter()(definition, "disabled"));
}

/**
 * A 409 on one of these unconditional PUTs is the write already applied: the
 * HTTP pipeline retries a PUT whose response was lost, and the service refuses
 * the retry as a conflicting update of the first. Anything else is the error
 * it says it is. The knowledge base's writes, unconditional PUTs too, read
 * their 409s the same way.
 */
export async function applied(write: Promise<unknown>): Promise<void> {
	try {
		await write;
	} catch (err) {
		if (!isConflict(err)) throw err;
	}
}

async function dropIncompatibleIndex(name: string): Promise<boolean> {
	const indexes = searchIndexClient();
	let fields: SearchIndex["fields"];
	try {
		fields = (await indexes.getIndex(name)).fields;
	} catch (err) {
		if (isNotFound(err)) return false;
		throw err;
	}
	const key = fields.find((f) => "key" in f && f.key)?.name;
	const vector = fields.find((f) => f.name === FIELD.vector);
	// The shield's merge erases a vector the index does not store.
	const unstored = !!vector && "stored" in vector && vector.stored === false;
	if (key === FIELD.key && !unstored) return false;
	console.warn(
		key === FIELD.key
			? `[index] "${name}" does not store "${FIELD.vector}", so every merge erases a chunk's vector: deleting it, to be made again and filled by the indexer`
			: `[index] "${name}" is keyed on "${key}", not "${FIELD.key}": deleting it, to be made again and filled by the indexer`,
	);
	await releaseKnowledgeSource();
	await indexes.deleteIndex(name);
	return true;
}

/**
 * The service refuses to delete an index a knowledge source names, and a
 * source a knowledge base names, so the template's bases and its source go
 * first; the same step's `ensureKnowledgeBase` makes them again over the new
 * index when the knowledge base is the engine. The SDK's deletes answer one
 * already gone as done.
 */
async function releaseKnowledgeSource(): Promise<void> {
	const indexes = searchIndexClient();
	for (const base of [
		knowledgeBaseDefinition().name,
		...retiredKnowledgeBaseNames(),
	])
		await indexes.deleteKnowledgeBase(base);
	await indexes.deleteKnowledgeSource(knowledgeSourceDefinition().name);
}
