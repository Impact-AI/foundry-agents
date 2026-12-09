import { afterEach, beforeEach, expect, test } from "bun:test";
import { scopedEnv } from "@platform/test-support";
import { stagedSettings } from "../testing/fake-config";
import {
	PERMISSIONS_API_VERSION,
	permissionIndexClient,
	permissionSearchClient,
	personRead,
	plainRead,
	readableIndexerStatus,
	resetSearchClients,
} from "./client";
import { chunkIndexDefinition } from "./definition";

/**
 * The real clients, each stopped at the last step before the network: what
 * the SDK would send for a person's read, a plain read, and a write of the
 * index with its permission filters. The stand-in index answers at the
 * SDK's boundary and so cannot show the version in a URL, a header the SDK
 * might drop, or the body it serializes.
 */

let restoreEnv = () => {};
let restoreSettings = () => {};
beforeEach(() => {
	restoreEnv = scopedEnv({
		AZURE_SEARCH_ENDPOINT: "https://svc.search.windows.net",
		AZURE_SEARCH_INDEX: undefined,
		APP_CONFIG_ENDPOINT: undefined,
		AZURE_OPENAI_RESOURCE_NAME: "account",
		AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "embedding",
		AZURE_OPENAI_EMBEDDING_MODEL: "text-embedding-3-large",
	});
	restoreSettings = stagedSettings({});
});
afterEach(() => {
	restoreSettings();
	restoreEnv();
	resetSearchClients();
});

interface Sent {
	method: string;
	url: string;
	headers: Record<string, string>;
	body: unknown;
}

const STOPPED = "stopped before the network";

/** Runs `send` against `client` with the request captured, after every policy that shapes it and before any that signs or sends it. */
async function sent(
	client: { pipeline: { addPolicy: (...args: never[]) => void } },
	send: () => Promise<unknown>,
): Promise<Sent> {
	let captured: Sent | null = null;
	(
		client.pipeline.addPolicy as unknown as (
			policy: {
				name: string;
				sendRequest: (request: {
					method: string;
					url: string;
					headers: { toJSON(): Record<string, string> };
					body?: unknown;
				}) => Promise<never>;
			},
			options: { phase: "Serialize" },
		) => void
	)(
		{
			name: "capture",
			async sendRequest(request) {
				captured = {
					method: request.method,
					url: request.url,
					headers: request.headers.toJSON(),
					body:
						typeof request.body === "string"
							? JSON.parse(request.body)
							: request.body,
				};
				throw new Error(STOPPED);
			},
		},
		{ phase: "Serialize" },
	);
	await expect(send()).rejects.toThrow(STOPPED);
	if (!captured) throw new Error("nothing was sent");
	return captured;
}

test("a person's read goes to the version that carries Search's permissions, with their token raw in its header and nothing that lifts the trimming", async () => {
	const read = personRead("eyJ.person.token");
	expect(read.client).toBe(permissionSearchClient());
	const request = await sent(read.client, () =>
		read.client.search("depot", {
			...read.options,
			filter: "injection eq false",
		}),
	);
	expect(new URL(request.url).searchParams.get("api-version")).toBe(
		PERMISSIONS_API_VERSION,
	);
	expect(PERMISSIONS_API_VERSION).toBe("2026-10-01");
	expect(new URL(request.url).pathname).toBe(
		"/indexes('chunks')/docs/search.post.search",
	);
	expect(request.headers["x-ms-query-source-authorization"]).toBe(
		"eyJ.person.token",
	);
	expect(request.headers).not.toHaveProperty("x-ms-enable-elevated-read");
	expect(request.body).toMatchObject({
		search: "depot",
		filter: "injection eq false",
	});
});

test("a plain read stays on the SDK's own version and carries neither header", async () => {
	const read = plainRead();
	const request = await sent(read.client, () =>
		read.client.search("depot", { ...read.options }),
	);
	expect(new URL(request.url).searchParams.get("api-version")).toBe(
		"2026-04-01",
	);
	expect(request.headers).not.toHaveProperty("x-ms-query-source-authorization");
	expect(request.headers).not.toHaveProperty("x-ms-enable-elevated-read");
});

test("the index is written on the permissions version in one PUT: the definition as the SDK serializes it, with the option, and the two readers fields marked while it is enabled", async () => {
	const definition = await chunkIndexDefinition();
	for (const option of ["enabled", "disabled"] as const) {
		const client = permissionIndexClient(option);
		const request = await sent(client, () =>
			client.createOrUpdateIndex(definition),
		);
		expect(request.method).toBe("PUT");
		expect(new URL(request.url).searchParams.get("api-version")).toBe(
			PERMISSIONS_API_VERSION,
		);
		const body = request.body as {
			name: string;
			permissionFilterOption: string;
			fields: {
				name: string;
				permissionFilter?: string | null;
				filterable?: boolean;
			}[];
		};
		expect(body.name).toBe("chunks");
		expect(body.permissionFilterOption).toBe(option);
		expect(
			Object.fromEntries(
				body.fields
					.filter((field) => field.permissionFilter)
					.map((field) => [field.name, field.permissionFilter]),
			),
		).toEqual(
			// Disabled, the marks come off: an indexer cannot write a marked field.
			option === "enabled" ? { oids: "userIds", groups: "groupIds" } : {},
		);
		if (option === "disabled")
			for (const name of ["oids", "groups"])
				expect(body.fields.find((field) => field.name === name)).toHaveProperty(
					"permissionFilter",
					null,
				);
		// What the service asks of a permission filter field: filterable, a collection, not the key.
		for (const name of ["oids", "groups"])
			expect(body.fields.find((field) => field.name === name)).toMatchObject({
				type: "Collection(Edm.String)",
				filterable: true,
			});
		// The rest of the definition is the SDK's own serialization.
		expect(body.fields.map((field) => field.name)).toEqual(
			definition.fields.map((field) => field.name),
		);
	}
});

test("an indexer status with no limits is given an empty one, so the SDK reads the run it reports; any other body is the service's own", () => {
	const status = {
		name: "chunks-indexer",
		status: "running",
		lastResult: { status: "success", itemsProcessed: 3 },
		executionHistory: [],
	};
	expect(
		JSON.parse(
			readableIndexerStatus(JSON.stringify({ ...status, limits: null })),
		),
	).toEqual({ ...status, limits: {} });
	const held = JSON.stringify({ ...status, limits: { maxRunTime: "PT2H" } });
	expect(readableIndexerStatus(held)).toBe(held);
	// No `limits` at all, and what is not a status, pass as they came.
	expect(readableIndexerStatus(JSON.stringify(status))).toBe(
		JSON.stringify(status),
	);
	expect(readableIndexerStatus("not json")).toBe("not json");
});
