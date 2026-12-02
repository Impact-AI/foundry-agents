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
import { FAKE_RAI_POLICY, type FakeFoundry } from "./testing/fake-foundry";
import { foundryParityFactory } from "./testing/parity-factory";

/**
 * The knowledge base as the service's own tool, on the stand-in service:
 * what each agent's version carries when the product hands the search over
 * and when it does not, whose bearer a turn's responses and a live
 * session's socket are asked with, and what a turn with no token of the
 * person's comes to.
 */

const SEARCH = "librarySearch";
const STEPS = "steps";
const VOICE_AGENT = "sample-voice";
const TOOL_POLICY = FAKE_RAI_POLICY.replace("default-indirect", "tool-results");
const BASE: ServiceKnowledgeBase = {
	replaces: SEARCH,
	serverUrl:
		"https://svc.search.windows.net/knowledgebases/chunks-kb/mcp?api-version=2026-10-01",
	connection: "knowledge-base",
	raiPolicy: TOOL_POLICY,
};
const MCP_TOOL = {
	type: "mcp",
	server_label: "knowledge-base",
	server_url: BASE.serverUrl,
	require_approval: "never",
	allowed_tools: ["knowledge_base_retrieve"],
	project_connection_id: "knowledge-base",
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
	return `${part({ alg: "none" })}.${part({ oid, aud: "https://ai.azure.com", exp: Math.floor((Date.now() + lifeMs) / 1000) })}.sig`;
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

function turn(threadId: string, foundryToken?: string | null): TurnInput {
	return {
		resourceId: me,
		threadId,
		messages: [
			{ id: crypto.randomUUID(), role: "user", content: "Where is the atlas?" },
		],
		surface: "web",
		languageName: "English",
		caller: { oid: me, groups: [], tier: "base", foundryToken },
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

t(
	"while the backend searches, a turn runs on a version holding its function and is asked as the backend's identity, whatever token was forwarded",
	async () => {
		const forwarded = tokenOf(me, HOUR);
		await drain(await host.startTurn(turn("thread-own", forwarded)));
		const seen = lastTurn();
		expect(namesOf(toolsOf("sample", seen?.agent.version ?? ""))).toEqual([
			"showShelf",
			SEARCH,
			STEPS,
		]);
		expect(seen?.bearer).toBeTruthy();
		expect(seen?.bearer).not.toBe(forwarded);
		expect(seen?.route).toBe("project");
	},
);

t(
	"handed over, a turn runs on a version holding the service's tool in place of the backend's function, and every response is asked with the person's own token",
	async () => {
		handedOver = BASE;
		try {
			const mine = tokenOf(me, HOUR);
			const before = fake.turns().length;
			fake.script({ calls: [{ id: "call_steps", name: STEPS, args: {} }] });
			const events = await drain(
				await host.startTurn(turn("thread-handed", mine)),
			);
			expect(events.at(-1)?.type).toBe("finish");
			const asked = fake.turns().slice(before);
			// Two responses: the call, then the words. Both the person's.
			expect(asked).toHaveLength(2);
			expect(asked.map((seen) => seen.bearer)).toEqual([mine, mine]);
			// On the agent's own endpoint, which asks a person for no right over the project.
			expect(asked.map((seen) => seen.route)).toEqual(["agent", "agent"]);
			const tools = toolsOf("sample", asked[0]?.agent.version ?? "");
			expect(namesOf(tools)).toEqual(["showShelf", "mcp", STEPS]);
			expect(tools.find((tool) => tool.type === "mcp")).toEqual(MCP_TOOL);
			// The token is the call's credential and nothing else: not an input, not in the body.
			expect(JSON.stringify(asked[0]?.body)).not.toContain(mine);
		} finally {
			handedOver = null;
		}
	},
);

t(
	"handed over, a turn with no token of the person's is refused by name before a model is asked anything, never answered as the backend's identity",
	async () => {
		handedOver = BASE;
		try {
			for (const [threadId, token, reason] of [
				["thread-none", undefined, "foundry_token_missing"],
				[
					"thread-theirs",
					tokenOf("somebody-else", HOUR),
					"foundry_token_missing",
				],
				["thread-spent", tokenOf(me, 5_000), "foundry_token_expired"],
			] as const) {
				const before = fake.turns().length;
				const outcome = await host.startTurn(turn(threadId, token));
				expect(outcome, threadId).toEqual({
					kind: "refused",
					refusal: { code: "caller.refused", status: 403, reason },
				});
				expect(fake.turns().length, threadId).toBe(before);
			}
			// The claim went back with the refusal: the same thread answers once a token rides along.
			const again = await drain(
				await host.startTurn(turn("thread-none", tokenOf(me, HOUR))),
			);
			expect(again.at(-1)?.type).toBe("finish");
		} finally {
			handedOver = null;
		}
	},
);

t(
	"a thread kept in the service's conversations stays on the backend's search, asked as the backend's identity",
	async () => {
		const undo = factory.editAgent({ history: { store: "foundry" } });
		try {
			handedOver = BASE;
			const mine = tokenOf(me, HOUR);
			await drain(await host.startTurn(turn("thread-conversation", mine)));
			const seen = lastTurn();
			expect(namesOf(toolsOf("sample", seen?.agent.version ?? ""))).toEqual([
				"showShelf",
				SEARCH,
				STEPS,
			]);
			expect(seen?.bearer).not.toBe(mine);
		} finally {
			undo();
			handedOver = null;
		}
	},
);

t(
	"the deploy's step makes the toolbox under the tool guardrail and both agents' versions for the route chosen, once however often it runs, and puts the backend's function back when switched",
	async () => {
		const own = await host.prime(["web", "live"]);
		const voiceOwn = own.voice.cascade ?? "";
		expect(namesOf(toolsOf(VOICE_AGENT, voiceOwn))).toEqual([
			"showShelf",
			SEARCH,
			STEPS,
		]);
		expect(fake.state.toolboxes.size).toBe(0);

		handedOver = BASE;
		try {
			const handed = await host.prime(["web", "live"]);
			const boxes = fake.state.toolboxes.get("knowledge-base") ?? [];
			expect(boxes).toHaveLength(1);
			expect(boxes[0]).toMatchObject({
				tools: [MCP_TOOL],
				policies: { rai_config: { rai_policy_name: TOOL_POLICY } },
			});
			expect(JSON.stringify(boxes[0])).not.toContain("headers");
			expect(namesOf(toolsOf("sample", handed.versions[0] ?? ""))).toEqual([
				"showShelf",
				"mcp",
				STEPS,
			]);
			const spoken = toolsOf(VOICE_AGENT, handed.voice.cascade ?? "");
			expect(namesOf(spoken)).toEqual(["showShelf", STEPS, "toolbox"]);
			expect(spoken.at(-1)).toEqual({
				type: "toolbox",
				toolbox_name: "knowledge-base",
				toolbox_version: "1",
			});
			// Again, and from a host that remembers nothing: the same versions, nothing made twice.
			const versions = () => [
				fake.state.agents.get("sample")?.length,
				fake.state.agents.get(VOICE_AGENT)?.length,
				fake.state.toolboxes.get("knowledge-base")?.length,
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
	"handed over, a live session is bound to the person's own token for its socket, or refused by name; on Voice Live alone the backend's search stays",
	async () => {
		const request = (sessionId: string, foundryToken?: string) => ({
			sessionId,
			maxSessionSeconds: 3600,
			tier: "base" as const,
			locale: "en",
			caller: { oid: me, groups: [], tier: "base" as const, foundryToken },
		});
		const bind = (id: string, token?: string) =>
			host.liveVoiceBinding(me, `thread-${id}`, request(id, token));
		const settle = (id: string) =>
			host.settleLiveVoice(me, `thread-${id}`, { sessionId: id, spoken: [] });

		const own = await bind("voice-own", tokenOf(me, HOUR));
		if (own.kind !== "bound") throw new Error("not bound");
		expect(own.binding).not.toHaveProperty("token");
		expect(own.binding.tools.onServer(SEARCH)).toBe(true);
		await settle("voice-own");

		handedOver = BASE;
		try {
			const mine = tokenOf(me, HOUR);
			const handed = await bind("voice-handed", mine);
			if (handed.kind !== "bound") throw new Error("not bound");
			expect(handed.binding.token).toBe(mine);
			// The search is the service's: no call for it reaches the backend.
			expect(handed.binding.tools.onServer(SEARCH)).toBe(false);
			expect(handed.binding.tools.onServer(STEPS)).toBe(true);
			expect(namesOf(toolsOf(VOICE_AGENT, handed.binding.version))).toEqual([
				"showShelf",
				STEPS,
				"toolbox",
			]);
			await settle("voice-handed");

			for (const [id, token, reason] of [
				["voice-none", undefined, "foundry_token_missing"],
				// A turn's worth of life is not a session's.
				["voice-short", tokenOf(me, 10 * 60_000), "foundry_token_expired"],
			] as const) {
				expect(await bind(id, token), id).toEqual({
					kind: "refused",
					refusal: { code: "caller.refused", status: 403, reason },
				});
				// The thread is not left held by a session that never opened.
				const after = await bind(id, mine);
				expect(after.kind, id).toBe("bound");
				await settle(id);
			}

			const undo = factory.editAgent({ voice: { runtime: "voiceLive" } });
			try {
				const direct = await bind("voice-direct");
				if (direct.kind !== "bound") throw new Error("not bound");
				expect(direct.binding).not.toHaveProperty("token");
				expect(direct.binding.tools.onServer(SEARCH)).toBe(true);
				await settle("voice-direct");
			} finally {
				undo();
			}
		} finally {
			handedOver = null;
		}
	},
);
