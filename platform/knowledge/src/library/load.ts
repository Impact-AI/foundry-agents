import {
	type BlobEntry,
	deleteBlob,
	describeBlob,
	listBlobs,
} from "@platform/storage";
import {
	type AccessSettings,
	defaultDocumentAccess,
	searchTrims,
	settledAccessSettings,
} from "../config/access";
import { stagingSearchClient } from "../index/client";
import { FIELD } from "../index/definition";
import { equals } from "../index/odata";
import { jobRead } from "../index/permissions";
import { JOB_PAGE_DEADLINE_MS, walkChunks } from "../index/reads";
import { copyStaged, deleteServed, withdrawUnclean } from "../index/staging";
import { deleteChunks } from "../index/writes";
import {
	type IndexerRun,
	type RunOptions,
	runIndexer,
	settleIndex,
} from "../pipeline/run";
import { type ShieldReport, shieldChunks, verdictStands } from "../shield/scan";
import { GLOBAL_ACCESS_GROUP } from "../types";
import {
	CATALOG_MANIFEST_NAME,
	type Catalog,
	describeFile,
	parseCatalog,
} from "./catalog";
import { formatOf } from "./formats";
import { ManifestError, unmatchedPaths } from "./manifest";
import { FrontMatterError } from "./markdown";
import {
	documentIdOf,
	encodeMetadata,
	MetadataTooLargeError,
} from "./metadata";
import {
	ACCESS_MANIFEST_NAME,
	type AccessManifest,
	manifestAccessFor,
	parseAccessManifest,
} from "./readers";
import { readText } from "./text";

/**
 * A library, loaded: every file under `<name>/` in the library container
 * described in its blob's metadata — who may read it, from `access.json`;
 * what it is, from its front matter or `catalog.json` — then the indexer run
 * and waited for, and the index until a search sees what the run wrote,
 * then the chunks of every file the library no longer holds
 * deleted, then Prompt Shields asked about every chunk in the index whose
 * text it has not read. The indexer is one over the whole container and
 * reads what it decides has changed, so a run started for one library can
 * rewrite another's chunks. Whether a rewritten chunk keeps the verdict the
 * job wrote on it is the service's behaviour and is assumed neither way:
 * the scan walks every chunk and reads again any whose verdict is missing
 * or was given about other text, so a kept verdict is never served over
 * text it was not about, and a dropped one does not wait for somebody to
 * run the `shield` step by hand. The scan follows every run that may have
 * written, the ones that fail the load included: a run that stopped short
 * still rewrote what it reached. Prompt Shields failing on this library's
 * chunks fails the load; failing on another library's withdraws those
 * chunks' verdicts, so they are unserved, and is reported.
 *
 * `access.json` is held to the files: an entry that names a path, not a
 * pattern, and matches no file fails the load before anything is
 * described. A path mistyped by a letter or a case would otherwise leave
 * the file it meant with the readers of a file nobody named.
 *
 * A run the service did not call a success fails the load, whichever
 * files its failures name: a file that fails does not end a run, so a run
 * that ended otherwise stopped for a reason of its own, and what it never
 * reached is unknown and may be this library's files. A run that succeeded
 * and names a failed file of another library is that library's to hear
 * about, and is logged.
 *
 * A file that cannot be described, and a file the indexer failed, are
 * reported by name and fail the load; the files that could be are loaded
 * all the same. A load in which anything failed prunes nothing: a listing
 * or a run that went wrong must never be what empties a library. The copy
 * is not the prune: while Azure AI Search enforces the readers it follows
 * every run that succeeded, a run with a failed file included, and deletes
 * from the one index what the staging index does not hold clean. It is
 * held to the same rule for the files the run failed: a staging index
 * filled for the first time holds no chunk of such a file, so the copy is
 * told the run's failures and leaves the chunks the one index holds of
 * those files, and when a failure names no file it deletes nothing for
 * being absent from the staging index (`index/staging.ts`). The copy
 * follows a scan of the staging index that failed, too: it takes only a
 * chunk whose verdict is about the text it holds, so every chunk the scan
 * did not reach that changed is out of the one index until a load reads
 * it, and every other change — a file's readers, most of all — is not
 * kept waiting on Prompt Shields.
 */

export type FileStatus = "described" | "unchanged" | "skipped" | "failed";

export interface FileResult {
	/** The blob's name, `<library>/<path>`. */
	path: string;
	status: FileStatus;
	detail?: string;
}

export interface LibraryLoad {
	results: FileResult[];
	described: number;
	unchanged: number;
	skipped: number;
	failed: number;
	/** Files the indexer's run read, across the container. */
	indexed: number;
	/** Chunks deleted because their file is no longer in the library. */
	pruned: number;
	/**
	 * Files this load described, found unchanged or described and the
	 * indexer then failed, whose readers stop short of everybody while access
	 * control is off:
	 * the readers are on the blob and on every chunk, and nothing holds a
	 * search or a reader to them until `access.enforceAccessControl` is on.
	 */
	unenforced: number;
	shield: ShieldReport;
}

export interface LoadOptions extends RunOptions {
	onFile?: (result: FileResult) => void;
}

/**
 * What starts the line a load says when it records readers that nothing
 * enforces, in capitals so it stands out in the job's log; the ingest
 * scripts look for it there and repeat the line (ingest.test.ts holds their
 * copy to this one). The load itself goes on: in a demo the open library is
 * the intent.
 */
export const UNENFORCED_READERS = "WARNING: READERS NOT ENFORCED";

/** The manifests are read, never indexed: a library's own description of itself. */
const MANIFESTS = new Set([ACCESS_MANIFEST_NAME, CATALOG_MANIFEST_NAME]);

async function readManifest<M>(
	name: string,
	parse: (text: string, path: string) => M,
): Promise<M | null> {
	const read = await readText(name);
	if (read.kind === "absent") return null;
	if (read.kind === "too-large")
		throw new Error(`${name}: ${read.bytes} bytes is too large for a manifest`);
	return parse(read.text, name);
}

function sameMetadata(a: Record<string, string>, b: Record<string, string>) {
	const keys = Object.keys(a);
	return (
		keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k])
	);
}

interface Context {
	library: string;
	access: AccessManifest | null;
	catalog: Catalog | null;
	settings: AccessSettings;
}

/** One blob described in its metadata, or the reason it was not. */
async function describe(blob: BlobEntry, ctx: Context): Promise<FileResult> {
	const relPath = blob.name.slice(ctx.library.length + 1);
	const format = formatOf(relPath);
	if (!format)
		return {
			path: blob.name,
			status: "skipped",
			detail: "not a format a library takes",
		};
	let markdown: string | null = null;
	if (format.markdown) {
		const read = await readText(blob.name);
		if (read.kind === "too-large")
			return {
				path: blob.name,
				status: "failed",
				detail: `${read.bytes} bytes is too large to read its front matter`,
			};
		markdown = read.kind === "text" ? read.text : "";
	}
	try {
		const { title, summary, tags } = describeFile(
			relPath,
			ctx.catalog,
			markdown,
		);
		const metadata = encodeMetadata({
			id: documentIdOf(blob.name),
			path: blob.name,
			library: ctx.library,
			kind: format.kind,
			title,
			summary,
			tags,
			readers:
				manifestAccessFor(ctx.access, relPath) ??
				defaultDocumentAccess(ctx.settings),
		});
		const retype = blob.contentType !== format.contentType;
		if (!retype && sameMetadata(metadata, blob.metadata))
			return { path: blob.name, status: "unchanged" };
		await describeBlob(blob, {
			...(retype ? { contentType: format.contentType } : {}),
			metadata,
		});
		return { path: blob.name, status: "described" };
	} catch (err) {
		// The author's mistakes, said against the file; anything else is the
		// store's, and stops the load.
		if (err instanceof FrontMatterError || err instanceof MetadataTooLargeError)
			return { path: blob.name, status: "failed", detail: err.message };
		throw err;
	}
}

/**
 * The chunks of `library`, by key, with their file. While the indexer fills
 * a staging index, that one's as well: it holds chunks the one index does
 * not — flagged, not read yet, or of a run that was never copied — and one
 * left there is copied into the one index by a later load of any library.
 */
async function libraryChunks(library: string): Promise<Map<string, string>> {
	const reads = [
		await jobRead(),
		...(searchTrims(await settledAccessSettings())
			? [{ client: stagingSearchClient(), options: {} }]
			: []),
	];
	const paths = new Map<string, string>();
	for (const read of reads)
		for await (const chunk of walkChunks(
			equals(FIELD.library, library),
			[FIELD.path],
			read,
			JOB_PAGE_DEADLINE_MS,
		))
			paths.set(chunk.chunkId, chunk.path);
	return paths;
}

/** The chunks of `library` whose file is not among `kept`, deleted. */
async function prune(library: string, kept: ReadonlySet<string>) {
	const gone: string[] = [];
	for (const [chunkId, path] of await libraryChunks(library))
		if (!kept.has(path)) gone.push(chunkId);
	return deleteChunks(gone);
}

export async function loadLibrary(
	library: string,
	options: LoadOptions = {},
): Promise<LibraryLoad> {
	const prefix = `${library}/`;
	const blobs: BlobEntry[] = [];
	for await (const blob of listBlobs(prefix)) blobs.push(blob);
	if (blobs.length === 0)
		throw new Error(
			`nothing is uploaded under ${prefix} in the library container`,
		);

	const ctx: Context = {
		library,
		access: await readManifest(
			`${prefix}${ACCESS_MANIFEST_NAME}`,
			parseAccessManifest,
		),
		catalog: await readManifest(
			`${prefix}${CATALOG_MANIFEST_NAME}`,
			parseCatalog,
		),
		settings: await settledAccessSettings(),
	};

	const files = new Set(
		blobs
			.map((blob) => blob.name.slice(prefix.length))
			.filter((relPath) => !MANIFESTS.has(relPath)),
	);
	const unmatched = unmatchedPaths(ctx.access, files);
	if (unmatched.length)
		throw new ManifestError(
			`${prefix}${ACCESS_MANIFEST_NAME}`,
			`${unmatched.map((p) => `"${p}"`).join(", ")} ${unmatched.length === 1 ? "names" : "name"} no file in the library; a path is matched exactly, case included`,
		);

	const results: FileResult[] = [];
	for (const blob of blobs) {
		if (MANIFESTS.has(blob.name.slice(prefix.length))) continue;
		const result = await describe(blob, ctx);
		results.push(result);
		options.onFile?.(result);
	}

	// A file whose own description failed carries none of this load's readers; one the indexer fails below does.
	const undescribed = new Set(
		results.filter((r) => r.status === "failed").map((r) => r.path),
	);
	const run = await runAndScan(library, options);
	const failedHere = new Map(
		run.failures
			.filter((f) => f.path.startsWith(prefix))
			.map((f) => [f.path, f.message]),
	);
	for (const failure of run.failures)
		if (!failure.path.startsWith(prefix))
			console.warn(
				`[library] the indexer failed ${failure.path}: ${failure.message}`,
			);
	for (const result of results) {
		const message = failedHere.get(result.path);
		if (message && result.status !== "failed") {
			result.status = "failed";
			result.detail = `the indexer: ${message}`;
			options.onFile?.(result);
		}
	}

	const count = (status: FileStatus) =>
		results.filter((r) => r.status === status).length;
	const failed = count("failed");
	const kept = new Set(
		results.filter((r) => r.status !== "skipped").map((r) => r.path),
	);
	const pruned = failed === 0 ? await prune(library, kept) : 0;
	// A file the indexer failed is counted: its blob carries the readers, and
	// an earlier version's chunks stay findable, since no prune runs past a
	// failure. One whose description failed carries none of them.
	const unenforced = ctx.settings.enforceAccessControl
		? 0
		: [...kept].filter(
				(path) =>
					!undescribed.has(path) && restricted(path.slice(prefix.length), ctx),
			).length;
	if (unenforced > 0)
		console.warn(
			`[library] ${UNENFORCED_READERS}: ${unenforced} file(s) under ${prefix} name readers short of everybody, and access control is off: every signed-in person can find and read them until access.enforceAccessControl is on`,
		);
	return {
		results,
		described: count("described"),
		unchanged: count("unchanged"),
		skipped: count("skipped"),
		failed,
		indexed: run.itemCount,
		pruned,
		unenforced,
		shield: withStaged(run.staged, await scanServed(library)),
	};
}

/**
 * The one index's scan. While Azure AI Search enforces the readers, a chunk
 * it flags is deleted from that index, as the copy deletes one the staging
 * index holds flagged: a knowledge base asked by the Agent Service sends no
 * filter on the verdict, so a flagged chunk the index holds is one it hands
 * over. The copy writes a chunk with the verdict of its text, so this scan
 * reads only what no copy has written: what the index held before Search
 * enforced, while no run has succeeded and been copied over it. The staging
 * index is left as it is: what it holds under that key is its own scan's.
 *
 * What the scan flagged is deleted by key, since a search shows the verdict
 * it just wrote only a moment later; then every chunk the index shows as
 * flagged or unread is (`withdrawUnclean`): one whose verdict this scan
 * withdrew, and one an earlier scan flagged and did not get to delete. A
 * scan that throws leaves chunks unread, so they are withdrawn all the same,
 * and the scan's error is the one thrown.
 */
async function scanServed(library?: string): Promise<ShieldReport> {
	const trims = searchTrims(await settledAccessSettings());
	let scanned = false;
	try {
		const report = await shieldChunks(null, library ? { library } : {});
		if (trims) await deleteServed(report.flagged.map((chunk) => chunk.chunkId));
		scanned = true;
		return report;
	} finally {
		if (trims)
			await withdrawUnclean().catch((err) => {
				if (scanned) throw err;
				console.warn(
					`[library] the chunks the failed scan left flagged or unread could not be deleted from the index: ${err instanceof Error ? err.message : String(err)}`,
				);
			});
	}
}

/** One report of a load's two scans: the staging index's, where Search enforces the readers, and the one index's. */
function withStaged(
	staged: ShieldReport | null,
	served: ShieldReport,
): ShieldReport {
	return staged
		? {
				scanned: staged.scanned + served.scanned,
				flagged: [...staged.flagged, ...served.flagged],
				withheld: staged.withheld + served.withheld,
			}
		: served;
}

/** Whether a file's readers, as the load records them, leave anybody out. */
function restricted(relPath: string, ctx: Context): boolean {
	const readers =
		manifestAccessFor(ctx.access, relPath) ??
		defaultDocumentAccess(ctx.settings);
	return !readers.groups.includes(GLOBAL_ACCESS_GROUP);
}

/** Reads of the staging index the copy waits through for the scan's verdicts to show. */
const VERDICT_READS = 20;

/**
 * The scan merged its verdicts into the staging index, and a search shows a
 * write a moment after it is made. The copy reads by search and takes only
 * chunks whose verdict it sees, so it waits until the index shows a verdict
 * about the text it holds on every chunk but the ones the scan left unread:
 * a chunk the indexer rewrote shows the verdict of its earlier text until
 * the scan's write does. Past the wait it goes on:
 * a chunk whose verdict is not shown yet is out of the one index until the
 * next load copies it. A scan that failed (`null`) says nothing of how many
 * it left unread, so the verdicts it wrote before it failed are given one
 * wait to show.
 */
async function verdictsShown(
	read: Parameters<typeof walkChunks>[2],
	scan: ShieldReport | null,
	options: RunOptions,
): Promise<void> {
	const waitMs = options.settleMs ?? Math.min(options.pollMs ?? 5_000, 2_000);
	if (!scan) {
		await new Promise((resolve) => setTimeout(resolve, waitMs));
		return;
	}
	if (scan.scanned === 0) return;
	for (let reads = 0; reads < VERDICT_READS; reads++) {
		let unread = 0;
		for await (const chunk of walkChunks(
			null,
			[FIELD.chunk, FIELD.injection, FIELD.shieldedHash],
			read,
			JOB_PAGE_DEADLINE_MS,
		))
			if (!verdictStands(chunk)) unread++;
		if (unread <= scan.withheld) return;
		await new Promise((resolve) => setTimeout(resolve, waitMs));
	}
	console.warn(
		"[library] the staging index does not show every verdict of the scan yet: the chunks without one are out of the index until the next load copies them",
	);
}

/**
 * The indexer's run, waited for until a search sees what it wrote, and the
 * scan a run that did not succeed still owes. While Azure AI Search
 * enforces the readers the run wrote the staging index, and what it wrote
 * is copied into the one index here (`index/staging.ts`): after the scan
 * of the staging index, and after one that failed as well, which fails the
 * load once the copy is made.
 * An index whose count does not settle within the indexer's wait is a
 * warning: the load goes on, and the scan reads what a search sees then;
 * the copy of a staging index that did not settle deletes no chunk for
 * being absent from it.
 * A run that ends in failure, or whose wait throws, may have rewritten
 * chunks before it stopped, and the scan at the end of a clean load is
 * never reached then: so the index is scanned here before the failure is
 * thrown. The run's failure is the one reported; a scan that fails beside
 * it is named in the same message.
 */
async function runAndScan(
	library: string | undefined,
	options: RunOptions,
): Promise<IndexerRun & { staged: ShieldReport | null }> {
	let run: IndexerRun | null = null;
	let failure: Error | null = null;
	/** What Prompt Shields read in the staging index, while there is one. */
	let staged: ShieldReport | null = null;
	try {
		run = await runIndexer(options);
		if (!run.succeeded)
			failure = new Error(
				`the indexer's run did not succeed, so what it never reached is unknown: ${run.failures.map((f) => `${f.path || "(no file named)"}: ${f.message}`).join("; ")}`,
			);
	} catch (err) {
		failure = err instanceof Error ? err : new Error(String(err));
	}
	// The scan reads what a search sees, which trails the run's writes. The
	// count is the whole index's, so a load or removal running beside this
	// one can keep it moving past the wait: that is a warning, not this
	// load's failure, and the scan still reads what the index shows.
	const settle = async (client?: ReturnType<typeof stagingSearchClient>) => {
		try {
			await settleIndex(options, client);
			return true;
		} catch (err) {
			console.warn(
				`[library] ${err instanceof Error ? err.message : String(err)}: scanning what the index shows now`,
			);
			return false;
		}
	};
	if (searchTrims(await settledAccessSettings())) {
		// The run wrote the staging index. Only a run that succeeded is copied:
		// what another never reached is missing there, and the copy deletes
		// from the one index what the staging index does not hold.
		const settled = await settle(stagingSearchClient());
		if (!failure && run) {
			const staging = { client: stagingSearchClient(), options: {} };
			try {
				// Read by Prompt Shields where the run wrote it: only what is found clean is copied to where anything can ask for it.
				staged = await shieldChunks(null, {
					...(library ? { library } : {}),
					read: staging,
				});
			} catch (err) {
				failure = err instanceof Error ? err : new Error(String(err));
			}
			// Copied whether or not the scan got through: the copy takes a chunk
			// only on a verdict about the text it holds, so what the scan did
			// not reach is left out, and deleted where the one index holds it.
			try {
				await verdictsShown(staging, staged, options);
				// A staging index still being written does not show every chunk it
				// will hold: what the read lacks is not deleted for that.
				await copyStaged({ spare: settled ? failedFiles(run) : "all" });
			} catch (err) {
				const copy = err instanceof Error ? err : new Error(String(err));
				failure = failure
					? new Error(
							`${failure.message}; and the staging index could not be copied: ${copy.message}`,
							{ cause: failure },
						)
					: copy;
			}
		}
	}
	await settle();
	if (!failure && run) return { ...run, staged };
	try {
		await scanServed(library);
	} catch (err) {
		throw new Error(
			`${failure?.message}; and the chunks that run wrote could not be scanned: ${err instanceof Error ? err.message : String(err)}`,
			{ cause: failure },
		);
	}
	throw failure;
}

/**
 * The files a run failed, as the copy spares their chunks by: their blob
 * names, or `"all"` when a failure's key named no blob, since the chunks of
 * a file nobody can name cannot be told from the others.
 */
function failedFiles(run: IndexerRun): ReadonlySet<string> | "all" {
	return run.failures.every((failure) => failure.named)
		? new Set(run.failures.map((failure) => failure.path))
		: "all";
}

/** What refilling a rebuilt index read and scanned. */
export interface IndexRefill {
	/** Files the indexer's run read. */
	indexed: number;
	/** Files the run failed, by name; each is left out of the index until a load reads it again. */
	failures: IndexerRun["failures"];
	shield: ShieldReport;
}

/**
 * An index the `index` step has just made again holds nothing, and the
 * libraries it projected are still in their blobs, described: so the step
 * refills it there and then, whether or not a library load follows in the
 * same deploy — the indexer runs on demand only, and a deploy that ends in
 * `remove-library` never runs it. The indexer was reset with the rebuild,
 * so the run reads every blob; then the whole index is scanned, since a
 * chunk is served only once Prompt Shields has read it. A run that does
 * not succeed is scanned all the same and fails the step; a file the run
 * failed is named and leaves the step standing, as it leaves a load.
 */
export async function refillIndex(
	options: RunOptions = {},
): Promise<IndexRefill> {
	const run = await runAndScan(undefined, options);
	for (const failure of run.failures)
		console.warn(
			`[index] the indexer failed ${failure.path}: ${failure.message}`,
		);
	return {
		indexed: run.itemCount,
		failures: run.failures,
		shield: withStaged(run.staged, await scanServed()),
	};
}

/**
 * A library taken out: its blobs deleted, then every chunk the index holds
 * for it, and the staging index while there is one. Each half is quiet on a
 * second run, so a removal interrupted between them is finished by running
 * it again.
 */
export async function removeLibrary(
	library: string,
): Promise<{ blobs: number; chunks: number }> {
	const names: string[] = [];
	for await (const blob of listBlobs(`${library}/`)) names.push(blob.name);
	for (const name of names) await deleteBlob(name);
	const keys = [...(await libraryChunks(library)).keys()];
	return { blobs: names.length, chunks: await deleteChunks(keys) };
}
