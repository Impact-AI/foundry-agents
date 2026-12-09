import { createHash } from "node:crypto";
import { emitUsage } from "@platform/observability";
import {
	LIVE_CONTEXT_CLEARED,
	PERSONALIZATION_OPENING,
	type SystemPromptParts,
} from "@platform/prompt";
import { NOT_AVAILABLE_OUTPUT } from "../../contract/host";
import type {
	DocumentSource,
	TurnEvent,
	TurnUsage,
} from "../../contract/messages";
import type { ProductTools } from "../../contract/product";
import type { HistoryWindow, TurnShape } from "../../history/interface";
import { problems } from "../../keys";
import type { DeveloperNoteItem, MessageItem } from "../../turn/items";
import { namedSources, uniqueSources } from "../../turn/named-sources";
import { runInTurnScope, type TurnScope } from "../../turn/scope";
import { hasStatus, streamResponse } from "../client";
import { PERSONALIZATION_INPUT, SEARCH_TOKEN_INPUT } from "../definition";
import {
	type FunctionCall,
	failureEvent,
	type ReadOptions,
	readResponse,
} from "./events";
import type { FunctionCallOutputItem, InputItem } from "./input";

/**
 * The turn's tool loop, the host's rather than the service's, because half the
 * tools run in the person's browser. Each step is one response on the
 * agent version, with part three of the prompt as its structured input,
 * shaped by the store the thread's messages are in (`TurnShape`): on the
 * own store, `store: false` — the service keeps nothing — given the
 * thread's history and this turn's input, then everything the turn has
 * written so far; on the service's conversations, stored in the thread's
 * conversation and given only what is new. When it ends with calls:
 *
 *   - the backend's tools run here, in the turn's scope, and their outputs
 *     are the next step's input;
 *   - a call to a control this client runs ends the run with
 *     `finish("tool-calls")`, and the browser's results continue the turn
 *     as a run of their own; the host bounds those runs, not the
 *     responses in them, by `maxSteps` since the person's message, and
 *     each run may itself take `maxSteps` responses;
 *   - a control the product gave an `answer` is answered here with it and
 *     run by the client all the same: its call is never open, so a
 *     response that called only such controls is complete once the run
 *     has its words, or when one of them has words for its answer, and the
 *     client has nothing to answer and no run to start;
 *   - a control the product defines that this client did not register is
 *     answered here, `{"error":"not_available"}`, so no call is left open
 *     that nobody can answer; when the response also carried words and
 *     called nothing but controls, the reply is complete and the turn ends
 *     rather than asking the model again; when it carried no words, the
 *     next step is asked with `tool_choice: "none"`, so a model that keeps
 *     reaching for a control it was told is not there still answers;
 *   - when one response calls both kinds, the outputs already in hand are
 *     held (Q9) — among what the turn wrote, or appended to the
 *     conversation before the run ends — so the browser's results are all
 *     that is left open; `finish` waits for that write, because the browser
 *     continues the moment the run ends.
 *
 * A step limit ends a turn that keeps calling: what the last step's calls
 * answered is held all the same, so the history never holds a call
 * without its output. A turn that reaches it having said nothing is given
 * one step more, without tools: no turn ends with no words unless the
 * browser still has a call to answer.
 *
 * The loop never throws: however a run ends, it answers with what the turn
 * wrote — the reasoning, the calls, their outputs and the answers, in order
 * — and the responses it made, for the host to keep in, or delete from,
 * the thread's history.
 */

export interface LoopContext {
	scope: TurnScope;
	agent: { name: string; version: string };
	/** Part three of the prompt, or as much of it as the instructions carry on this turn (`placePersonalization`). */
	personalization: string;
	/** What the first response is given: on the own store, part three's opening and what holds for the thread, the thread's history, this turn's input, then part three's continuation. */
	input: InputItem[];
	/** How each response is asked for, given its input, and holds what a run ends with. */
	shape: TurnShape;
	/** What each response's usage line says of the prompt beside its counts: never a word of it. */
	telemetry?: {
		/** A short hash of the agent's fixed instructions, the prefix every response begins with. */
		prefixHash: string;
		/** The history the turn was given, on a store that bounds it. */
		window?: HistoryWindow;
	};
	serverTools: ProductTools;
	/** The product's controls this client registered and will run. */
	registered: ReadonlySet<string>;
	/** Every control the product defines. */
	controls: ReadonlySet<string>;
	/** The controls the host answers itself, each with its answer (`ClientTool.answer`). */
	settled: ReadonlyMap<string, string>;
	maxSteps: number;
	signal?: AbortSignal;
	/** The person's own Search token, when the turn's knowledge search is the service's tool: every response then carries it as a structured input, which the service puts on the tool's calls. */
	searchToken?: string;
	/** Azure AI Search asked directly whether it refuses that token (`ServiceKnowledgeBase.personTokenRefused`): asked once, when the service fails a response on its tool's call. */
	personTokenRefused?: () => Promise<boolean>;
	/** The documents a result of the service's own knowledge-base tool handed the model, when the turn has that tool. */
	serviceSources?: (
		output: string,
	) => DocumentSource[] | Promise<DocumentSource[]>;
	/** Whether the thread ended under the turn: asked before each further step, and a yes is the turn's end. */
	ended?: () => Promise<boolean>;
	/** The version went missing under the turn (a prune): the version to use instead. */
	reensure(): Promise<string>;
	emit(event: TurnEvent): void;
}

export type LoopResult =
	| {
			kind: "finished";
			reason: string;
			usage: TurnUsage;
			/** Everything the model said this turn, for the memory store. */
			text: string;
			/** What the turn wrote, in order, for the history. */
			written: InputItem[];
			/** Every response the turn made, in order. */
			responseIds: string[];
			/** Whether a control of the browser's is left to answer. */
			awaitingClient: boolean;
			/** The documents the backend's tools handed the model, each once, in the order they first did. */
			sources: DocumentSource[];
	  }
	| {
			kind: "failed";
			event: Extract<TurnEvent, { type: "error" }>;
			written: InputItem[];
			responseIds: string[];
	  };

/**
 * Where part three goes, by what the service keeps of the input. The model
 * caches a prompt by exact prefix, and writes and reads that cache only at
 * the end of a message — never inside the instructions — so a change
 * anywhere in them, the date's or the screen's, misses everything after it,
 * the history included.
 *
 * On a turn whose service keeps nothing (`store: false`), the instructions
 * carry only the date and the language directive of part three
 * (`leading`), so they are the same for everyone with that language on that
 * day, and the language stands in the instructions: there it holds against
 * a question asked in another language and gives way only to a person who
 * asks to switch. The input opens with a developer message of the same
 * words for everyone ({@link PERSONALIZATION_OPENING}), whose end is an
 * explicit cache breakpoint when `breakpoint` says so: a first request — a
 * new thread's, another person's, or the first after a cut — reads the
 * agent's whole instructions from the cache. Then `stable`, as a developer
 * message of its own: who they are and what holds for the thread's window.
 * Last, after the person's latest message or the browser's answers,
 * `volatile`: the thread's tail and the screen, closed by a line repeating
 * the language. None of the three is kept: the history keeps
 * `prepared.keep` and what the responses wrote, and every later step gives
 * them again in the same places (`TurnShape.next`).
 *
 * On a turn stored in a conversation of the service's, input is kept, so
 * part three stays in the instructions, all but the screen: the date, who
 * they are, what is remembered and the language change rarely, and each
 * change misses the cache once. The screen goes into the person's own
 * message, as a second text part, only when it differs from the one last
 * sent on the thread (`screenSent`, a hash of it); on a turn of the
 * browser's answers, which has no words of the person's, as a developer
 * message after them. The conversation then keeps it, and it reads as part
 * of no message's words (`itemText`, `saidLines`). A screen gone empty is
 * said once ({@link LIVE_CONTEXT_CLEARED}), so the last one is not read as
 * still there. The service truncates a long conversation from its oldest
 * items (`truncation: "auto"`) and says nothing of it, so an unchanged
 * screen is sent again once {@link SCREEN_RESEND_TURNS} turns have passed
 * since it last was: the thread keeps the hash and that count, `hash:n`.
 * The answer's `screenSent` is what to keep once the turn has finished;
 * absent, nothing changes; `screenCarried` says the input carries the
 * screen. A turn that carried one and ended any other way keeps
 * {@link SCREEN_UNSURE}, since the conversation may hold its input or not,
 * and the next turn sends the screen again.
 */
export function placePersonalization(
	parts: Pick<
		SystemPromptParts,
		"leading" | "stable" | "volatile" | "unscreened" | "screen"
	>,
	prepared: { input: InputItem[]; shape: TurnShape },
	options: { breakpoint: boolean; screenSent?: string },
): Pick<LoopContext, "personalization" | "input"> & ScreenToKeep {
	if (prepared.shape.fields.store)
		return screenedTurn(parts, prepared.input, options.screenSent ?? "");
	const developer = (text: string, breakpoint = false): DeveloperNoteItem => ({
		type: "message",
		role: "developer",
		content: [
			{
				type: "input_text",
				text,
				...(breakpoint
					? { prompt_cache_breakpoint: { mode: "explicit" } as const }
					: {}),
			},
		],
	});
	return {
		personalization: parts.leading,
		input: [
			developer(PERSONALIZATION_OPENING, options.breakpoint),
			...(parts.stable ? [developer(parts.stable)] : []),
			...prepared.input,
			...(parts.volatile ? [developer(parts.volatile)] : []),
		],
	};
}

/** What a thread keeps when it cannot tell which screen its conversation holds: never a hash, never empty, so the next turn sends the screen whatever it is. */
export const SCREEN_UNSURE = "unsure";

/**
 * How many turns an unchanged screen goes unsent on the service's
 * conversations before it is sent again, in case the service truncated the
 * message that carried it.
 * ponytail: a fixed count, not the service's truncation, which it does not
 * report; a thread whose turns are long enough to be truncated within this
 * many turns can still lose the screen until the count runs out.
 */
export const SCREEN_RESEND_TURNS = 20;

/** What a turn on the service's conversations keeps of the screen once it finished, and whether its input carries the screen. */
type ScreenToKeep = { screenSent?: string; screenCarried?: boolean };

/** A short hash of the screen's block, or empty for none: what a thread keeps of the screen it last sent. */
function screenHash(screen: string): string {
	return screen
		? createHash("sha256").update(screen).digest("hex").slice(0, 16)
		: "";
}

/** A turn on the service's conversations: part three less the screen in the instructions, and the screen in the person's message when it changed. */
function screenedTurn(
	parts: Pick<SystemPromptParts, "unscreened" | "screen">,
	input: InputItem[],
	screenSent: string,
): Pick<LoopContext, "personalization" | "input"> & ScreenToKeep {
	const personalization = parts.unscreened;
	const hash = screenHash(parts.screen);
	const said = input.findLastIndex(
		(item) =>
			item.type === "message" &&
			item.role === "user" &&
			typeof item.content === "string",
	);
	const [held = "", count] = screenSent.split(":");
	const turns = Number(count ?? 0) + 1;
	// No screen is nothing a truncation can take: it is not counted.
	if (hash === held && !hash) return { personalization, input };
	if (hash === held && turns < SCREEN_RESEND_TURNS)
		return { personalization, input, screenSent: `${hash}:${turns}` };
	const text = parts.screen || LIVE_CONTEXT_CLEARED;
	// The browser's answers, with no words of the person's: the screen a control just changed, after them.
	if (said < 0)
		return {
			personalization,
			input: [
				...input,
				{
					type: "message",
					role: "developer",
					content: [{ type: "input_text", text }],
				},
			],
			screenSent: hash,
			screenCarried: true,
		};
	const message = input[said] as MessageItem & { content: string };
	const screened: MessageItem = {
		...message,
		content: [
			{ type: "input_text", text: message.content },
			{ type: "input_text", text },
		],
	};
	return {
		personalization,
		input: input.map((item, i) => (i === said ? screened : item)),
		screenSent: hash,
		screenCarried: true,
	};
}

/**
 * Whether the model refused an explicit cache breakpoint in this process,
 * as a model before GPT-5.6 does: none is sent again until it restarts.
 */
let breakpointsRefused = false;

/** For a test that made the model refuse them: breakpoints are sent again. */
export function resetCacheBreakpoints(): void {
	breakpointsRefused = false;
}

/** A refusal of the request that names the breakpoint's own parameter, not another of the prompt cache's: a model that takes no explicit breakpoint. */
function refusesBreakpoint(err: unknown): boolean {
	return (
		hasStatus(err, 400) &&
		/prompt_cache_breakpoint/i.test(String((err as Error | undefined)?.message))
	);
}

/** Whether any developer message of the input names a cache breakpoint. */
function hasBreakpoint(input: readonly InputItem[]): boolean {
	return input.some(
		(item) =>
			item.type === "message" &&
			item.role === "developer" &&
			item.content.some((part) => part.prompt_cache_breakpoint),
	);
}

/** The input with every explicit cache breakpoint taken off, its words as they were. */
function withoutBreakpoints(input: readonly InputItem[]): InputItem[] {
	return input.map((item) =>
		item.type === "message" && item.role === "developer"
			? {
					...item,
					content: item.content.map(
						({ prompt_cache_breakpoint: _, ...part }) => part,
					),
				}
			: item,
	);
}

/** A tool's result as the model reads it: a string as it is, anything else as JSON. */
export function outputText(value: unknown): string {
	return typeof value === "string" ? value : JSON.stringify(value ?? null);
}

function output(callId: string, value: unknown): FunctionCallOutputItem {
	return {
		type: "function_call_output",
		call_id: callId,
		output: outputText(value),
	};
}

/**
 * One of the backend's tools, its arguments validated before it runs, inside
 * the turn's scope: a failure is an answer the model reads. A typed turn's
 * loop and a live session's calls run their tools through this one door.
 */
export async function runProductTool(
	tools: ProductTools,
	scope: TurnScope,
	call: Pick<FunctionCall, "name" | "arguments">,
	signal?: AbortSignal,
): Promise<{ result: unknown; isError: boolean }> {
	const tool = tools[call.name];
	if (!tool) return { result: { error: "not_available" }, isError: true };
	let args: unknown;
	try {
		args = JSON.parse(call.arguments || "{}");
	} catch {
		return { result: { error: "invalid_arguments" }, isError: true };
	}
	const parsed = tool.parameters.safeParse(args);
	if (!parsed.success)
		return {
			result: { error: "invalid_arguments", issues: parsed.error.issues },
			isError: true,
		};
	try {
		return {
			result: await runInTurnScope(scope, () =>
				tool.execute(parsed.data, { signal }),
			),
			isError: false,
		};
	} catch (err) {
		console.error(
			`[agent] the tool "${call.name}" failed:`,
			(err as Error).message,
		);
		return { result: { error: "tool_failed" }, isError: true };
	}
}

/**
 * One step's response. Refused because it names a cache breakpoint, as a
 * model before GPT-5.6 refuses one, the step is asked again without, once.
 * When that ask is answered, the refusal is reported the first time and no
 * breakpoint is sent again in this process, so a setting left on for an
 * older model costs one refused request, never a turn; one that fails too
 * leaves breakpoints on, since the refusal may not have been theirs.
 */
async function* stepEvents(
	ctx: LoopContext,
	input: InputItem[],
	wordsOnly: boolean,
) {
	const body = (version: string, bare = breakpointsRefused) => ({
		agent_reference: { type: "agent_reference", name: ctx.agent.name, version },
		input: bare ? withoutBreakpoints(input) : input,
		...ctx.shape.fields,
		...(wordsOnly ? { tool_choice: "none" } : {}),
		truncation: "auto",
		structured_inputs: {
			[PERSONALIZATION_INPUT]: ctx.personalization,
			...(ctx.searchToken ? { [SEARCH_TOKEN_INPUT]: ctx.searchToken } : {}),
		},
	});
	const ask = async function* (version: string) {
		const sent = body(version);
		try {
			yield* streamResponse(sent, ctx.signal);
		} catch (err) {
			// Decided by the request this step sent, not by the flag another turn may have set since.
			if (!hasBreakpoint(sent.input) || !refusesBreakpoint(err)) throw err;
			yield* streamResponse(body(version, true), ctx.signal);
			if (!breakpointsRefused) {
				breakpointsRefused = true;
				problems.report("agent.turn.cache_breakpoint_refused", {});
				console.warn(
					"[agent] the model refused an explicit prompt cache breakpoint; none is sent again until the process restarts:",
					(err as Error).message,
				);
			}
		}
	};
	try {
		yield* ask(ctx.agent.version);
	} catch (err) {
		// A version pruned under a replica that still pinned it: made again once.
		if (!hasStatus(err, 404)) throw err;
		ctx.agent.version = await ctx.reensure();
		yield* ask(ctx.agent.version);
	}
}

/**
 * What one result of the service's own knowledge-base tool named, or
 * nothing when it could not be read. A result that holds something and
 * names no document is said: the documents are read from a shape the
 * service does not document, and one that changed would otherwise show only
 * as answers with nothing under them. The result is the library's text, so
 * its length is logged and never the result.
 */
export async function serviceSourcesOf(
	output: string,
	read: (output: string) => DocumentSource[] | Promise<DocumentSource[]>,
): Promise<DocumentSource[]> {
	let named: DocumentSource[] = [];
	try {
		named = await read(output);
	} catch {}
	if (!named.length && !holdsNothing(output))
		console.warn(
			`[agent] a result of the service's knowledge-base tool (${output.length} characters) named no document: no source is shown for it, and the shape the service writes its results in may have changed`,
		);
	return named;
}

/** Whether a tool's result is one that found nothing: blank, or JSON that holds only empty lists. */
function holdsNothing(output: string): boolean {
	try {
		const result: unknown = JSON.parse(output);
		return result && typeof result === "object"
			? Object.values(result).every((v) => Array.isArray(v) && !v.length)
			: !result;
	} catch {
		return !output.trim();
	}
}

/** What a tool's answer named, or nothing when it failed or the tool names no document: a typed turn's call or a live session's. */
export function sourcesOf(
	tools: ProductTools,
	name: string,
	answer: { result: unknown; isError: boolean },
): DocumentSource[] {
	const tool = tools[name];
	if (answer.isError || !tool?.sources) return [];
	try {
		return tool.sources(answer.result);
	} catch {
		return [];
	}
}

/** What a turn is told when its thread was deleted under it. */
function threadEnded(): Extract<TurnEvent, { type: "error" }> {
	return { type: "error", code: "turn.failed" };
}

export async function runLoop(ctx: LoopContext): Promise<LoopResult> {
	const usage = { inputTokens: 0, outputTokens: 0 };
	const written: InputItem[] = [];
	const responseIds: string[] = [];
	const said: string[] = [];
	const sources: DocumentSource[] = [];
	let firstContentAt: number | null = null;
	const read: ReadOptions = {
		emit(event) {
			if (
				firstContentAt === null &&
				(event.type === "text" || event.type === "reasoning")
			)
				firstContentAt = performance.now();
			ctx.emit(event);
		},
		runsOn: (name) => (ctx.registered.has(name) ? "client" : "server"),
		signal: ctx.signal,
	};
	let input = ctx.input;
	const tokenRefused = ctx.personTokenRefused;
	// Set after a step that wrote nothing and called a control this client
	// cannot run, or that hit the step limit wordless: the next step may not
	// call anything, so the turn ends in words rather than in silence.
	let wordsOnly = false;
	for (let step = 0; ; step++) {
		if (step > 0 && (await ctx.ended?.()))
			return { kind: "failed", event: threadEnded(), written, responseIds };
		const startedAt = performance.now();
		firstContentAt = null;
		// Never throws: a stream that breaks is a response that failed.
		const response = await readResponse(stepEvents(ctx, input, wordsOnly), {
			...read,
			searchAsPerson: !!ctx.searchToken,
			personTokenRefused:
				tokenRefused && (() => runInTurnScope(ctx.scope, tokenRefused)),
		});
		if (response.responseId) responseIds.push(response.responseId);
		written.push(...response.items);
		if (response.usage)
			emitUsage({
				kind: "chat",
				provider: "foundry-agent-service",
				model: `${ctx.agent.name}:${ctx.agent.version}`,
				inputTokens: response.usage.inputTokens,
				outputTokens: response.usage.outputTokens,
				cachedInputTokens: response.usage.cachedInputTokens,
				cacheWriteTokens: response.usage.cacheWriteTokens,
				prefixHash: ctx.telemetry?.prefixHash,
				historyItems: ctx.telemetry?.window?.items,
				historyChars: ctx.telemetry?.window?.chars,
				historyTruncated: ctx.telemetry?.window?.truncated,
				finishReason:
					response.end.kind === "completed" ? response.end.reason : "error",
				ttftMs: firstContentAt === null ? null : firstContentAt - startedAt,
				durationMs: performance.now() - startedAt,
			});
		usage.inputTokens += response.usage?.inputTokens ?? 0;
		usage.outputTokens += response.usage?.outputTokens ?? 0;
		if (response.text) said.push(response.text);
		const serviceSources = ctx.serviceSources;
		if (serviceSources)
			for (const output of response.toolOutputs)
				sources.push(
					...(await serviceSourcesOf(output, (result) =>
						runInTurnScope(ctx.scope, () => serviceSources(result)),
					)),
				);
		if (response.end.kind === "failed")
			return {
				kind: "failed",
				event: response.end.event,
				written,
				responseIds,
			};

		const outputs: FunctionCallOutputItem[] = [];
		let awaitingClient = false;
		let refusedControl = false;
		for (const call of response.calls) {
			if (ctx.registered.has(call.name)) {
				// Answered here, and announced to nobody: the client runs a call
				// it was given no result for, and the host leaves out any it sends.
				const settled = ctx.settled.get(call.name);
				if (settled === undefined) awaitingClient = true;
				else outputs.push(output(call.callId, settled));
				continue;
			}
			if (ctx.controls.has(call.name)) refusedControl = true;
			// Asked before each call: a thread that ended runs no further tool as the person.
			if (await ctx.ended?.())
				return { kind: "failed", event: threadEnded(), written, responseIds };
			const answer = ctx.controls.has(call.name)
				? { result: JSON.parse(NOT_AVAILABLE_OUTPUT), isError: true }
				: await runProductTool(ctx.serverTools, ctx.scope, call, ctx.signal);
			ctx.emit({
				type: "tool-result",
				id: call.callId,
				name: call.name,
				result: answer.result,
				isError: answer.isError,
				runsOn: "server",
			});
			sources.push(...sourcesOf(ctx.serverTools, call.name, answer));
			outputs.push(output(call.callId, answer.result));
		}
		written.push(...outputs);

		const finished = (reason: string): LoopResult => ({
			kind: "finished",
			reason,
			usage,
			text: said.join("\n\n"),
			written,
			responseIds,
			awaitingClient,
			sources: uniqueSources(sources),
		});
		if (outputs.length === 0)
			return finished(awaitingClient ? "tool-calls" : response.end.reason);
		// A response that only drove the stage with controls answered here is
		// complete once the run has its words, in this response or an earlier
		// one: a control's answer is a status line, not something the model
		// reads to finish. Asked again, it can restate the whole reply, which
		// would then stream twice and be kept twice. A control whose answer
		// has words did what was asked for, so it is a reply with none said;
		// one answered with nothing only closes a reply, so called before any
		// words the model is asked for them.
		const onlyControls = response.calls.every((call) =>
			ctx.controls.has(call.name),
		);
		const complete =
			onlyControls &&
			!awaitingClient &&
			!refusedControl &&
			(said.length > 0 ||
				response.calls.some((call) => ctx.settled.get(call.name)));
		// Nothing said yet and nobody else to answer: one more step, without
		// tools, rather than a turn that ends with no words.
		const wordless =
			!complete && !awaitingClient && said.length === 0 && !wordsOnly;
		if (wordless && (refusedControl || step + 1 >= ctx.maxSteps)) {
			wordsOnly = true;
			input = ctx.shape.next(ctx.input, written, outputs);
			continue;
		}
		// So is one that wrote its words and called a control this client
		// lacks. With a control still the browser's to answer, what is in
		// hand is held and the run ends for it.
		const ending =
			complete || (onlyControls && response.text)
				? "stop"
				: awaitingClient || step + 1 >= ctx.maxSteps
					? "max-steps"
					: null;
		if (ending) {
			try {
				await ctx.shape.hold(outputs);
			} catch (err) {
				return {
					kind: "failed",
					event: failureEvent(err, "append"),
					written,
					responseIds,
				};
			}
			return finished(awaitingClient ? "tool-calls" : ending);
		}
		input = ctx.shape.next(ctx.input, written, outputs);
	}
}

/**
 * The events a turn's stream ends with: the documents the reply drew on —
 * of everything retrieved, the ones its words name, or all when it names
 * none — once, then `finish`. The one place the chips are decided, for
 * both retrieval engines.
 */
export function finishEvents(
	result: Extract<LoopResult, { kind: "finished" }>,
	retrieved: readonly DocumentSource[],
): TurnEvent[] {
	const sources = namedSources(result.text, retrieved);
	return [
		...(sources.length ? [{ type: "sources", sources } as TurnEvent] : []),
		{ type: "finish", reason: result.reason, usage: result.usage },
	];
}
