import { afterEach, beforeEach, expect, test } from "bun:test";
import { configure } from "@platform/llm/testing";
import { z } from "zod";
import { productTool } from "../contract/product";
import { DEFAULT_AGENT_SETTINGS } from "../settings";
import { agentDefinition } from "./definition";

let restore = () => {};
beforeEach(() => {
	restore = configure({
		AZURE_OPENAI_RESOURCE_NAME: "account",
		AZURE_OPENAI_CHAT_DEPLOYMENT: "chat",
	});
});
afterEach(() => restore());

const search = productTool({
	description: "Search the library.",
	parameters: z.object({ query: z.string() }),
	execute: async () => [],
});
const lookup = productTool({
	description: "Look a record up.",
	parameters: z.object({ id: z.string() }),
	execute: async () => null,
});

test("web search is the service's tool, and every backend tool is a function tool", async () => {
	const definition = await agentDefinition({
		fixed: "Be brief.",
		clientTools: [],
		serverTools: { search, lookup },
		webSearch: true,
		settings: DEFAULT_AGENT_SETTINGS,
	});
	expect(definition.tools.map((t) => ("name" in t ? t.name : t.type))).toEqual([
		"web_search",
		"search",
		"lookup",
	]);
});

test("a prompt agent's version carries the knowledge base as the service's mcp tool under the connection, its one header the person's Search token as a required structured input; without it, neither", async () => {
	const input = {
		fixed: "Be brief.",
		clientTools: [],
		serverTools: { lookup },
		webSearch: true,
		settings: DEFAULT_AGENT_SETTINGS,
	};
	const base = {
		serverUrl:
			"https://svc.search.windows.net/knowledgebases/chunks-kb/mcp?api-version=2026-10-01",
		connection: "knowledge-base",
	};
	{
		const handed = await agentDefinition({ ...input, knowledgeBase: base });
		expect(handed.tools.map((t) => ("name" in t ? t.name : t.type))).toEqual([
			"web_search",
			"mcp",
			"lookup",
		]);
		expect(handed.tools.find((t) => t.type === "mcp")).toEqual({
			type: "mcp",
			server_label: "knowledge-base",
			server_url: base.serverUrl,
			require_approval: "never",
			allowed_tools: ["knowledge_base_retrieve"],
			project_connection_id: "knowledge-base",
			headers: { "x-ms-query-source-authorization": "{{search_auth_token}}" },
		});
		// Required, so a response that carries no token is refused rather than searched as nobody.
		expect(handed.structured_inputs.search_auth_token).toEqual({
			description: expect.any(String),
			schema: { type: "string" },
			required: true,
		});
		const own = await agentDefinition(input);
		expect(own.tools.map((t) => t.type)).not.toContain("mcp");
		expect(Object.keys(own.structured_inputs)).toEqual(["personalization"]);
	}
});
