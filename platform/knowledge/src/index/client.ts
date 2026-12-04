import {
	SearchClient,
	type SearchIndex,
	SearchIndexClient,
	SearchIndexerClient,
} from "@azure/search-documents";
import {
	azureCredential,
	createEntraTokenProvider,
	envString,
	processSingleton,
	resetSingleton,
	setSingleton,
} from "@platform/config";
import { FIELD, indexName, stagingIndexName } from "./definition";
import type { ChunkDocument } from "./documents";

/**
 * The three clients, keyless: the service runs with local authentication
 * off. A serving identity holds Search Index Data Reader and only queries;
 * the job's holds Search Service Contributor, to make the index, the data
 * source, the skillset and the indexer, and Search Index Data Contributor,
 * to delete a removed file's chunks and write what Prompt Shields said.
 * One instance each, on the process's one credential.
 */

const SEARCH_CLIENT = "knowledge:search-client";
const STAGING_CLIENT = "knowledge:search-staging-client";
const INDEX_CLIENT = "knowledge:search-index-client";
const INDEXER_CLIENT = "knowledge:search-indexer-client";
const REST_WRITER = "knowledge:search-rest";

/** The scope the SDK's own bearer policy asks for on the public cloud. */
const SEARCH_SCOPE = "https://search.azure.com/.default";

/**
 * One write the SDK cannot make: a PUT of a definition on a service version
 * the SDK does not carry, as the knowledge base's is (`knowledge-base/ensure.ts`).
 * A refusal is thrown with `statusCode`, the shape the SDK's errors have, so
 * `isConflict` and `applied` read it the same.
 */
export interface SearchRestWriter {
	put(url: string, body: unknown): Promise<void>;
}

export function searchEndpoint(): string {
	const url = envString("AZURE_SEARCH_ENDPOINT");
	if (!url) throw new Error("AZURE_SEARCH_ENDPOINT is not set");
	return url;
}

export function isSearchConfigured(): boolean {
	return envString("AZURE_SEARCH_ENDPOINT") !== undefined;
}

export function searchClient(): SearchClient<ChunkDocument> {
	return processSingleton(
		SEARCH_CLIENT,
		() =>
			new SearchClient<ChunkDocument>(
				searchEndpoint(),
				indexName(),
				azureCredential(),
			),
	);
}

/** The staging index's client (`stagingIndexName`): the migrate job's alone. */
export function stagingSearchClient(): SearchClient<ChunkDocument> {
	return processSingleton(
		STAGING_CLIENT,
		() =>
			new SearchClient<ChunkDocument>(
				searchEndpoint(),
				stagingIndexName(),
				azureCredential(),
			),
	);
}

export function searchIndexClient(): SearchIndexClient {
	return processSingleton(
		INDEX_CLIENT,
		() => new SearchIndexClient(searchEndpoint(), azureCredential()),
	);
}

/**
 * An indexer's status as `@azure/search-documents` 13.0.0 can read it. The
 * service answers `"limits": null` for an indexer that has no limits to
 * report, and the SDK reads a field of `limits` without asking whether it
 * is there, so the whole read throws and the run it was waiting for is
 * lost. An absent `limits` is given back as an empty one; everything else
 * is the service's. Known from how the service behaves.
 */
export function readableIndexerStatus(body: string): string {
	let status: unknown;
	try {
		status = JSON.parse(body);
	} catch {
		return body;
	}
	if (
		!status ||
		typeof status !== "object" ||
		!("limits" in status) ||
		status.limits != null
	)
		return body;
	return JSON.stringify({ ...status, limits: {} });
}

export function searchIndexerClient(): SearchIndexerClient {
	return processSingleton(INDEXER_CLIENT, () => {
		const client = new SearchIndexerClient(searchEndpoint(), azureCredential());
		client.pipeline.addPolicy({
			name: "indexerStatusLimits",
			async sendRequest(request, next) {
				const response = await next(request);
				if (
					request.method === "GET" &&
					request.url.includes("/search.status") &&
					response.bodyAsText
				)
					response.bodyAsText = readableIndexerStatus(response.bodyAsText);
				return response;
			},
		});
		return client;
	});
}

/**
 * The service version Search's own document permissions are generally
 * available on: the permission filters of an index, the person's token on a
 * query, and elevated read. `@azure/search-documents` 13.0.0 speaks the
 * version before it, on which the service refuses the token header
 * (`PermissionFilterNotSupportedInApiVersion`) and the SDK serializes no
 * permission filter. So every request that depends on them goes through a
 * client pinned to this version, and every other request stays on the SDK's
 * own.
 */
export const PERMISSIONS_API_VERSION = "2026-10-01";

const PERMISSION_CLIENT = "knowledge:search-permission-client";
/** Where the answer to "does this index trim" is held (`permissions.ts`): forgotten with the clients it was asked through. */
export const TRIMMING_PROBE = "knowledge:index-trimming";
const PERMISSION_INDEX_WRITER = "knowledge:search-permission-index-writer";

/** The index's client on {@link PERMISSIONS_API_VERSION}. */
export function permissionSearchClient(): SearchClient<ChunkDocument> {
	return processSingleton(
		PERMISSION_CLIENT,
		() =>
			new SearchClient<ChunkDocument>(
				searchEndpoint(),
				indexName(),
				azureCredential(),
				// Both names: this SDK version reads `serviceVersion` for the
				// client's own record and sends the deprecated `apiVersion`.
				{
					serviceVersion: PERMISSIONS_API_VERSION,
					apiVersion: PERMISSIONS_API_VERSION,
				},
			),
	);
}

/**
 * The person's own access token for Search, raw, with no `Bearer` before
 * it: whose permissions the service evaluates. `Authorization` stays the
 * process's identity, which only authorizes the call.
 */
export const PERSON_TOKEN_HEADER = "x-ms-query-source-authorization";

/**
 * Returns every document whatever its permissions, to a caller holding
 * Search Index Data Contributor. The migrate job's alone ({@link
 * elevatedRead}): a serving identity holds Search Index Data Reader, which
 * the service refuses it to, and no request for a person carries it.
 */
export const ELEVATED_READ_HEADER = "x-ms-enable-elevated-read";

/** The client a read of the index goes through, and what its requests carry. */
export interface SearchRead {
	client: SearchClient<ChunkDocument>;
	/** Spread into a search's options. */
	options: { requestOptions?: { headers: Record<string, string> } };
}

/** A read of an index Search does not trim, as the process's identity. */
export function plainRead(): SearchRead {
	return { client: searchClient(), options: {} };
}

/** A read Search trims to what `token`'s person may see. */
export function personRead(token: string): SearchRead {
	return {
		client: permissionSearchClient(),
		options: { requestOptions: { headers: { [PERSON_TOKEN_HEADER]: token } } },
	};
}

/**
 * A read of every chunk of an index Search trims, for the migrate job's
 * walks: Prompt Shields reads each chunk whoever its readers are, and a
 * removed file's chunks are deleted whoever they were for.
 */
export function elevatedRead(): SearchRead {
	return {
		client: permissionSearchClient(),
		options: {
			requestOptions: { headers: { [ELEVATED_READ_HEADER]: "true" } },
		},
	};
}

/** Whether Search enforces an index's permission filters on a query. */
export type PermissionFilterOption = "enabled" | "disabled";

/** An index definition as the service's REST API reads it, as far as the permission filters go. */
interface IndexBody {
	fields?: { name?: string; permissionFilter?: string | null }[];
	permissionFilterOption?: PermissionFilterOption;
}

/**
 * The two readers fields marked as Search's permission filters, and the
 * option that switches their enforcement. Disabled, the marks come off
 * too: an indexer cannot write a field that carries one, whatever the
 * option says, so an index that no longer trims must not keep them.
 */
export function withPermissionFilters<T extends IndexBody>(
	body: T,
	option: PermissionFilterOption,
): T & { permissionFilterOption: PermissionFilterOption } {
	const marks: Record<string, string> = {
		[FIELD.oids]: "userIds",
		[FIELD.groups]: "groupIds",
	};
	return {
		...body,
		fields: body.fields?.map((field) => {
			const mark = field.name ? marks[field.name] : undefined;
			if (!mark) return field;
			return {
				...field,
				permissionFilter: option === "enabled" ? mark : null,
			};
		}),
		permissionFilterOption: option,
	};
}

/**
 * The index written with its permission filters, on the version that
 * carries them. The SDK serializes the definition as it does for every
 * other write, and a policy adds the marks and the option to that one PUT,
 * so the definition and its permissions change in one request and the
 * index is never left with one and not the other.
 */
export type PermissionIndexWriter = (
	definition: SearchIndex,
	option: PermissionFilterOption,
) => Promise<void>;

/**
 * The index client on {@link PERMISSIONS_API_VERSION}, whose every write of
 * an index carries the permission filters and `option`. In the pipeline's
 * serialize phase, so the body is rewritten once, before a retry or the
 * bearer sees the request.
 */
export function permissionIndexClient(
	option: PermissionFilterOption,
): SearchIndexClient {
	const client = new SearchIndexClient(searchEndpoint(), azureCredential(), {
		serviceVersion: PERMISSIONS_API_VERSION,
	});
	client.pipeline.addPolicy(
		{
			name: "permissionFilters",
			sendRequest(request, next) {
				if (request.method === "PUT" && typeof request.body === "string")
					request.body = JSON.stringify(
						withPermissionFilters(JSON.parse(request.body), option),
					);
				return next(request);
			},
		},
		{ phase: "Serialize" },
	);
	return client;
}

export function permissionIndexWriter(): PermissionIndexWriter {
	return processSingleton(
		PERMISSION_INDEX_WRITER,
		(): PermissionIndexWriter => async (definition, option) => {
			await permissionIndexClient(option).createOrUpdateIndex(definition);
		},
	);
}

const BEARER = "knowledge:search-bearer";

/** A bearer for the search service's REST routes the SDK does not carry, on the process's one credential. */
export function searchBearer(): () => Promise<string> {
	return processSingleton(BEARER, () =>
		createEntraTokenProvider({
			credential: azureCredential,
			scope: SEARCH_SCOPE,
		}),
	);
}

export function searchRestWriter(): SearchRestWriter {
	return processSingleton(REST_WRITER, (): SearchRestWriter => {
		const bearer = searchBearer();
		return {
			async put(url, body) {
				const response = await fetch(url, {
					method: "PUT",
					headers: {
						Authorization: `Bearer ${await bearer()}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify(body),
				});
				if (response.ok) return;
				throw Object.assign(
					new Error(
						`PUT ${url} answered ${response.status}: ${(await response.text()).slice(0, 500)}`,
					),
					{ statusCode: response.status },
				);
			},
		};
	});
}

/** Use `client` for every query and write, on either version. For tests. */
export function setSearchClient(client: SearchClient<ChunkDocument>): void {
	setSingleton(SEARCH_CLIENT, client);
	setSingleton(PERMISSION_CLIENT, client);
}

export function setStagingSearchClient(
	client: SearchClient<ChunkDocument>,
): void {
	setSingleton(STAGING_CLIENT, client);
}

export function setPermissionIndexWriter(writer: PermissionIndexWriter): void {
	setSingleton(PERMISSION_INDEX_WRITER, writer);
}

export function setSearchIndexClient(client: SearchIndexClient): void {
	setSingleton(INDEX_CLIENT, client);
}

export function setSearchIndexerClient(client: SearchIndexerClient): void {
	setSingleton(INDEXER_CLIENT, client);
}

export function setSearchRestWriter(writer: SearchRestWriter): void {
	setSingleton(REST_WRITER, writer);
}

export function resetSearchClients(): void {
	resetSingleton(SEARCH_CLIENT);
	resetSingleton(STAGING_CLIENT);
	resetSingleton(PERMISSION_CLIENT);
	resetSingleton(PERMISSION_INDEX_WRITER);
	resetSingleton(TRIMMING_PROBE);
	resetSingleton(INDEX_CLIENT);
	resetSingleton(INDEXER_CLIENT);
	resetSingleton(REST_WRITER);
	resetSingleton(BEARER);
}
