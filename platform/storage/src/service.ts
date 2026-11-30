import {
	type AnonymousCredential,
	BlobServiceClient,
	type ContainerClient,
	type StorageRetryOptions,
	StorageRetryPolicyType,
} from "@azure/storage-blob";
import {
	azureCredential,
	processSingleton,
	resetSingleton,
	setSingleton,
} from "@platform/config";
import { requireBlobStore } from "./store";

/**
 * The one client for the deployment's store, keyless: the process's identity holds
 * Storage Blob Data Contributor on the account, so the account key stays
 * disabled and nothing here holds a secret.
 */

const SERVICE = "storage:blob-service";

/**
 * A transient 500 or 503 is tried twice more, within a fraction of a second,
 * because a browser waits on a picture streamed from here. The SDK's own
 * default (four tries, a four-second base doubling) would hold that request
 * for most of half a minute. No per-try timeout: the same client writes a
 * library's documents whole, and their size is the library's.
 */
export const BLOB_RETRY_OPTIONS: StorageRetryOptions = {
	retryPolicyType: StorageRetryPolicyType.EXPONENTIAL,
	maxTries: 3,
	retryDelayInMs: 200,
	maxRetryDelayInMs: 1000,
};

/** A client on `base` with this package's retries; the store's own takes the process's identity. */
export function blobServiceClient(
	base: string,
	credential:
		| ReturnType<typeof azureCredential>
		| AnonymousCredential = azureCredential(),
): BlobServiceClient {
	return new BlobServiceClient(base, credential, {
		retryOptions: BLOB_RETRY_OPTIONS,
	});
}

function blobService(): BlobServiceClient {
	return processSingleton(SERVICE, () =>
		blobServiceClient(requireBlobStore().base),
	);
}

/** The store's container, or another on the same account when one is named. */
export function blobContainer(name?: string): ContainerClient {
	return blobService().getContainerClient(name ?? requireBlobStore().container);
}

/** Use `client` instead of the real service. For tests. */
export function setBlobService(client: BlobServiceClient): void {
	setSingleton(SERVICE, client);
}

export function resetBlobService(): void {
	resetSingleton(SERVICE);
}
