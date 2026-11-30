import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { AnonymousCredential } from "@azure/storage-blob";
import { readBlob } from "./blobs";
import { blobServiceClient, resetBlobService, setBlobService } from "./service";
import { storeEnv } from "./testing";

/** A blob endpoint that answers each request with the next status, the last one for ever after. */
let statuses: number[] = [];
let requests = 0;
const server = Bun.serve({
	port: 0,
	fetch() {
		requests += 1;
		const status =
			statuses.length > 1 ? (statuses.shift() as number) : (statuses[0] ?? 503);
		return status === 200
			? new Response(new Uint8Array([7]), {
					headers: {
						"content-type": "image/png",
						"content-length": "1",
						etag: '"1"',
					},
				})
			: new Response(null, { status });
	},
});

let restore = () => {};
beforeEach(() => {
	requests = 0;
	restore = storeEnv({ account: "acct" });
	setBlobService(
		blobServiceClient(
			`http://127.0.0.1:${server.port}/acct`,
			new AnonymousCredential(),
		),
	);
});
afterEach(() => {
	restore();
	resetBlobService();
});
afterAll(() => server.stop(true));

test("a store that keeps answering 503 is tried three times and given up on within a second or so", async () => {
	statuses = [503];
	const started = Date.now();
	await expect(readBlob("lib/a.png")).rejects.toMatchObject({
		statusCode: 503,
	});
	expect(requests).toBe(3);
	expect(Date.now() - started).toBeLessThan(3000);
});

test("a transient 500 or 503 is retried, and the read then succeeds", async () => {
	statuses = [500, 503, 200];
	const read = await readBlob("lib/a.png");
	expect(requests).toBe(3);
	expect(new Uint8Array(await new Response(read?.body).arrayBuffer())).toEqual(
		new Uint8Array([7]),
	);
});
