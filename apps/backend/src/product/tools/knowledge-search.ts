import {
	currentTurn,
	type DocumentSource,
	productTool,
	type ServiceKnowledgeBase,
} from "@platform/agent";
import { envString } from "@platform/config";
import {
	knowledgeBaseMcpUrl,
	knowledgeBaseRetrieval,
	knowledgeSettings,
	PersonTokenRefusedError,
	type RetrievalRefusal,
	searchHoldsReaders,
	toolResultDocuments,
} from "@platform/knowledge";
import { z } from "zod";
import { problems } from "../../problems";
import {
	type LibrarySearch,
	listLibrary,
	searchLibrary,
	sourceOf,
} from "../library";
import { SURFACES } from "../surfaces";

export const KNOWLEDGE_SEARCH = "knowledgeSearch";

/**
 * The search is the caller's, on the engine `retrieval.engine` names: the
 * hybrid query, or the knowledge base with the backend as its caller, at
 * the effort the channel's setting names, for a typed turn and a live
 * session alike: the agent calls the base itself only where `retrieval.tool`
 * hands the search over (`serviceKnowledgeBase`). A live session's search is
 * bounded by `retrieval.voiceDeadlineMs`, a typed turn's by
 * `retrieval.deadlineMs`. Who is asking rides from the verified
 * assertion through the turn to the readers clause. The answer carries the
 * passages whole, each with its id and, per passage, the document and the
 * media paths the stage's library and media sections take as they are.
 */
/**
 * The other route, by the `knowledge` document's `retrieval.tool`: set to
 * `foundry`, the tool below leaves the agents' versions and the Agent
 * Service asks the knowledge base itself, as the person, under the project
 * connection the template made. The backend then sees neither the query nor
 * the passages: nothing here filters, screens or names them. So it is
 * handed over only while Azure AI Search itself holds the index to the
 * person asking, by the settings and as the index is seen to behave.
 */
export async function serviceKnowledgeBase(): Promise<ServiceKnowledgeBase | null> {
	const connection = envString("FOUNDRY_KNOWLEDGE_CONNECTION");
	if ((await knowledgeSettings()).retrieval.tool !== "foundry" || !connection)
		return null;
	// Asked each turn, not only at the start: on an index Search does not trim, the service's tool would return every document, so the backend's search stays, which refuses by name.
	if (!(await searchHoldsReaders())) return null;
	return {
		replaces: KNOWLEDGE_SEARCH,
		serverUrl: knowledgeBaseMcpUrl(),
		connection,
		raiPolicy: envString("FOUNDRY_TOOL_RAI_POLICY"),
		// The sources under the answer, from what the service's tool returned: the same chips the function's documents get.
		sources: serviceSources,
	};
}

/**
 * The documents a result of the service's tool handed the model, as the
 * chips under the answer. A typed turn's result names each by id. A live
 * session's names it by title alone, so those are looked up in the
 * library's catalogue as the person asking, which Azure AI Search trims to
 * them: a title that is not theirs to read, or not there, gets no chip.
 */
async function serviceSources(output: string): Promise<DocumentSource[]> {
	const named = toolResultDocuments(output);
	const titled = named.filter((d) => d.documentId === null);
	const catalogue = titled.length
		? (await listLibrary(currentTurn().caller)).documents
		: [];
	return named.flatMap((d) => {
		if (d.documentId !== null) return [{ id: d.documentId, title: d.title }];
		const card = catalogue.find((c) => c.title === d.title);
		return card ? [sourceOf(card)] : [];
	});
}

const UNAVAILABLE =
	"The library could not be searched just now, for a reason that is not this person's doing. Say that the search is unavailable; do not say that nothing was found.";

/**
 * What the model is told when a search did not run because of the person's
 * own Search token (`access.enforcedBy: "searchPermissions"`), so the
 * person hears why rather than "nothing found". A live session outlives a
 * token; the session goes on, and its searches say this until the person
 * starts a new one.
 */
const NOTICES: Partial<Record<RetrievalRefusal, string>> = {
	caller_token_expired:
		"The library could not be searched: this person's sign-in for it has run out. Say so, and that signing in again restores it (in a live session: after ending it and starting a new one). Do not say that nothing was found.",
	caller_token_missing:
		"The library could not be searched as this person: their sign-in carries no permission for it. Say so, and that signing out and in again may restore it. Do not say that nothing was found.",
	index_untrimmed: UNAVAILABLE,
};

const NOTHING: LibrarySearch = {
	passages: [],
	documents: [],
	unmatchedTerms: [],
	refused: null,
};

export const knowledgeSearch = productTool({
	description:
		"Search the knowledge base. Reach for it first for anything the library might hold — a document, a picture, a fact about the organisation's own material. Returns the best passages, each whole, with its document's id for `openDocument` and media URLs ready for `presentContent`; plus the words of the question none of them contained. Name a document in the answer by its title; a passage id or a citation marker is never written into the text. It finds passages, not the catalogue: for \"what documents do we have\", call `showLibrary` with no query instead.",
	parameters: z.object({
		query: z.string().min(1).max(400),
		tags: z
			.array(
				z
					.string()
					.min(1)
					.max(60)
					.refine((tag) => !tag.includes("|")),
			)
			.max(8)
			.optional(),
	}),
	execute: async ({ query, tags }) => {
		// The one decision both channels take, for this channel.
		const turn = currentTurn();
		const voice = turn.surface === SURFACES.live;
		const [base, { retrieval }] = await Promise.all([
			knowledgeBaseRetrieval(voice ? "voice" : "typed"),
			knowledgeSettings(),
		]);
		let notice: string | undefined;
		const result = await searchLibrary(query, turn.caller, {
			tags,
			engine: base ? "knowledgeBase" : "hybrid",
			effort: base?.effort,
			deadlineMs: voice ? retrieval.voiceDeadlineMs : undefined,
		}).catch((err) => {
			// Search refused the person's token: said where it happened, and here to the model, never an empty answer passing for a miss.
			if (!(err instanceof PersonTokenRefusedError)) throw err;
			problems.report("backend.knowledge.refused", {
				surface: "knowledge",
				reason: err.code,
			});
			notice = UNAVAILABLE;
			return NOTHING;
		});
		if (result.refused) {
			problems.report("backend.knowledge.refused", {
				surface: "knowledge",
				reason: result.refused,
			});
			notice = NOTICES[result.refused];
		}
		return {
			passages: result.passages,
			documents: result.documents,
			unmatchedTerms: result.unmatchedTerms,
			...(notice ? { notice } : {}),
		};
	},
	// The documents the passages came from are the sources under the answer.
	sources: (result) => result.documents.map(sourceOf),
});
