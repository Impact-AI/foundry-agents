export {
	isSearchConfigured,
	PERMISSIONS_API_VERSION,
	PERSON_TOKEN_HEADER,
	type PermissionFilterOption,
	resetSearchClients,
	searchClient,
	searchEndpoint,
	searchIndexClient,
	searchIndexerClient,
	setSearchClient,
	setSearchIndexClient,
	setSearchIndexerClient,
	withPermissionFilters,
} from "./client";
export {
	ANALYZER,
	chunkIndexDefinition,
	FIELD,
	indexName,
	SEARCH_FIELDS,
	semanticConfigurationName,
} from "./definition";
export { type ChunkDocument, chunkOrdinal, HIT_FIELDS } from "./documents";
export { aiServicesUrl, embeddingModel } from "./embedding";
export {
	allOf,
	anyOf,
	equals,
	group,
	hasValue,
	odataQuote,
	oneOf,
} from "./odata";
export {
	type IndexTrimming,
	PERMISSION_CANARIES,
	PERSON_TOKEN_REFUSED,
	type PersonTokenRefusal,
	PersonTokenRefusedError,
	probeTrimming,
} from "./permissions";
export {
	type ChunkIndexReadiness,
	checkChunkIndex,
	SearchIndexUnavailableError,
} from "./readiness";
export { walkChunks } from "./reads";
export { type ChunkPatch, deleteChunks, mergeChunks } from "./writes";
