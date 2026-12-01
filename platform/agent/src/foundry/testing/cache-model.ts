/**
 * A deterministic model of prompt caching as the documentation describes it
 * for GPT-5.6-class deployments on Azure OpenAI, for comparing prompt
 * layouts offline. It is a model of the documented rules, not of the
 * service: what it says is what those rules imply for a sequence of
 * requests, and a deployment's own `cachedInputTokens` is the measurement.
 *
 * - A request is the instructions (the template filled), then each input
 *   item, in order. Tools and the reasoning settings are left out: they are
 *   part of the version, the same before and after any layout change.
 * - A cached prefix matches only exactly, byte for byte.
 * - Only an eligible message's end is an implicit cache point: a user
 *   message; the last tool output (`function_call_output`) of a
 *   consecutive group; the last developer message of the group of
 *   developer messages the input opens with.
 * - A content part that names `prompt_cache_breakpoint` is an explicit
 *   cache point, at the end of its item (the host marks an item's only
 *   part).
 * - Each request writes at most four entries: one at its latest implicit
 *   point, and one at each explicit point, the first three.
 * - Each request reads the longest cached prefix ending at one of its
 *   points: its explicit ones, and its latest implicit one and up to 20
 *   before it.
 * - A prefix shorter than 1,024 tokens is never a hit.
 * - Entries never expire.
 *
 * Tokens are approximated as a quarter of the characters, rounded up: the
 * comparison is between layouts of the same words, so a tokenizer's exact
 * count would move both sides alike.
 */

export interface ModelRequest {
	instructions: string;
	input: readonly Record<string, unknown>[];
}

export interface CacheReading {
	inputTokens: number;
	cachedTokens: number;
}

const MIN_HIT_TOKENS = 1024;
const EARLIER_POINTS = 20;
/** Writes one request may make: the implicit one and three explicit. */
const WRITES_MAX = 4;

/** Characters to tokens: a quarter, rounded up. */
const tokens = (text: string): number => Math.ceil(text.length / 4);

/**
 * An item as the model reads it: its fields in a fixed order, without the
 * service's ids and statuses, which a prompt does not carry, and without a
 * breakpoint's marker, which says where to cache and is not read.
 */
function serialize(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(serialize).join(",")}]`;
	if (value && typeof value === "object")
		return `{${Object.entries(value)
			.filter(
				([key]) =>
					key !== "id" && key !== "status" && key !== "prompt_cache_breakpoint",
			)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, field]) => `${JSON.stringify(key)}:${serialize(field)}`)
			.join(",")}}`;
	return JSON.stringify(value ?? null);
}

/** The indexes of the items whose end is an implicit cache point. */
function eligible(input: readonly Record<string, unknown>[]): number[] {
	const points: number[] = [];
	let opening = true;
	input.forEach((item, i) => {
		const next = input[i + 1];
		const developer = item.type === "message" && item.role === "developer";
		if (opening && developer) {
			if (!(next?.type === "message" && next.role === "developer"))
				points.push(i);
			return;
		}
		opening = false;
		if (item.type === "message" && item.role === "user") points.push(i);
		else if (
			item.type === "function_call_output" &&
			next?.type !== "function_call_output"
		)
			points.push(i);
	});
	return points;
}

/** The indexes of the items one of whose parts names an explicit breakpoint. */
function explicit(input: readonly Record<string, unknown>[]): number[] {
	return input.flatMap((item, i) =>
		Array.isArray(item.content) &&
		item.content.some(
			(part: Record<string, unknown> | null) =>
				part != null && "prompt_cache_breakpoint" in part,
		)
			? [i]
			: [],
	);
}

/** One cache, fed requests in the order they were sent. */
export function promptCache() {
	const entries = new Set<string>();
	return {
		send(request: ModelRequest): CacheReading {
			const prefixes: string[] = [];
			let text = request.instructions;
			for (const item of request.input) {
				text += serialize(item);
				prefixes.push(text);
			}
			const implicit = eligible(request.input);
			const marked = explicit(request.input);
			let cachedTokens = 0;
			for (const point of new Set([
				...marked,
				...implicit.slice(-(EARLIER_POINTS + 1)),
			])) {
				const prefix = prefixes[point] as string;
				const size = tokens(prefix);
				if (size >= MIN_HIT_TOKENS && entries.has(prefix))
					cachedTokens = Math.max(cachedTokens, size);
			}
			const latest = implicit.at(-1);
			const writes = [
				...(latest === undefined ? [] : [latest]),
				...marked.slice(0, WRITES_MAX - 1),
			];
			for (const point of writes) entries.add(prefixes[point] as string);
			return { inputTokens: tokens(text), cachedTokens };
		},
	};
}
