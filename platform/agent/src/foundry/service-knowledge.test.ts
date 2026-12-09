import { afterAll, beforeAll, expect, test } from "bun:test";
import { REDIS_AVAILABLE } from "@platform/redis/testing";
import { z } from "zod";
import type { TurnEvent, TurnInput } from "../index";
import {
	type AgentProduct,
	productTool,
	type ServiceKnowledgeBase,
} from "../index";
import type { FoundryAgentHost } from "./host";
import type { FakeFoundry } from "./testing/fake-foundry";
import { foundryParityFactory } from "./testing/parity-factory";

/**
 * The knowledge base as the service's own tool, on the stand-in service:
 * what each agent's version carries when the product hands the search over
 * and when it does not, how the person's Search token reaches a turn's
 * responses, and what a turn with no token of the person's comes to.
 */

const SEARCH = "librarySearch";
const STEPS = "steps";
const VOICE_AGENT = "sample-voice";
const BASE: ServiceKnowledgeBase = {
	replaces: SEARCH,
	serverUrl:
		"https://svc.search.windows.net/knowledgebases/chunks-kb/mcp?api-version=2026-10-01",
	connection: "knowledge-base",
};
const MCP_TOOL = {
	type: "mcp",
	server_label: "knowledge-base",
	server_url: BASE.serverUrl,
	require_approval: "never",
	allowed_tools: ["knowledge_base_retrieve"],
	project_connection_id: "knowledge-base",
	headers: { "x-ms-query-source-authorization": "{{search_auth_token}}" },
};

/** What the product's hook answers now; a test edits it as a change of the setting would. */
let handedOver: ServiceKnowledgeBase | null = null;

const product: AgentProduct = {
	agentId: "sample",
	serviceName: "sample-agent",
	toolKeys: [SEARCH, STEPS],
	persona: async () => "# CORE IDENTITY\nYou are the sample assistant.",
	guardrails: () => "Decline.",
	behaviour: ({ surface }) => `On the ${surface} surface, answer in one line.`,
	tools: ({ enabledTools }) =>
		Object.fromEntries(
			Object.entries({
				[SEARCH]: productTool({
					description: "Search the library.",
					parameters: z.object({ query: z.string() }),
					execute: async () => [],
				}),
				[STEPS]: productTool({
					description: "Take one more step.",
					parameters: z.object({}),
					execute: async () => "stepped",
				}),
			}).filter(([key]) => enabledTools.includes(key)),
		),
	knowledgeBase: async () => handedOver,
	clientTools: [
		{
			name: "showShelf",
			description: "Light up a shelf.",
			parameters: { type: "object", properties: {} },
		},
	],
	voice: {
		agentId: VOICE_AGENT,
		surface: "live",
		languages: {
			codes: ["en"],
			isLocale: (value) => value === "en",
			languageName: () => "English",
			accent: () => "en-US",
		},
		audio: async () => ({
			voices: { base: "base-voice", premium: "hd-voice" },
			language: "stated",
		}),
	},
};

/** A token as the identity provider shapes one, unsigned: only what it says of itself is read here. */
function tokenOf(oid: string, lifeMs: number): string {
	const part = (value: object) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${part({ alg: "none" })}.${part({ oid, aud: "https://search.azure.com", exp: Math.floor((Date.now() + lifeMs) / 1000) })}.sig`;
}

const HOUR = 60 * 60_000;

const factory = foundryParityFactory({ memory: "own" });
const t = test.skipIf(!REDIS_AVAILABLE);
let host: FoundryAgentHost;
let fake: FakeFoundry;
let me = "";

beforeAll(async () => {
	if (!REDIS_AVAILABLE) return;
	host = (await factory.create(product)) as FoundryAgentHost;
	fake = factory.fake();
	await host.start();
	({ resourceId: me } = await factory.person());
	factory.answer("On the second shelf.");
});

afterAll(async () => {
	if (!REDIS_AVAILABLE) return;
	await host.stop();
	await factory.teardown();
});

function turn(threadId: string, searchToken?: string | null): TurnInput {
	return {
		resourceId: me,
		threadId,
		messages: [
			{ id: crypto.randomUUID(), role: "user", content: "Where is the atlas?" },
		],
		surface: "web",
		languageName: "English",
		caller: { oid: me, groups: [], tier: "base", searchToken },
	};
}

async function drain(
	outcome: Awaited<ReturnType<FoundryAgentHost["startTurn"]>>,
) {
	const events: TurnEvent[] = [];
	if (outcome.kind !== "started") return events;
	const reader = outcome.events.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return events;
		events.push(value);
	}
}

/** The newest response asked of the agent: a thread's name is asked of a model too, and is not one. */
const lastTurn = () =>
	fake
		.turns()
		.filter((seen) => seen.agent.name === "sample")
		.at(-1);
const toolsOf = (name: string, version: string) =>
	((
		fake.state.agents.get(name)?.find((v) => v.version === version)
			?.definition as { tools?: Record<string, unknown>[] }
	)?.tools ?? []) as Record<string, unknown>[];
const namesOf = (tools: Record<string, unknown>[]) =>
	tools.map((tool) => String(tool.name ?? tool.type));

/** The Search token a response carried as its structured input, or undefined for none. */
const tokenIn = (seen: { body: Record<string, unknown> } | undefined) =>
	(seen?.body.structured_inputs as Record<string, unknown> | undefined)
		?.search_auth_token;

t(
	"while the backend searches, a turn runs on a version holding its function, and no response carries the person's token, whatever was forwarded",
	async () => {
		const forwarded = tokenOf(me, HOUR);
		await drain(await host.startTurn(turn("thread-own", forwarded)));
		const seen = lastTurn();
		expect(namesOf(toolsOf("sample", seen?.agent.version ?? ""))).toEqual([
			"showShelf",
			SEARCH,
			STEPS,
		]);
		expect(JSON.stringify(seen?.body)).not.toContain(forwarded);
	},
);

t(
	"handed over, a turn runs on a version holding the service's tool in place of the backend's function, and every response carries the person's Search token as issued, on both history stores",
	async () => {
		handedOver = BASE;
		try {
			for (const store of ["own", "foundry"] as const) {
				const undo = factory.editAgent({ history: { store } });
				try {
					const mine = tokenOf(me, HOUR);
					const before = fake.turns().length;
					fake.script({ calls: [{ id: "call_steps", name: STEPS, args: {} }] });
					const events = await drain(
						await host.startTurn(turn(`thread-handed-${store}`, mine)),
					);
					expect(events.at(-1)?.type, store).toBe("finish");
					const asked = fake
						.turns()
						.slice(before)
						.filter((seen) => seen.agent.name === "sample");
					// Two responses: the call, then the words. Both carry the token, with no scheme before it.
					expect(asked.map(tokenIn), store).toEqual([mine, mine]);
					// A thread the service keeps is answered in its conversation, the backend's own.
					expect("conversation" in (asked[0]?.body ?? {}), store).toBe(
						store === "foundry",
					);
					const tools = toolsOf("sample", asked[0]?.agent.version ?? "");
					expect(namesOf(tools), store).toEqual(["showShelf", "mcp", STEPS]);
					expect(tools.find((tool) => tool.type === "mcp")).toEqual(MCP_TOOL);
				} finally {
					undo();
				}
			}
		} finally {
			handedOver = null;
		}
	},
);

t(
	"handed over, a turn with no token of the person's keeps the backend's function, which refuses by name: the service's tool is never asked with an empty token",
	async () => {
		handedOver = BASE;
		try {
			for (const [threadId, token] of [
				["thread-none", undefined],
				["thread-theirs", tokenOf("somebody-else", HOUR)],
				["thread-spent", tokenOf(me, 5_000)],
			] as const) {
				const events = await drain(await host.startTurn(turn(threadId, token)));
				expect(events.at(-1)?.type, threadId).toBe("finish");
				const seen = lastTurn();
				expect(
					namesOf(toolsOf("sample", seen?.agent.version ?? "")),
					threadId,
				).toEqual(["showShelf", SEARCH, STEPS]);
				expect(tokenIn(seen), threadId).toBeUndefined();
			}
		} finally {
			handedOver = null;
		}
	},
);

t(
	"the deploy's step makes the typed agent's version for the route chosen and leaves the voice agent on the backend's function, once however often it runs, and puts the function back when switched",
	async () => {
		const own = await host.prime(["web", "live"]);
		const spokenTools = ["showShelf", SEARCH, STEPS];
		expect(namesOf(toolsOf(VOICE_AGENT, own.voice.cascade ?? ""))).toEqual(
			spokenTools,
		);

		handedOver = BASE;
		try {
			const handed = await host.prime(["web", "live"]);
			expect(namesOf(toolsOf("sample", handed.versions[0] ?? ""))).toEqual([
				"showShelf",
				"mcp",
				STEPS,
			]);
			// A live session's search stays the backend's: the same voice version, with its function.
			expect(handed.voice).toEqual(own.voice);
			expect(namesOf(toolsOf(VOICE_AGENT, handed.voice.cascade ?? ""))).toEqual(
				spokenTools,
			);
			// Again, and from a host that remembers nothing: the same versions, nothing made twice.
			const versions = () => [
				fake.state.agents.get("sample")?.length,
				fake.state.agents.get(VOICE_AGENT)?.length,
			];
			const made = versions();
			expect(await host.prime(["web", "live"])).toMatchObject({
				versions: handed.versions,
				voice: handed.voice,
			});
			const { createFoundryAgentHost } = await import("./host");
			expect(
				await createFoundryAgentHost(product).prime(["web", "live"]),
			).toMatchObject({ versions: handed.versions, voice: handed.voice });
			expect(versions()).toEqual(made);
		} finally {
			handedOver = null;
		}
		// Switched back: the versions that hold the backend's function are current again.
		expect(await host.prime(["web", "live"])).toMatchObject({
			versions: own.versions,
			voice: own.voice,
		});
	},
);

t(
	"handed over, a live session still searches through the backend's function",
	async () => {
		handedOver = BASE;
		try {
			const bound = await host.liveVoiceBinding(me, "thread-voice", {
				sessionId: "voice",
				maxSessionSeconds: 3600,
				tier: "base" as const,
				locale: "en",
				caller: { oid: me, groups: [], tier: "base" as const },
			});
			if (bound.kind !== "bound") throw new Error("not bound");
			expect(bound.binding.tools.onServer(SEARCH)).toBe(true);
			expect(namesOf(toolsOf(VOICE_AGENT, bound.binding.version))).toEqual([
				"showShelf",
				SEARCH,
				STEPS,
			]);
			await host.settleLiveVoice(me, "thread-voice", {
				sessionId: "voice",
				spoken: [],
			});
		} finally {
			handedOver = null;
		}
	},
);
