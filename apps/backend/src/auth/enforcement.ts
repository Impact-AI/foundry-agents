import { envFlag, envString } from "@platform/config";
import { type AuthMode, authMode } from "@platform/identity";
import {
	type AccessSettings,
	type KnowledgeSettings,
	knowledgeSettings,
	readableSettings,
	searchTrims,
	settledAccessSettings,
} from "@platform/knowledge";

/**
 * A combination of the `access` document and the sign-in mode that cannot
 * work, as the line a start or a deploy fails with. Search's permissions
 * are evaluated against the person's own Microsoft Entra token; a local
 * sign-in has none, so under it every search would be refused, for
 * everybody, with the library seeming empty.
 */
export function enforcementRefusal(
	settings: Pick<AccessSettings, "enforceAccessControl" | "enforcedBy">,
	mode: AuthMode,
): string | null {
	return searchTrims(settings) && mode === "local"
		? "access.enforcedBy is searchPermissions and AUTH_MODE is local — Azure AI Search evaluates a document's permissions against the person's Microsoft Entra token, and a local sign-in has none. Set AUTH_MODE to entra (with AUTH_SEARCH_PERMISSIONS on the frontend), or access.enforcedBy to readersClause."
		: null;
}

/**
 * The same for `retrieval.tool: "foundry"`, where the Agent Service runs
 * a typed turn's search itself, by the person's Search token: it needs a
 * person's Microsoft Entra sign-in to issue that token, an index Azure AI
 * Search trims by that person (the service's tool carries no filter of the
 * backend's, so under the readers clause it would return every document),
 * and the
 * project connection the tool runs under, which the template makes when
 * the deploy chose the tool (`RETRIEVAL_TOOL`). And it is refused beside the
 * Agent Service's own tracing (`AGENT_TRACING`): each response carries the
 * person's Search token as a structured input, which a trace of the
 * response may hold. The variable is what the template was asked for; a
 * tracing connection made on the project by hand is not seen here.
 */
export function serviceToolRefusal(
	tool: KnowledgeSettings["retrieval"]["tool"],
	access: Pick<AccessSettings, "enforceAccessControl" | "enforcedBy">,
	mode: AuthMode,
	connection = envString("FOUNDRY_KNOWLEDGE_CONNECTION"),
	tracing = envFlag("AGENT_TRACING"),
): string | null {
	if (tool !== "foundry") return null;
	if (mode === "local")
		return "retrieval.tool is foundry and AUTH_MODE is local — the Agent Service's tool searches by the signed-in person's Azure AI Search token, which their Microsoft Entra sign-in issues, and a local sign-in has none. Set AUTH_MODE to entra, or retrieval.tool to own.";
	if (!searchTrims(access))
		return "retrieval.tool is foundry and Azure AI Search does not enforce the readers — the Agent Service's knowledge-base tool carries no filter of the backend's, so only Search's own permissions hold a search to the person asking. Set access.enforceAccessControl to true and access.enforcedBy to searchPermissions (and run the job's index step), or retrieval.tool to own.";
	if (!connection)
		return "retrieval.tool is foundry and FOUNDRY_KNOWLEDGE_CONNECTION is empty — the project has no connection for the knowledge base's tool to run under. Deploy with RETRIEVAL_TOOL=foundry (azd env set RETRIEVAL_TOOL foundry, then azd up), which makes it, or set retrieval.tool to own.";
	if (tracing)
		return "retrieval.tool is foundry and AGENT_TRACING is on — each response of a typed turn carries the person's Azure AI Search token as a structured input, and the Agent Service's traces of the response may hold it. Set AGENT_TRACING to false (azd env set AGENT_TRACING false, then azd up), or retrieval.tool to own.";
	return null;
}

function refusalOf(
	access: AccessSettings,
	knowledge: KnowledgeSettings,
): string | null {
	const mode = authMode();
	return (
		enforcementRefusal(access, mode) ??
		serviceToolRefusal(knowledge.retrieval.tool, access, mode)
	);
}

/**
 * For the backend's start: refused while the stored settings cannot work
 * under this process's sign-in mode. Settings no store has answered for yet
 * refuse nothing here; every search is refused on them until they are read.
 */
export async function assertEnforceable(): Promise<void> {
	const settings = await readableSettings();
	const refusal = settings && refusalOf(settings, await knowledgeSettings());
	if (refusal) throw new Error(refusal);
}

/** For the job's steps, which have no later request to try again on. */
export async function assertEnforceableSettled(): Promise<void> {
	const refusal = refusalOf(
		await settledAccessSettings(),
		await knowledgeSettings(),
	);
	if (refusal) throw new Error(refusal);
}
