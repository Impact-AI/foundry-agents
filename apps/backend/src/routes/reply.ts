import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export const NO_STORE = { "Cache-Control": "no-store" };

/** A refusal: a code and typed facets, never a sentence. The client's catalogue carries the words. */
export function refuse(
	c: Context,
	status: ContentfulStatusCode,
	code: string,
	facets: Record<string, unknown> = {},
): Response {
	return c.json({ code, ...facets }, status, NO_STORE);
}

/**
 * The person's sign-in for the library is not one Azure AI Search will
 * answer: their Search token was refused by the service, has run out, or
 * never came. The code the chat ends such a turn with, so the person is told
 * to sign out and in again; the one place this answer is built.
 */
export function searchRefused(c: Context): Response {
	return refuse(c, 403, "search_refused");
}

/** The body as a JSON object, or null when it is not one. */
export async function readObject(
	c: Context,
): Promise<Record<string, unknown> | null> {
	try {
		const body: unknown = await c.req.json();
		return body && typeof body === "object" && !Array.isArray(body)
			? (body as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}
