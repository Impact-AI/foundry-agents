import type {
	CitedSource,
	ToolRunsOn,
	TurnEvent,
} from "../../contract/messages";
import { WEB_SEARCH } from "../../contract/product";
import { problems } from "../../keys";
import { contentFilterRefusal, serviceErrorOf } from "../../turn/blocked";
import {
	citationMarkerFilter,
	withoutCitationMarkers,
} from "../../turn/citation-markers";
import type { InputItem } from "./input";

/**
 * One response's stream as the contract's events, and what the loop needs
 * from it once it ends: the calls the model made, the usage, the words it
 * wrote, and how it ended. Text and reasoning pass through as they arrive;
 * a function call is announced as its item completes, marked with where it
 * runs; a tool the service ran inside the response (web search) is a call
 * and its result at once; the pages the model cited, annotated on its
 * words, are collected for a reader that asks for them (`web-search.ts`).
 * Everything else the service streams about itself is dropped.
 */

/** A server-sent event of the Responses API, as far as this reads it. */
export interface StreamEvent {
	type: string;
	[field: string]: unknown;
}

export interface FunctionCall {
	callId: string;
	name: string;
	/** As the model wrote them: JSON, unvalidated. */
	arguments: string;
}

export interface ResponseUsage {
	inputTokens: number;
	outputTokens: number;
	/** Input read from the model's prompt cache; absent when the service does not say. */
	cachedInputTokens?: number;
	/** Input written to the prompt cache, on the models that report it; absent otherwise. */
	cacheWriteTokens?: number;
}

export type ResponseEnd =
	| { kind: "completed"; reason: "stop" | "length" }
	| { kind: "failed"; event: Extract<TurnEvent, { type: "error" }> };

export interface ResponseRead {
	responseId: string | null;
	calls: FunctionCall[];
	usage: ResponseUsage | null;
	/** What the model said in this response: the web search tool's answer, and what the memory store is handed. */
	text: string;
	/**
	 * What the response wrote that the next request must be given again, in
	 * order: the reasoning (opaque, `encrypted_content`), the calls and the
	 * answer. A tool the service ran inside the response is not among them,
	 * its result being in the answer already — but for the knowledge base's
	 * (`serviceCallCarried`), whose result the answer may still be waiting on.
	 */
	items: InputItem[];
	/** What each knowledge-base tool call the service ran inside the response returned, as the service wrote it, in order: where the sources under the answer are read from. */
	toolOutputs: string[];
	end: ResponseEnd;
}

export interface ReadOptions {
	/** Where a function the model called runs. */
	runsOn(name: string): ToolRunsOn;
	/** Where the pages the model cited are collected, across the reads, each page once. None: they are not read. */
	cited?: CitedSource[];
	/** The caller's own stop: a stream it ends is not a failure of the service's. */
	signal?: AbortSignal;
	/** The response carries the person's Search token for the service's knowledge-base tool: a tool call the service refuses for the request's sake is that token refused. */
	searchAsPerson?: boolean;
	/**
	 * Azure AI Search asked directly, once, whether it refuses that token
	 * (`ServiceKnowledgeBase.personTokenRefused`): what tells a refused token
	 * from any other fault of the service's tool. None: every such fault is
	 * read as the token refused.
	 */
	personTokenRefused?: () => Promise<boolean>;
	emit(event: TurnEvent): void;
}

/**
 * The turn's end when the service refused it: blocked when its content
 * filter said so, failed otherwise — but for a response that carried the
 * person's Search token and failed on a tool call the service lays to the
 * request (`tool_user_error`), which is how Azure AI Search refusing that
 * token arrives: the whole response fails, and a token that has run out
 * reads the same as one that is malformed (observed behavior). That one
 * ends `turn.search_refused`, so the person is told to sign in again
 * rather than to send the message again.
 */
export function failureEvent(
	error: unknown,
	reason: string,
	searchAsPerson = false,
): Extract<TurnEvent, { type: "error" }> {
	const service = serviceErrorOf(error);
	if (searchAsPerson && service?.code === "tool_user_error") {
		problems.report("agent.turn.search_token_refused", { reason });
		console.warn(
			"[agent] the service's knowledge-base tool refused a turn's search: the person's Search token was not accepted",
			serviceWords(error),
		);
		return { type: "error", code: "turn.search_refused" };
	}
	const filtered = contentFilterRefusal(error);
	if (filtered) {
		problems.report("agent.turn.blocked", { reason: "content_filter" });
		console.warn(
			"[agent] the content filter blocked a turn:",
			filtered.categories.join(", ") || "no category named",
		);
		return { type: "error", code: "turn.blocked" };
	}
	problems.report("agent.turn.failed", { reason });
	console.error(
		`[agent] a response failed (${reason}):`,
		(error as Error)?.message ?? JSON.stringify(error),
	);
	return { type: "error", code: "turn.failed" };
}

/**
 * The service's own words beside the reading of them: it lays every fault
 * of a tool call's to the request under one code (`tool_user_error`), so
 * they are what tells one fault from another. Never a token, should the
 * service ever quote one.
 */
function serviceWords(error: unknown): string {
	const words = (serviceErrorOf(error) as { message?: unknown } | null)
		?.message;
	return typeof words === "string"
		? `(the service: ${words.replace(/eyJ[\w-]+\.[\w-]+(\.[\w-]*)?/g, "[token]").slice(0, 300)})`
		: "(the service gave no message)";
}

/**
 * {@link failureEvent} for a response that may have carried the person's
 * Search token. The service answers every fault of its knowledge-base
 * tool's with the one `tool_user_error`, a knowledge base that does not
 * answer or arguments it refuses among them, so before the person is sent
 * to sign in again Azure AI Search is asked directly, once, with that same
 * token (`personTokenRefused`). Refused there: `turn.search_refused`.
 * Accepted there: the token is good and the fault is the tool's, so the
 * turn failed as any other does. A check that itself fails says nothing of
 * the token, and the turn failed likewise: signing in again is advised
 * only where Search is known to refuse.
 */
export async function failureEventFor(
	error: unknown,
	reason: string,
	options: Pick<ReadOptions, "searchAsPerson" | "personTokenRefused"> = {},
): Promise<Extract<TurnEvent, { type: "error" }>> {
	const ask = options.personTokenRefused;
	if (
		!options.searchAsPerson ||
		!ask ||
		serviceErrorOf(error)?.code !== "tool_user_error"
	)
		return failureEvent(error, reason, options.searchAsPerson);
	try {
		if (await ask()) return failureEvent(error, reason, true);
		console.warn(
			"[agent] the service refused a tool call of a turn's while Azure AI Search accepted the person's Search token: the fault is the knowledge-base tool's or its arguments', not the sign-in",
			serviceWords(error),
		);
	} catch (err) {
		console.warn(
			"[agent] the service refused a tool call of a turn's, and Azure AI Search could not be asked whether it accepts the person's Search token:",
			(err as Error)?.message ?? String(err),
			serviceWords(error),
		);
	}
	problems.report("agent.turn.failed", { reason });
	return { type: "error", code: "turn.failed" };
}

/**
 * The turn's end when the caller stopped it — the person pressed stop, or
 * their connection went: the run ends as one that did not finish, and no
 * problem is reported, because nothing failed.
 */
function stoppedEvent(): Extract<TurnEvent, { type: "error" }> {
	console.info("[agent] a response was stopped by its caller");
	return { type: "error", code: "turn.failed" };
}

function argsOf(text: string): unknown {
	try {
		return JSON.parse(text || "{}");
	} catch {
		return text;
	}
}

/** A tool the service runs inside the response, by its item's type: web search is the product's key for it. */
function serviceToolName(itemType: string): string {
	return itemType.startsWith("web_search")
		? WEB_SEARCH
		: itemType.replace(/_call$/, "");
}

type Item = {
	type?: string;
	id?: string;
	call_id?: string;
	name?: string;
	arguments?: string;
	status?: string;
	role?: string;
	content?: { type?: string; text?: string }[];
	encrypted_content?: string;
	summary?: { type: "summary_text"; text: string }[];
	output?: unknown;
};

/**
 * The knowledge base's tool, run by the service inside a response, as the
 * next request takes it: a function call and its output. A response that
 * searched and then called a control ends before its answer, and the next
 * one, on a thread the service keeps nothing of (`store: false`), reads
 * only what it is given. Given the `mcp_call` item back as the service
 * wrote it, the request is accepted and the model reads no result (observed
 * behavior); given the same result as a function call's output, it does.
 * A call that failed carries nothing, and the model may search again.
 */
function serviceCallCarried(item: Item): InputItem[] {
	if (
		item.type !== "mcp_call" ||
		!item.id ||
		!item.name ||
		typeof item.output !== "string"
	)
		return [];
	const call_id = item.id.slice(0, 64);
	return [
		{
			type: "function_call",
			call_id,
			name: item.name,
			arguments: item.arguments ?? "",
		},
		{ type: "function_call_output", call_id, output: item.output },
	];
}

/** An output item as the next request takes it, or null for one it does not take. */
function carried(item: Item): InputItem | null {
	switch (item.type) {
		case "reasoning":
			return typeof item.encrypted_content === "string" && item.id
				? {
						type: "reasoning",
						id: item.id,
						encrypted_content: item.encrypted_content,
						summary: item.summary ?? [],
					}
				: null;
		case "function_call":
			return item.call_id && item.name
				? {
						type: "function_call",
						call_id: item.call_id,
						name: item.name,
						arguments: item.arguments ?? "",
					}
				: null;
		case "message": {
			// Kept as it was shown: without the markers the stream took out.
			const text = withoutCitationMarkers(
				(item.content ?? [])
					.map((part) => (typeof part.text === "string" ? part.text : ""))
					.join(""),
			);
			return text
				? { type: "message", role: "assistant", content: text }
				: null;
		}
		default:
			return null;
	}
}

export async function readResponse(
	events: AsyncIterable<StreamEvent>,
	options: ReadOptions,
): Promise<ResponseRead> {
	const read: Omit<ResponseRead, "end"> = {
		responseId: null,
		calls: [],
		usage: null,
		text: "",
		items: [],
		toolOutputs: [],
	};
	let end: ResponseEnd | null = null;
	const seen = new Set<string>();
	const kept = new Set<string>();

	function call(item: Item): void {
		if (!item.call_id || !item.name || seen.has(item.call_id)) return;
		seen.add(item.call_id);
		const fn = {
			callId: item.call_id,
			name: item.name,
			arguments: item.arguments ?? "",
		};
		read.calls.push(fn);
		options.emit({
			type: "tool-call",
			id: fn.callId,
			name: fn.name,
			args: argsOf(fn.arguments),
			runsOn: options.runsOn(fn.name),
		});
	}

	function cite(annotation: {
		type?: string;
		url?: string;
		title?: string;
	}): void {
		const cited = options.cited;
		if (!cited || annotation.type !== "url_citation" || !annotation.url) return;
		if (cited.some((c) => c.url === annotation.url)) return;
		cited.push({ url: annotation.url, title: annotation.title ?? "" });
	}

	function serviceCall(item: Item): void {
		if (!item.id || seen.has(item.id)) return;
		seen.add(item.id);
		const name = serviceToolName(item.type ?? "");
		if (item.type === "mcp_call" && typeof item.output === "string")
			read.toolOutputs.push(item.output);
		options.emit({
			type: "tool-call",
			id: item.id,
			name,
			args: {},
			runsOn: "service",
		});
		options.emit({
			type: "tool-result",
			id: item.id,
			name,
			result: { status: item.status ?? "completed" },
			isError: item.status === "failed",
			runsOn: "service",
		});
	}

	function itemDone(item: Item): void {
		const key = item.id ?? item.call_id;
		const own = carried(item);
		const next = own ? [own] : serviceCallCarried(item);
		if (next.length && key && !kept.has(key)) {
			kept.add(key);
			read.items.push(...next);
		}
		if (item.type === "function_call") call(item);
		else if (item.type?.endsWith("_call")) serviceCall(item);
	}

	const markers = citationMarkerFilter();
	function text(delta: string): void {
		const shown = markers.push(delta);
		if (!shown) return;
		read.text += shown;
		options.emit({ type: "text", text: shown });
	}

	try {
		for await (const event of events) {
			if (end) continue;
			const response = event.response as
				| {
						id?: string;
						output?: Item[];
						usage?: Record<string, number> & {
							input_tokens_details?: {
								cached_tokens?: number;
								cache_write_tokens?: number;
							};
						};
						error?: unknown;
						incomplete_details?: { reason?: string };
				  }
				| undefined;
			switch (event.type) {
				case "response.created":
					read.responseId = response?.id ?? null;
					break;
				case "response.output_text.delta":
					if (typeof event.delta === "string" && event.delta) text(event.delta);
					break;
				case "response.reasoning_summary_text.delta":
					if (typeof event.delta === "string" && event.delta)
						options.emit({
							type: "reasoning",
							id: `${event.item_id}:${event.summary_index}`,
							text: event.delta,
						});
					break;
				case "response.output_item.done":
					itemDone((event.item ?? {}) as Item);
					break;
				case "response.output_text.annotation.added":
					cite((event.annotation ?? {}) as Record<string, string>);
					break;
				case "response.completed":
				case "response.incomplete": {
					read.responseId = response?.id ?? read.responseId;
					for (const item of response?.output ?? []) itemDone(item);
					const usage = response?.usage;
					const details = usage?.input_tokens_details;
					read.usage = usage
						? {
								inputTokens: usage.input_tokens ?? 0,
								outputTokens: usage.output_tokens ?? 0,
								...(typeof details?.cached_tokens === "number"
									? { cachedInputTokens: details.cached_tokens }
									: {}),
								...(typeof details?.cache_write_tokens === "number"
									? { cacheWriteTokens: details.cache_write_tokens }
									: {}),
							}
						: null;
					const reason = response?.incomplete_details?.reason;
					end =
						reason === "content_filter"
							? {
									kind: "failed",
									event: failureEvent(
										{ code: "content_filter" },
										"content_filter",
									),
								}
							: {
									kind: "completed",
									reason:
										event.type === "response.incomplete" ? "length" : "stop",
								};
					break;
				}
				case "response.failed":
					read.responseId = response?.id ?? read.responseId;
					end = {
						kind: "failed",
						event: await failureEventFor(response?.error, "response", options),
					};
					break;
				case "error":
					end = {
						kind: "failed",
						event: await failureEventFor(event, "stream", options),
					};
					break;
			}
		}
	} catch (err) {
		end ??= {
			kind: "failed",
			event: options.signal?.aborted
				? stoppedEvent()
				: await failureEventFor(err, "stream", options),
		};
	}
	const held = markers.flush();
	if (held) {
		read.text += held;
		options.emit({ type: "text", text: held });
	}
	end ??= {
		kind: "failed",
		event: options.signal?.aborted
			? stoppedEvent()
			: failureEvent(
					new Error("the stream ended before the response did"),
					"stream",
				),
	};
	// A response that did not complete may have ended between a reasoning
	// item and the item it reasoned towards. The model takes no reasoning
	// without what follows it, so one left last is not carried.
	if (end.kind === "failed")
		while (read.items.at(-1)?.type === "reasoning") read.items.pop();
	return { ...read, end };
}
