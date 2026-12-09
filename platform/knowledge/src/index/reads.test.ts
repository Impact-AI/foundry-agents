import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { stagedSettings } from "../testing/fake-config";
import { fakePersonToken, fakeSearchClient } from "../testing/fake-search";
import { personRead, resetSearchClients } from "./client";
import { PersonTokenRefusedError } from "./permissions";
import { walkChunks } from "./reads";

let restoreSettings = () => {};
beforeEach(() => {
	restoreSettings = stagedSettings({});
});
afterEach(() => {
	restoreSettings();
	resetSearchClients();
});

async function keys(
	walk: AsyncGenerator<{ chunkId: string }>,
): Promise<string[]> {
	const seen: string[] = [];
	for await (const doc of walk) seen.push(doc.chunkId);
	return seen;
}

test("a page the index never answers fails the walk at its deadline, and the request is told to stop", async () => {
	const index = fakeSearchClient();
	let stopped = false;
	index.client.search = ((
		_text: string,
		options: { abortSignal: AbortSignal },
	) =>
		new Promise((_resolve, reject) => {
			options.abortSignal.addEventListener("abort", () => {
				stopped = true;
				reject(new Error("aborted"));
			});
		})) as unknown as typeof index.client.search;
	await expect(keys(walkChunks(null, [], undefined, 5))).rejects.toThrow(
		"the index did not answer a page of chunks within 5ms",
	);
	expect(stopped).toBe(true);
});

test("a person's token the index refuses fails the walk by name, as it fails a search", async () => {
	const index = fakeSearchClient();
	index.trimming = true;
	const error = spyOn(console, "error").mockImplementation(() => {});
	try {
		await expect(
			keys(
				walkChunks(
					null,
					[],
					personRead(fakePersonToken("a1", { idtyp: "app" })),
				),
			),
		).rejects.toBeInstanceOf(PersonTokenRefusedError);
	} finally {
		error.mockRestore();
	}
});
