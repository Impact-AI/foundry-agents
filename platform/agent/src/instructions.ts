import type { ConfigKey } from "@platform/config";
import {
	composeSystemPromptParts,
	languageDirective,
	type PersonalizationInput,
	type ReplyChannel,
	renderDossierBlock,
	renderIdentityBlock,
	renderLiveContextBlock,
	renderMemoryBlock,
	type SystemPromptParts,
	todayUtc,
} from "@platform/prompt";
import type { PersonBlocks } from "./contract/host";
import type {
	AgentProduct,
	ProductTurn,
	ServiceKnowledgeBase,
} from "./contract/product";
import type { PersonCaches } from "./person/caches";
import {
	type RecentStamps,
	readLastConversation,
} from "./person/last-conversation";
import { readPerson } from "./person/person";
import { agentSettings } from "./settings";
import type { ToolGatingConfig } from "./tool-gating";
import type { TurnScope } from "./turn/scope";

/**
 * Everything the model is told before the first message, assembled per turn
 * through `composeSystemPromptParts` and nowhere else: the product's
 * guardrails, its persona and surface block, then the personalization — the
 * date, who they are, what they wrote, what is remembered about them, when
 * they last talked, what is on their screen, and the language last, because
 * it has to outrank the English above it. The reads run together, so the
 * turn pays for the slowest, and none of them throws: each answers
 * "nothing" instead. Where the memory and the threads live is the host's, so
 * it hands those two reads in; the rest is the same for every host.
 */
export interface PromptDeps {
	caches: PersonCaches;
	/** What is remembered about the person, as statements newest first; null when it cannot be read. */
	memory(resourceId: string): Promise<readonly string[] | null>;
	recentStamps: RecentStamps;
	gating: ConfigKey<ToolGatingConfig>;
}

/**
 * The person's blocks, rendered for the channel: the one path both channels
 * read them through, so a spoken session opens knowing what a typed turn is
 * told. `threadId` is the conversation being had, which the last-conversation
 * stamp skips; a channel that opens a thread of its own passes none.
 */
export async function readPersonBlocks(
	deps: PromptDeps,
	resourceId: string | null,
	threadId: string | null,
	channel: ReplyChannel,
	sent?: MemoryChoice,
): Promise<PersonBlocks> {
	const [person, memory, lastConversationAt, settings] = await Promise.all([
		readPerson(resourceId, deps.caches.person),
		resourceId ? deps.memory(resourceId) : null,
		readLastConversation(
			deps.recentStamps,
			deps.caches.stamps,
			resourceId,
			threadId,
		),
		agentSettings(),
	]);
	const block = memory
		? renderMemoryBlock(memory, settings.memory.maxChars)
		: null;
	return {
		identity: renderIdentityBlock(person.identity),
		// What they stated before what is remembered, so where the two
		// disagree the agent meets their own words first.
		dossier: renderDossierBlock(person.dossier, channel),
		memory: sent ? sent({ statements: memory, block }) : block,
		lastConversationAt,
	};
}

/**
 * What a turn sends of what is remembered, given what was read just now: a
 * typed turn's thread snapshot while it stands (`foundry/memory-snapshot.ts`).
 * Without one, the block read now.
 */
export type MemoryChoice = (fresh: {
	statements: readonly string[] | null;
	block: string | null;
}) => string | null;

/** One turn's prompt, split where an agent version ends, with the shape of turn and the switches its tools are drawn by. */
export interface TurnPrompt {
	parts: SystemPromptParts;
	/** Part three's blocks, rendered: what a channel with a token budget leaves whole blocks of out (`voice-budget.ts`). */
	blocks: PersonalizationInput;
	turn: ProductTurn;
	gating: ToolGatingConfig;
	/** The knowledge base the service asks itself on this turn, in place of the tool it names; null: the product's own tools search. */
	handedOver: ServiceKnowledgeBase | null;
}

export async function composeTurnPrompt(
	product: AgentProduct,
	deps: PromptDeps,
	scope: TurnScope,
	options: {
		channel?: ReplyChannel;
		withheld?: readonly string[];
		/** A knowledge base the product hands to the service: taken up only while the tool it replaces is enabled. */
		handedOver?: ServiceKnowledgeBase | null;
		memory?: MemoryChoice;
	} = {},
): Promise<TurnPrompt> {
	const channel = options.channel ?? "written";
	const [persona, guardrails, gating, person] = await Promise.all([
		product.persona(),
		product.guardrails(channel),
		deps.gating.read(),
		readPersonBlocks(
			deps,
			scope.resourceId,
			scope.threadId,
			channel,
			options.memory,
		),
	]);
	// A tool withheld from this turn is gone from its version and its words alike.
	const withheld = options.withheld ?? [];
	const enabledTools = gating.enabledTools.filter(
		(key) => !withheld.includes(key),
	);
	// Switched off under its key, neither the product's search nor the service's is offered.
	const handedOver =
		options.handedOver && enabledTools.includes(options.handedOver.replaces)
			? options.handedOver
			: null;
	const turn: ProductTurn = {
		surface: scope.surface,
		enabledTools,
		...(handedOver ? { handedOver: [handedOver.replaces] } : {}),
	};
	const blocks: PersonalizationInput = {
		today: todayUtc(),
		...person,
		liveContext: renderLiveContextBlock(
			scope.liveContext.map((line) => `${line.label}: ${line.value}`),
		),
		language: languageDirective(scope.languageName, {
			properNouns: product.properNouns,
		}),
		languageName: scope.languageName,
	};
	return {
		turn,
		gating,
		handedOver,
		blocks,
		parts: composeSystemPromptParts({
			guardrails,
			persona,
			behaviour: product.behaviour(turn),
			personalization: blocks,
		}),
	};
}
