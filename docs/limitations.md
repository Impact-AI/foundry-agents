# Limitations

This page lists what Agent on Foundry cannot do, or does on purpose, with the evidence for each. Read it before you plan a deployment, promise a behavior to a customer, or report a problem to Microsoft.

The limitations are grouped by area: [memory](#memory), [conversation history](#conversation-history), [retrieval and knowledge bases](#retrieval-and-knowledge-bases), [documents and the library](#documents-and-the-library), [the voice agent and its tools](#the-voice-agent-and-its-tools), [speech, voices and turn detection](#speech-voices-and-turn-detection), [where voice is processed](#where-voice-is-processed), [the agent and its model](#the-agent-and-its-model), and [deployment and operations](#deployment-and-operations).

Each limitation says where it comes from: the service as Microsoft Learn describes it, the service as observed, or Agent on Foundry's design. The evidence is a Microsoft Learn line quoted or, for observed behavior, what the service did. Observed behavior isn't a published limit, so verify it on your deployment before relying on it. The last line says what Agent on Foundry does about it. Where the evidence or the answer runs long, it links to a section at the end of the page ([Details](#details)).

## Memory

What the Foundry memory store and the deployment's own memory store can and cannot do.

**No private network for the Foundry memory store.** The Foundry memory store extracts on Microsoft's side of the network and reaches the account's model over its public endpoint: no VNet, so it cannot run behind private endpoints.

- *Whose:* The service, as Microsoft Learn describes it.
- *Evidence:* [What is memory?](https://learn.microsoft.com/en-us/azure/foundry/agents/concepts/what-is-memory), Limitations: "Virtual network (VNet) integration isn't supported for memory stores." The extraction calls come from a public Microsoft address, so an account with public network access disabled answers every one 403 `Public access is disabled. Please configure private endpoint.`, even with the account's `networkAcls.bypass` set to `AzureServices` ([models.bicep](../infra/modules/models.bicep)).
- *What Agent on Foundry does:* The Foundry store runs on public (demo mode) deployments only. Under `PRIVATE_NETWORKING`, `memory.store` defaults to `own`, and `foundry` is refused at deploy time and at run time ([Details](#the-memory-store-on-a-private-deployment)).

**At most 100 accounts per Foundry memory store.** A memory store holds at most 100 scopes, and Agent on Foundry keeps one scope per account, so one store serves at most 100 accounts.

- *Whose:* The service, as Microsoft Learn describes it.
- *Evidence:* [What is memory?](https://learn.microsoft.com/en-us/azure/foundry/agents/concepts/what-is-memory), Limits: *Maximum scopes per memory store: 100*, with one scope per user recommended. Agent on Foundry assumes nothing about the 101st scope; keep below 100.
- *What Agent on Foundry does:* `memory.store: own` (the deployment's own Cosmos container) has no such cap ([configuration](configuration.md#agent)).

**The Foundry store decides what it keeps.** The Foundry memory store's extraction is the service's: what it keeps is steered only by the store's `user_profile_details`, which is set once, when the store is made, so it may keep an instruction a person gave for one conversation as a fact about them.

- *Whose:* The service, partly as Microsoft Learn describes it and partly as observed.
- *Evidence:* [What is memory?](https://learn.microsoft.com/en-us/azure/foundry/agents/concepts/what-is-memory) describes user-profile memory as extracted by the store's chat model, guided by `user_profile_details`; the store's options are given at creation. Agent on Foundry assumes the extraction may keep an instruction addressed to the assistant as a fact.
- *What Agent on Foundry does:* The product's details (`memory.userProfileDetails`) tell the store never to keep one, and whatever either store keeps reaches the prompt only as information about the person ([Details](#what-the-memory-store-keeps)).

**A stalled extraction cannot be canceled.** A memory extraction update the service cannot complete stays `in_progress` forever and cannot be canceled through any API the SDK exposes.

- *Whose:* The service, as observed.
- *Evidence:* Observed behavior: an update whose extraction calls are all refused reads `in_progress` on every read, never the `Failed` status that [Use memory](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/memory-usage) describes ([Details](#a-stalled-memory-update)).
- *What Agent on Foundry does:* An update not completed within `updateDelaySeconds` plus fifteen minutes is reported once as `agent.memory.extraction_stalled` ([configuration](configuration.md#agent)).

**The content filter screens the own store's extraction.** The content filter screens the own memory store's extraction call like any other: a conversation holding a line it takes for a jailbreak is refused whole, the person's real statements with it.

- *Whose:* The service, as Microsoft Learn describes it.
- *Evidence:* [Prompt Shields](https://learn.microsoft.com/en-us/azure/ai-services/content-safety/concepts/jailbreak-detection) screen the user prompt of every call on a deployment whose content filter enables them, and the extraction sends the conversation as its prompt.
- *What Agent on Foundry does:* A turn the filter blocked, typed or spoken, is left out of what is extracted (its messages are named on the thread's index entry). A refused extraction is retried once without the person's newest message and what followed it, then left (`agent.memory.extraction_refused`) ([configuration](configuration.md#agent)).

## Conversation history

Where a conversation is kept, and what happens to a turn in flight.

**Conversations kept on the service expire.** With `history.store: foundry`, a thread's conversation expires 60 days after it was made, whatever its activity, and the item documents an API delete leaves stay in the run-state container until its time to live.

- *Whose:* The service, as observed.
- *Evidence:* Observed behavior, not a published limit. The [FAQ](https://learn.microsoft.com/en-us/azure/foundry/agents/faq) says "Data persists unless you explicitly delete it", so verify retention on your deployment ([Details](#conversations-kept-on-the-service)).
- *What Agent on Foundry does:* `history.store` is `own` by default: the history lives in the deployment's own Cosmos container, and every response runs with `store: false`. On `foundry`, the job and the backend warn, and an erasure calls every delete ([Details](#conversations-kept-on-the-service)).

**A live session keeps its own conversation.** The voice agent cannot write a live session into a thread's conversation: its own store keeps a separate conversation, with the audio.

- *Whose:* The service, as Microsoft Learn describes it, and Agent on Foundry, by design.
- *Evidence:* The voice agent's `store: true` keeps a `voice.conversation`, with the transcript, the event timeline and the raw audio, which is not the thread's conversation ([decisions](decisions.md), decision 15).
- *What Agent on Foundry does:* It is not used: the socket stays `store=false`. On `history.store: foundry` the backend writes the spoken lines into the thread's conversation as text when the session ends, as it writes them into the `messages` container on `own` ([architecture](architecture.md#voice)).

**A picture enters the service's conversation.** With `history.store: foundry`, a picture enters the service's conversation with its turn.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* The response that reads it is stored in the conversation; only the API's delete can take it out of what the conversation answers.
- *What Agent on Foundry does:* Its item and the response it went to are deleted when the turn finishes, as a best effort (`agent.history.picture_kept` when that fails); the run-state copy stays as above.

**The screen enters the service's conversation.** With `history.store: foundry`, the lines describing the screen enter the service's conversation, in the person's message or after the browser's answers to a control, whenever they changed since the last that did, and again after a number of turns unchanged.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* In the instructions, a screen that changes makes the model's prompt cache miss the whole prompt; the conversation keeps a response's input, so in a message they are kept like the person's words, the run-state copy included ([Details](#conversations-kept-on-the-service)).
- *What Agent on Foundry does:* They are sent only when they changed, never shown, named into a title or handed to memory as the person's words, and the thread keeps only a hash of them ([privacy](privacy.md#what-is-stored), [configuration](configuration.md#the-prompt-and-the-models-cache)).

**The history bound stops applying on the service.** With `history.store: foundry`, the `history` bound no longer limits what a typed turn is given.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* The conversation holds the history and the response is asked with `truncation: "auto"`: the service decides what fits.
- *What Agent on Foundry does:* `history.maxItems` and `history.maxChars` bound only what a live session is seeded with ([configuration](configuration.md#agent)).

**A reloaded page stops its turn.** A turn still being answered when its page is reloaded or closed is stopped, and the page that opens next shows the person's message with nothing under it.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* The frontend's chat runtime keeps no conversation (`apps/frontend/app/api/copilotkit/caller-runner.ts`). A page that goes away stops the run it was reading; a run is held only while it streams, for the account that started it; a stage control runs only in the page that asked. No copy of a half-said answer is left for the next page.
- *What Agent on Foundry does:* The earlier turns are read from the backend ([architecture](architecture.md#a-typed-turn)); asking again is answered, and a call the stopped turn left open is closed as unanswered.

## Retrieval and knowledge bases

How Azure AI Search and Foundry IQ knowledge bases choose, filter and bill what the agent reads.

**Knowledge-base reasoning needs a preview API version.** A knowledge base takes a model, and a reasoning effort above `minimal`, only on a preview API version, and refuses an effort above `minimal` without a model.

- *Whose:* The service, as Microsoft Learn describes it.
- *Evidence:* [Create a knowledge base](https://learn.microsoft.com/en-us/azure/search/agentic-retrieval-how-to-create-knowledge-base) lists "configurable reasoning effort" among what the GA version (`2026-04-01`) does not support; [Set the retrieval reasoning effort](https://learn.microsoft.com/en-us/azure/search/agentic-retrieval-how-to-set-retrieval-reasoning-effort) sets the effort on the base or per `retrieve` request; the service answers 400 `A Knowledge Base model must be specified to use any reasoning effort other than 'Minimal'`.
- *What Agent on Foundry does:* The job PUTs the one base by REST on `2026-08-01-preview`, with the planning model whenever there is one, and `knowledgeSearch` carries the effort on each `retrieve` call. With no planning deployment named to the backend, which the template never leaves so, every search runs at `minimal` (`knowledge_base.planner_unconfigured`) ([documents](documents.md#retrieval-through-a-knowledge-base)).

**`medium` effort in select regions only.** `medium` reasoning effort is offered in select regions only, and whether the service refuses it elsewhere is not stated.

- *Whose:* The service, partly as Microsoft Learn describes it and partly as observed.
- *Evidence:* [Set the retrieval reasoning effort: Region support for medium retrieval](https://learn.microsoft.com/en-us/azure/search/agentic-retrieval-how-to-set-retrieval-reasoning-effort#region-support-for-medium-retrieval).
- *What Agent on Foundry does:* Choose `low` in a search region the list does not name: a search the service refuses fails as a slow index does.

**No private planning model on the Basic tier.** Learn shows a knowledge base's planning model over a private network only through a shared private link, which the Basic tier cannot hold to a Foundry resource.

- *Whose:* The service, partly as Microsoft Learn describes it and partly as observed.
- *Evidence:* [Make outbound connections through a shared private link](https://learn.microsoft.com/en-us/azure/search/search-indexer-howto-access-private) lists "Knowledge base connections to Azure OpenAI"; [service limits: Shared private link resource limits](https://learn.microsoft.com/en-us/azure/search/search-limits-quotas-capacity#shared-private-link-resource-limits), refuses one to a Foundry resource on Basic; Foundry IQ's private tutorials run their bases at `minimal`.
- *What Agent on Foundry does:* The planning call takes the vectorizer's route: the account admits AI Search as a trusted service, as the search service's own identity ([configuration](configuration.md#the-knowledge-bases-planning-model)).

**A knowledge base holds no filter of its own.** A knowledge base source keeps no served filter or readers clause; a persisted `baseFilter` is `2026-05-01-preview` only and not in `@azure/search-documents` 13.0.0. So the backend sends both on each `retrieve` call, as the source's `filterAddOn`.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* A call without the filter retrieves over the index as it is, so it can choose a chunk the served filter hides or the caller may not read.
- *What Agent on Foundry does:* `knowledgeSearch` puts the served filter, and under `access.enforceAccessControl` the readers clause, on every call. It reads the chunks the base chose back under the same filter, as defense in depth; a dropped chunk is reported as `knowledge.cited_unserved` ([documents](documents.md#retrieval-through-a-knowledge-base)).

**A knowledge base cannot apply Prompt Shields' verdict.** Prompt Shields' verdict cannot be applied inside a knowledge base: the GA version persists no filter on a source.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* The base retrieves over the index as it is, chunks with no verdict included.
- *What Agent on Foundry does:* `knowledgeSearch` reads the chunks the base chose back under `injection eq false`, so the agent's model is handed none without a clean verdict; above `minimal` effort the base's own planning model still works over what the base retrieved. The hybrid engine, the default, never retrieves one ([documents](documents.md#retrieval-through-a-knowledge-base)).

**A passage search that names several unrelated subjects can find nothing.** The semantic reranker scores a passage against the whole question, so a passage about one subject of several can fall below `retrieval.rerankerFloor`, and a search for the subjects together returns nothing the same subjects find one at a time.

- *Whose:* Agent on Foundry for the floor; the scoring is the service's, as observed.
- *Evidence:* `searchChunks` drops every row under the floor ([`search.ts`](../platform/knowledge/src/query/search.ts)); `knowledgeSearch` on the hybrid engine returns what it leaves.
- *What Agent on Foundry does:* The stage's library cards ask again a word at a time when a query of several words finds no document: six cards at most, the first eight words or the first four under tags, a word's search that fails left out, and a refusal still the request's answer ([architecture](architecture.md#retrieval-with-the-access-filter)). `knowledgeSearch` does not: it hands the model passages, and a search for each word would multiply them. A knowledge base, asked by the backend or by the service's own tool, ranks by its own rule and is asked once.

**The Agent Service's knowledge-base tool carries nothing of the backend's.** With `retrieval.tool` at `foundry` the service asks the base itself on a typed turn: no served filter, no reranker floor, no reasoning effort and no deadline of the backend's reach that search.

- *Whose:* The service, partly as Microsoft Learn describes it and partly as observed.
- *Evidence:* The tool's one input is the question ([Connect agents to Foundry IQ knowledge bases](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/foundry-iq-connect)); a base's source persists no filter on the GA version. The tools whose results a guardrail screens are listed, and an MCP tool is not among them ([intervention points](https://learn.microsoft.com/en-us/azure/foundry/guardrails/intervention-points)). Observed: with an indirect-attack control at the tool response, on the agent, on the model deployment or on both, an injected passage from this tool reaches the model and the response records no check of the tool's result; the same control blocks the same passage from the Azure AI Search tool, which is on the list and which searches as the project, never as the person. A prompt agent refuses a toolbox tool at run time.
- *What Agent on Foundry does:* The route is refused unless Azure AI Search itself enforces the readers. From the `index` step that switches Search's enforcement on, the index it reads holds only chunks Prompt Shields found clean: the step deletes every chunk flagged or unread, and the job copies no other into it and deletes the rest from it. The exception is said in [security](security.md#azure-ai-search-as-the-enforcer): the probe's two chunks, which hold no text. Nothing screens a result at the call. A document open to `all` is open whatever `access.globalDocumentAccess` says ([security](security.md#the-agent-service-as-the-searcher)).

**What the service's tool returns is bounded by the base's own defaults, which the template leaves as the service's.** How many passages one call of the knowledge base's tool hands the model is the knowledge base's, not the caller's: the tool takes a question and nothing else.

- *Whose:* The service, as Microsoft Learn describes the knowledge base and as observed on its MCP endpoint.
- *Evidence:* The limits on a result (`maxOutputDocuments`, `maxOutputSizeInTokens`) are properties of a `retrieve` request, and the preview versions persist defaults for them on a base (`retrieveDefaults`, [Create a knowledge base](https://learn.microsoft.com/en-us/azure/search/agentic-retrieval-how-to-create-knowledge-base)); no page says whether the MCP endpoint honors them. Observed: it does, on the generally available address and on the preview ones. With none set, one call returned five passages, about seven thousand characters as an agent is handed them; `maxOutputDocuments` of 3 returned three and of 1 one, and values above five returned five. `maxOutputSizeInTokens` at its documented minimum of 5,000 changed nothing at that size. The reasoning effort stored on a base did not change the size; `answerSynthesis` as the output mode added an answer to the passages; fewer `sourceDataFields` on the source made each passage a little smaller; `resultsProcessing: none` on the source returned more. On a preview address one call with several query variants returned about ten times as much as on the generally available one.
- *What Agent on Foundry does:* The tool is addressed on the generally available version (`KNOWLEDGE_BASE_MCP_API_VERSION`) and the base carries no `retrieveDefaults`, so a call returns the service's five passages. A turn that searches several times spends each result's tokens against the chat deployment's quota. To hand the model less, write `retrieveDefaults.maxOutputDocuments` on the base (`knowledgeBaseDefinition`); the backend's own `retrieve` calls, which name no limit of their own, are then held to the same number.

**The service reads no knowledge-base result it is handed back as its own item.** A turn whose response searched and then called a control continues in a second response, and on a thread the service keeps nothing of (`store: false`) that response reads only its input.

- *Whose:* The service, as observed.
- *Evidence:* Given the first response's `mcp_call` items back, whole or trimmed, with or without the `mcp_list_tools` item, the request is accepted and the model answers that it found nothing. Given the same result as a function call and its output, it answers from it.
- *What Agent on Foundry does:* The turn carries each result of the knowledge base's tool to the next request, and into the thread's history, as a function call of the tool's name and its output ([events.ts](../platform/agent/src/foundry/turn/events.ts)).

**On a voice agent the service fills no structured input into a tool's header.** A prompt agent's `mcp` tool takes a header whose value is a placeholder, filled on each response from a structured input; a voice agent's does not.

- *Whose:* The service, as observed.
- *Evidence:* A voice agent's version that carries the knowledge base's tool with the placeholder in its header, on a session given the input, sends the tool no token of the person's: the placeholder is not replaced.
- *What Agent on Foundry does:* A live session searches through the backend's `knowledgeSearch`, by the person's Search token, on both settings of `retrieval.tool` ([security](security.md#a-live-session-searches-through-the-backend)).

**The service's tool searches as the person whose Search token the response carries, and the token travels as a structured input.** Microsoft's page on structured inputs says not to pass an access token as one; its page on Foundry IQ documents exactly that for this tool.

- *Whose:* The service, as Microsoft Learn describes it and as observed.
- *Evidence:* [Connect agents to Foundry IQ knowledge bases](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/foundry-iq-connect), "(Optional) Enforce permissions with per-request headers": the tool's `x-ms-query-source-authorization` header is a placeholder, the version declares a structured input for it, and the caller supplies the person's token with each response. [Structured inputs](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/structured-inputs): "Don't pass secrets, access tokens, or other credentials as structured inputs", because logs or tracing might capture them. Observed: a version read back shows the tool with `headers: {}`, the placeholder hidden, on every read; what the service keeps of a response's input at rest, and for how long, is not documented. A response that names no value for a required input is refused `400` (`invalid_payload`) before a model is asked. An empty value is accepted, and the search returns the documents open to everyone. A token more than a few minutes past its end, or one that is malformed, fails the whole response with `tool_user_error`, and the two cannot be told apart.
- *What Agent on Foundry does:* The token is the person's Search token, which reads the index and nothing else, is short-lived, and is redeemed again by the frontend's server whenever the one it holds has less than five minutes left. The input is required on the version and never sent empty: a turn with no usable token keeps the backend's `knowledgeSearch`, which refuses by name. A response that fails with `tool_user_error` is read by asking Azure AI Search directly, once, with the same token: refused there, the turn ends with `turn.search_refused` (`agent.turn.search_token_refused`) and the person is told to sign out and in again; accepted there, or not answered, it ends `turn.failed`. A version is found by the hash in its metadata, never by comparing what the service reads back. The route is refused beside the service's own traces (`AGENT_TRACING`), which may record a request's body, at the deploy, the backend's start and the job's steps; `retrieval.tool` at `own`, the default and the recommended setting, puts no token in a request's body at all ([which to choose](configuration.md#who-runs-the-search), [security](security.md#the-agent-service-as-the-searcher)).

**A conversation the service keeps holds what the tool returned to one person.** With `history.store` at `foundry`, the passages a person's search returned are items of the thread's conversation, which the backend's identity made and a caller with a role on the project could read.

- *Whose:* The service, as observed.
- *Evidence:* A response stored in a conversation keeps its `mcp_call` item, result included.
- *What Agent on Foundry does:* Nobody who signs in holds a role on the project. A thread belongs to one account, and the backend answers a read or a turn on it for that account alone ([security](security.md#the-agent-service-as-the-searcher)).

**A new group membership counts from the person's next token.** A token names the groups its holder was in when it was issued. A person added to a group is seen as a member by Azure AI Search's readers filter only once they hold a token issued after the change.

- *Whose:* The identity provider and the services that read its tokens, as observed.
- *Evidence:* A document open to the group stayed absent from the person's results for the rest of the session they were already signed in to.
- *What Agent on Foundry does:* Nothing in the template shortens this. After a change of membership the person signs out and in again; until then a search returns what the earlier token could read.

**A socket opened as a person keeps searching as them past its token's end.** A live session's socket carries its bearer once, at its opening.

- *Whose:* The service, as observed.
- *Evidence:* A voice agent's session opened with a person's token, and kept busy, went on running the service's knowledge-base tool as that person for minutes after the token's end, trimmed as before; how long it goes on is not known, nor whether a group or a role taken from the person meanwhile is asked again.
- *What Agent on Foundry does:* Opens no socket as a person: a live session's socket is the backend's, and each of its searches carries the person's Search token, which is checked for its life every time ([security](security.md#azure-ai-search-as-the-enforcer)).

**On the service's route the sources are what the tool's result names, and no more.** The unmatched terms and the ready media addresses come from the backend's `knowledgeSearch`. With `retrieval.tool` at `foundry` the backend reads only the tool's result as it passes.

- *Whose:* Agent on Foundry, by design; the result's shape is the service's, as observed.
- *Evidence:* A typed turn's result carries each passage's document id and title.
- *What Agent on Foundry does:* A typed answer has its sources row, without unmatched terms. A picture's ready address is not in a result. The stage's library, its reader and `showLibrary` are the backend's own queries, by the person's Search token, and are unchanged.

**The knowledge-retrieval billing plan is not in the template.** A knowledge base bills retrieval tokens on the search service, and the template cannot set the `knowledgeRetrieval` plan: AVM `search-service` 0.13.0 has no such property.

- *Whose:* The service, as Microsoft Learn describes it.
- *Evidence:* [Enable or disable agentic retrieval](https://learn.microsoft.com/en-us/azure/search/agentic-retrieval-how-to-enable-disable) (no line quoted).
- *What Agent on Foundry does:* Moving to the standard plan is the `az rest --method patch` command after provisioning ([documents](documents.md#retrieval-through-a-knowledge-base)).

**Knowledge sources per base, by tier.** How many knowledge sources a base may hold, by service tier.

- *Whose:* The service, as Microsoft Learn describes it.
- *Evidence:* No Learn line is recorded here; check the limit for your tier in [service limits](https://learn.microsoft.com/en-us/azure/search/search-limits-quotas-capacity).
- *What Agent on Foundry does:* One search-index knowledge source per base, `<index>-source`, wrapping the index as it is ([documents](documents.md#retrieval-through-a-knowledge-base)).

**A picture is found only by its words.** A picture with no text in it and no document showing it cannot be found: the index sees words, not pixels.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* [documents](documents.md#a-library), the Pictures row.
- *What Agent on Foundry does:* OCR reads a picture's own text; a Markdown document's alt text makes the picture it shows findable.

**Sources chips are library documents only.** The Sources chips under a reply are the documents the reply names by title, else everything consulted; a web page is never a chip.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* [documents](documents.md#a-library), the Sources row; [named-sources.ts](../platform/agent/src/turn/named-sources.ts).
- *What Agent on Foundry does:* A source is always a library document, each chip opening it in the reader. The chips show which documents the reply named or was handed, not that each claim in it is supported by them.

**Search's permissions end with the person's token in a live session.** With `access.enforcedBy` at `searchPermissions`, a live voice session searches with the token its opening carried, and the backend cannot renew it: it holds no credential of the registration's. Once the token has run out, the session's searches are refused.

- *Whose:* Agent on Foundry, by design; the token's life is Microsoft Entra ID's.
- *Evidence:* [Access tokens in the Microsoft identity platform](https://learn.microsoft.com/en-us/entra/identity-platform/access-tokens#token-lifetime): the default lifetime is "a random value ranging between 60-90 minutes (75 minutes on average)", and a tenant's token lifetime policy can shorten it.
- *What Agent on Foundry does:* The frontend redeems a fresh token for each session's opening, and the default session lengths (`realtime.maxSessionSeconds`: 30 minutes, 60 on the premium tier) end within it. Past the token's end the search returns nothing under the reason `caller_token_expired`, and the agent is told to say that the sign-in for the library has run out and that a new session restores it; it never searches without the token. A deployment that raises `maxSessionSeconds` past an hour, or shortens token lifetimes, meets this in ordinary use.

**Search's permissions cover the index, not the blobs.** With `access.enforcedBy` at `searchPermissions`, Azure AI Search resolves a person's groups itself for every search, listing and document found in the index. A picture's blob is still held to its readers by the backend, from the groups the `groups` claim recorded at sign-in. So is a Markdown or text file the reader shows from its blob, once the blob names other readers than the index holds for it.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* [security](security.md#azure-ai-search-as-the-enforcer), "What stays the backend's".
- *What Agent on Foundry does:* Nothing is opened that either side refuses. A person in a group the claim does not carry (one not assigned to the application, or lost to the claim's overage) finds such a document's passages by search and opens it in the reader, since Search admitted them to the very readers its blob names, and is refused its pictures; a file whose readers changed after it was last indexed is refused them in the reader too, until a load indexes it. Assign the groups `access.json` names to the application, as under the readers clause.

**Under Search's permissions, `all` beside other readers is withheld when global access is off.** With `access.enforcedBy` at `searchPermissions` and `access.globalDocumentAccess` off, a document whose `groups` name `all` and another group is shown to nobody, where the readers clause would still admit the other group.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* To the service `all` opens a document whatever else its fields hold, so the only filter that keeps it shut is one that excludes every document naming it ([security](security.md#azure-ai-search-as-the-enforcer)).
- *What Agent on Foundry does:* Every query carries that filter while global access is off. Name `all` or readers for a file, not both.

**Under Search's permissions the search service holds every chunk a second time, untrimmed.** With `access.enforcedBy` at `searchPermissions`, the indexer writes a staging index, `<index>-staging`, and the job copies it into the index. The staging index carries no permission filter, so a query of it is trimmed for nobody.

- *Whose:* The service. An indexer writes an index that carries a permission filter only from a data source whose own permissions it ingests, and for Blob Storage that is Azure Data Lake Storage Gen2's ACLs; a library's readers come from `access.json`, through blob metadata.
- *Evidence:* [Document-level access control](https://learn.microsoft.com/en-us/azure/search/search-document-level-access-overview): "For standard Blob Storage, the Blob indexer or knowledge source ingests container RBAC scopes, not per-file ACLs." The service's own answers, as general behavior: writing an indexer whose mappings fill such a field is refused with "Mapping with source 'oids' is not valid to be applied to index field 'oids' since it has permission filter 'UserIds'. Only allowed source is 'metadata_user_ids'"; an index projection into an index with any permission filter field is refused, also for a field the projection does not name; and a data source of type `azureblob` is refused the `userIds` and `groupIds` options. The push API writes the same documents, readers included.
- *What Agent on Foundry does:* Nothing queries the staging index: every search, the knowledge base and its source name the index, and only the migrate job reads the staging index, to copy it ([security](security.md#azure-ai-search-as-the-enforcer)). The backend's identity holds Search Index Data Reader on the whole service, so it could read it, as it can read every chunk of the index under the readers clause. It counts against the service's storage and its limit on indexes, and it is deleted when the setting goes back to `readersClause`. Switching the setting to `searchPermissions` reads, splits and embeds every library once more, to fill it.

**Under Search's permissions a change of embedding model does not reach the index through the copy.** The copy compares a chunk by the fields it copies beside the vector: its text, its file, its readers, its verdict. A chunk embedded again with the same text is the same chunk to it, and keeps the vector the index holds.

- *Whose:* Agent on Foundry, by design: the vector is read only for the chunks a copy writes.
- *Evidence:* `print` hashes the copied fields, and the vector is asked for only with a batch of changed chunks ([`staging.ts`](../platform/knowledge/src/index/staging.ts)). A model of other dimensions is a new index either way ([configuration](configuration.md)).
- *What Agent on Foundry does:* Nothing tells the two models' vectors apart. After a change of model at the same dimensions, delete the index and the staging index, a knowledge source over the index and its base first, and start the job's `index` step: it makes both again, embeds every library into the staging index and copies all of it, vectors included. The index answers with nothing until that copy. Deleting the index alone does not do it: the step fills the new index from the staging index, with the vectors that holds.

**Under Search's permissions a file the indexer fails keeps the chunks the index held of it, readers included.** A file that fails does not end the indexer's run, so the run is a success and is copied. Where the staging index holds no chunk of that file, as when it is filled for the first time, the copy leaves the clean chunks the index holds of it: the file's earlier text, open to the readers it had then. A reader `access.json` has since taken off the file still finds them until a run reads the file.

- *Whose:* Agent on Foundry, by design: a file that could not be read is no reason to take it out of the index, and under the readers clause its earlier chunks stay the same way.
- *Evidence:* The indexer runs with no limit on failed items ([`definitions.ts`](../platform/knowledge/src/pipeline/definitions.ts)); `copyStaged` is given the run's failed files and deletes no clean chunk of theirs for being absent from the staging index, and none at all for being absent when a failure names no file or the staging index was still being written ([`staging.ts`](../platform/knowledge/src/index/staging.ts), [`load.ts`](../platform/knowledge/src/library/load.ts)). A chunk the staging index does hold of such a file, flagged or unread, is deleted from the index all the same.
- *What Agent on Foundry does:* The `index` step's line counts the files that failed, and the job's log names each (`the indexer failed <path>`) and counts the chunks left as they were. Mend the file and load its library: the run reads it into the staging index and the copy replaces what the index held. The copy spares a file by the failures of the run it follows. A run that succeeds without reading the file and without naming it failed gives the copy nothing to spare it by, and its chunks leave the index until a load reads the file; whether the service reads a failed file again in its next run is its own behavior, and is not assumed here.

**A real person's view under Search's permissions is shown only by a person.** Azure AI Search refuses an application's or a managed identity's token as the person asking, so no automated check of a deployment can ask as somebody.

- *Whose:* The service, as Microsoft Learn describes it.
- *Evidence:* [Query-time ACL and RBAC enforcement](https://learn.microsoft.com/en-us/azure/search/search-query-access-control-rbac-enforcement#application-token-boundaries): "An application or managed identity authorized to call Search isn't automatically a supported document-permission subject."
- *What Agent on Foundry does:* The job's `index` step and every replica check that the index returns nothing restricted to a query with nobody's token. The two-person check is manual ([documents](documents.md#check-readers-on-a-hardened-deployment)).

## Documents and the library

How documents enter a library and how the reader shows them.

**No upload UI.** There is no upload UI. In this repository, documents enter only through the ingest script. Impact AI Admin Center is a separate product that makes ingestion easier ([Admin Center](impact-ai.md#impact-ai-admin-center)).

- *Whose:* Agent on Foundry, by design.
- *Evidence:* [documents](documents.md#load-a-library).
- *What Agent on Foundry does:* `scripts/ingest.sh` mirrors a folder into the library container and starts the job.

**The reader shows extracted text, not rendered pages.** The reader shows a PDF or an Office file as the text the indexer extracted, one page per chunk, with no rendered pages; the raw file is never served.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* [documents](documents.md#a-library), The reader row.
- *What Agent on Foundry does:* Only the pictures a library holds are served, by path on the media route to a signed-in reader.

**A described blob is indexed again.** A blob the ingest describes is read again by the next indexer run, which writes its chunks again: the description is Agent on Foundry's own metadata write, and it changes the blob.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* [Set Blob Metadata](https://learn.microsoft.com/en-us/rest/api/storageservices/set-blob-metadata): "Any write operation on the blob (including updates on the blob's metadata or properties) changes the last modified time of the blob."
- *What Agent on Foundry does:* The scan after every run reads the whole index, whatever became of a rewritten chunk's verdict: [security](security.md#model-safety).

**A hardened load from the jump VM needs your own sign-in.** In hardened mode the jump VM's identity holds no role on Storage, so a load from inside the network is an interactive sign-in of your own.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* [documents](documents.md#load-a-library).
- *What Agent on Foundry does:* `--open-listener` turns the account's public listener on and lets the operator's own address through its firewall for the upload window alone, and takes both back from an exit trap ([documents](documents.md#load-a-library)).

## The voice agent and its tools

What a Foundry voice agent's tools, model and capacity allow.

**Tools or a toolbox, never both.** A voice agent has individual tools or one toolbox, never both, and server-side tools (web search, Azure AI Search, OpenAPI) come only through a toolbox.

- *Whose:* The service, as Microsoft Learn describes it.
- *Evidence:* [Configure a voice agent](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/configure-voice-agent): "Attach server-side tools such as web search, Azure AI Search, and OpenAPI tools through a toolbox rather than declaring them directly" and "a voice-based agent can have individual tools or one toolbox, but not both. Attaching a toolbox replaces the agent's individual tools list"; [Toolbox](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/tools/toolbox) (no line quoted); `VoiceAgentDefinition` has no `skills` field in `@azure/ai-projects` 2.10.0.
- *What Agent on Foundry does:* The [stage](patterns.md#terms) controls, web search and the skill reader stay the backend's own function tools on the voice agent — [decisions](decisions.md), decisions 6 and 22. With `retrieval.tool` at `foundry` the voice agent's version also names one toolbox, the knowledge base's, as an entry of its `tools` beside those functions. Learn's sentence reads as one or the other, so that the service takes such a version is its behavior, not a documented one: the job's `agent` step fails where it is refused, and the route cannot be used there.

**A voice agent's `mcp` tool on a private account is observed behavior.** Whether a voice agent's own `mcp` tool, or a toolbox, reaches its server on an account with public network access off is not documented for voice agents, and the service has been seen to do both.

- *Whose:* The service, as observed.
- *Evidence:* Microsoft Learn's pages on private networking and a toolbox's network isolation describe other agents. For a voice agent: with the agent's subnet injected, the service has listed and called a knowledge base's tool from that subnet, over the search service's private endpoint, directly and through a toolbox; it has also listed a voice agent's tools from Microsoft's public addresses, which a private account answers `403` ([Details](#a-voice-agents-mcp-tool-on-a-private-account)).
- *What Agent on Foundry does:* By default not used, on either channel: the backend's `knowledgeSearch` asks the knowledge base's `retrieve` route itself, over the search private endpoint. With `retrieval.tool` at `foundry` the voice agent takes the base's tool through a toolbox; check a spoken search on a private deployment before relying on it, and keep `own` where the session reports `mcp_list_tools.failed` ([Details](#a-voice-agents-mcp-tool-on-a-private-account)).

**A voice tool's latency is the conversation's.** A voice tool's latency is the conversation's: a live session's search waits at most `retrieval.voiceDeadlineMs` (8 s by default), while a knowledge base's `maxRuntimeInSeconds` defaults to 90 s and planning above `minimal` adds seconds to a search.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* A search can miss the time limit, hybrid or on the base; the backend then reports that it `did not answer within` the bound and the turn goes on without it. [Azure AI Search limits: Retrieve request runtime](https://learn.microsoft.com/en-us/azure/search/search-limits-quotas-capacity#retrieve-request-runtime), gives the base's.
- *What Agent on Foundry does:* The time limit is a setting, beside the efforts it is weighed against (a typed turn's is `retrieval.deadlineMs`); the spoken fillers, in the person's language, cover a search in progress — [configuration](configuration.md#knowledge), [architecture](architecture.md#voice).

**A realtime model may not support every [cascade](patterns.md#terms) feature.** A realtime model in a voice agent may not support everything the cascade does: tools, fillers while a tool runs, the voices, the advanced speech settings.

- *Whose:* The service; Microsoft Learn says it varies by model.
- *Evidence:* [Configure a voice agent](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/configure-voice-agent): "Changing the model can change: Which voices are compatible. Whether a separate User transcript model appears. Which advanced speech and conversation settings are available. Whether interim responses are available. Whether the model supports tools." Agent on Foundry assumes none of these per model; verify a session after changing it.
- *What Agent on Foundry does:* `voice.engine` is `speechToSpeech` by default, and keeps the cascade's Azure voices, tools and fillers in its version. Try a session after changing the realtime model ([Details](#what-a-realtime-model-supports)).

**A private realtime deployment for voice is observed behavior.** A voice agent reaching a realtime deployment behind the account's private endpoint is observed behavior, not a published configuration.

- *Whose:* The service, as observed.
- *Evidence:* [Configure a voice agent](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/configure-voice-agent) says a self-deployed model in the project's own Foundry resource is connected and authenticated by Foundry. Network isolation for it is observed behavior: both engines' sessions open on an account whose public access is off, the realtime deployment reached the way the chat's is.
- *What Agent on Foundry does:* Nothing more is assumed: on a private deployment, try a session after a deploy; `voice.engine` `cascade` is the way back ([deployment](deployment.md#speech-to-speech-voice)).

**Instruction and header size in a voice session.** A [speech-to-speech](patterns.md#terms) session's rendered instructions are held to 16,384 tokens ("Instructions cannot be longer than 16384 tokens"), and a session past it answers without them; the person's part reaches the service in a header that takes a few tens of kilobytes.

- *Whose:* The service, as observed.
- *Evidence:* Observed behavior, not a published limit, on a `GlobalStandard` realtime deployment. Untested on a `DataZoneStandard` deployment; verify before relying on the same cap ([Details](#instruction-and-header-size-in-a-voice-session)).
- *What Agent on Foundry does:* The backend counts a speech-to-speech session's rendered instructions and holds them to 16,384 tokens, and holds the person's part on either engine to 32,000 characters ([Details](#instruction-and-header-size-in-a-voice-session)).

**Not every control socket echoes an update.** An update's echo and an item's acknowledgement are not sent on every Voice Live control socket: Voice Live's own cascade answers a `session.update` with no `session.updated` there.

- *Whose:* The service, as observed.
- *Evidence:* Observed behavior, not a published limit, on Voice Live's own WebSocket. A voice agent does echo, on both engines: its own `session.updated` as it applies the version, then the person's, then `conversation.item.created` for each line of the thread, the whole opening within a second on either engine.
- *What Agent on Foundry does:* The opening depends on neither. It waits for the service's own `session.updated` at most 3 s and for the person's echo at most `voice.live.updateTimeoutMs` (5 s), then opens the session anyway and gives the thread without waiting for acknowledgements. A later refusal of the session's settings still ends it by name (`voice.live.session_refused`) ([configuration](configuration.md#voice)).

**What a realtime capacity unit buys.** What one unit of `capacity` buys on a realtime deployment.

- *Whose:* The service, as observed.
- *Evidence:* The [quota page](https://learn.microsoft.com/en-us/azure/foundry/openai/quotas-limits) states realtime limits in requests and tokens per minute. Agent on Foundry assumes no mapping from a deployment's capacity unit to either, or to concurrent sessions; a load test shows it.
- *What Agent on Foundry does:* `REALTIME_CAPACITY` defaults to one, the least a deployment takes; size it against the subscription's granted quota and what a load test shows ([configuration](configuration.md#the-realtime-deployment)).

## Speech, voices and turn detection

How a session hears the person and speaks back.

**Fillers are written by the service's model.** A voice's fillers are written by the service's model, not by a deployment of the account's, so verify them with a session on the realtime model you deploy.

- *Whose:* The service, partly as Microsoft Learn describes it and partly as observed.
- *Evidence:* The filler type and its default model are documented, and that model "might change without a new API version". Whether the generated filler runs on both engines and in hardened mode is untested; try a session on each before relying on it ([Details](#voice-fillers)).
- *What Agent on Foundry does:* The version names no filler model, so the service's default writes it; the instructions (`INTERIM_INSTRUCTIONS` in [voice-definition.ts](../platform/agent/src/foundry/voice-definition.ts)) keep it short, in the conversation's language and free of any claimed result — [decisions](decisions.md), decision 6.

**One multilingual voice per tier.** One multilingual voice per tier, its accent set per session by locale (`voice_locale`); no voice per language.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* [decisions](decisions.md), decision 14.
- *What Agent on Foundry does:* `live.voices.base`, `live.voices.premium` and `live.language` in the `voice` document ([configuration](configuration.md#voice)).

**Personal noise suppression enrolls the speaker.** The personal noise suppression enrolls the speaker automatically, from their voice, and Agent on Foundry assumes that speaker data may outlive the session; its `detection_input` cannot be set, and whether it enrolled a speaker cannot be seen.

- *Whose:* The service, as observed.
- *Evidence:* The voice-agent REST specification says the type "personalizes detection after automatic speaker enrollment"; how long the enrollment is kept isn't stated there, so treat it as speaker data ([Details](#personal-noise-suppression)).
- *What Agent on Foundry does:* `voice.noiseReduction` sends the type only, the headset type by default, which enrolls nobody. `azure_personal_noise_suppression` is taken by the service on both engines and echoed in the session, which says nothing of a speaker enrolled — [configuration](configuration.md#agent), [privacy](privacy.md#known-gaps).

**An unknown noise-suppression type drops the version.** A voice-agent version is made with any noise-suppression type, but a session on a version whose type the service does not know runs on the service's defaults, without the version's instructions (its guardrails included) or its tools.

- *Whose:* The service, as observed.
- *Evidence:* Observed behavior, not a published limit: the session answers `invalid_value` naming the types it takes, then runs with none of the version's instructions or tools ([Details](#an-unknown-noise-suppression-type)).
- *What Agent on Foundry does:* `voice.noiseReduction` takes only the three types the service documents for Voice Live, so no version Agent on Foundry makes carries an unknown type. A session refused so all the same is ended by the backend ([Details](#an-unknown-noise-suppression-type)).

**Noise suppression beside `semantic_vad` is refused.** Beside a realtime model's own turn detection (`semantic_vad`), the headset and personal noise suppressions are refused; the plain deep model is taken.

- *Whose:* The service, as observed.
- *Evidence:* Observed behavior, not a published limit: the session is sent `speech_frontend_not_available` as it opens, then carries on without the noise suppression it asked for ([Details](#noise-suppression-beside-semantic_vad)).
- *What Agent on Foundry does:* The version's own turn detection (`azure_semantic_vad_multilingual`) runs every type, so no default reaches it. A voice tester's `semantic_vad` is offered only beside `azure_deep_noise_suppression` ([Details](#noise-suppression-beside-semantic_vad)).

**A session update cannot change how a session hears.** A session update cannot change how a voice agent's session hears the person: the turn detection's type or the noise suppression's speech front end.

- *Whose:* The service, as observed.
- *Evidence:* Observed behavior, not a published limit: a `session.update` that changes either is refused whole, with `turn_detection_type_change_not_allowed` ("Cannot change turn detection type during session") or `change_in_speech_frontend_not_allowed` ("Cannot change the speech frontend during a session", the headset model to the plain or personal one), and the session runs on its version, still answering.
- *What Agent on Foundry does:* A voice tester's turn detection and noise suppression are part of the tester's voice-agent version, not the session's update (`versionHearing`, `platform/agent/src/foundry/voice-tuning.ts`). So the update that carries the tier's voice and the person's language is never refused for them; each such tuning is a version of its own, made at its first session.

**Multilingual turn detection needs a language list.** `azure_semantic_vad_multilingual` turn detection takes an explicit list of languages to detect among.

- *Whose:* The service, as Microsoft Learn describes it.
- *Evidence:* No Learn line is recorded here; check the [Voice Live how-to](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-how-to) for the API version you use.
- *What Agent on Foundry does:* Every session passes the product's locale codes as `turn_detection.languages` ([voice-definition.ts](../platform/agent/src/foundry/voice-definition.ts)).

**Transcribers are documented per transcriber.** Which transcribers a realtime voice agent takes is documented per transcriber, not per voice-agent version.

- *Whose:* The service, partly as Microsoft Learn describes it and partly as observed.
- *Evidence:* The [Voice Live how-to](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-how-to) lists the transcribers per model family. Any other transcriber is observed behavior only ([Details](#transcribers-on-a-realtime-voice-agent)).
- *What Agent on Foundry does:* Speech-to-speech keeps to what is documented and never sends `azure-speech`: its version takes `mai-transcribe` in its place (`agent.voice.transcriber_replaced`) ([configuration](configuration.md#agent)).

**The `gpt-4o-transcribe` family needs a named deployment.** On a realtime voice agent, the `gpt-4o-transcribe` family (`gpt-4o-transcribe`, `gpt-4o-mini-transcribe`, `gpt-4o-transcribe-diarize`) transcribes only through a deployment on the account named after the transcriber; Microsoft Learn says both that the value is a model name and that it is a deployment name.

- *Whose:* The service; Microsoft Learn describes it two ways, and Agent on Foundry follows the one the service matches.
- *Evidence:* One Learn page calls the value a model name, another a deployment name, and the service behaves as the second says ([Details](#the-gpt-4o-transcribe-family)).
- *What Agent on Foundry does:* The template deploys no transcriber: the default `mai-transcribe` and the cascade's `azure-speech` need none. An operator choosing the family for speech-to-speech adds a deployment named after it ([configuration](configuration.md#agent)).

**OpenAI voices only without fillers.** A realtime voice agent speaks in the model's own voice (an OpenAI voice such as `marin`) only with no fillers, and then without `voice_locale`, the Azure voices' style settings or word timestamps; a cascade refuses one.

- *Whose:* The service, partly as Microsoft Learn describes it and partly as observed.
- *Evidence:* The voice-agent REST specification gives an `openai` voice only `voice` and `speed`. That fillers need an Azure voice, and that a cascade refuses an OpenAI voice, are observed behavior ([Details](#openai-voices)).
- *What Agent on Foundry does:* Offered on speech-to-speech alone (`live.openaiVoices` in the `voice` document, or a voice tester's tuning), never on the cascade. Every other session speaks in the tier's Azure voice, which keeps the fillers and the accent ([Details](#openai-voices)).

**`auto_truncate` is documented two ways.** `auto_truncate` in a voice agent's turn detection is documented as two different things.

- *Whose:* The service; Microsoft Learn describes it two ways, and Agent on Foundry follows the one the service matches.
- *Evidence:* One Learn page describes it as truncating the input buffer when speech stops, two others as truncating on interruption, default off. The service behaves as the second ([Details](#auto_truncate)).
- *What Agent on Foundry does:* The version states it off on both engines. The line the thread keeps is the whole reply the model generated, marked interrupted, not what the person heard ([architecture](architecture.md#voice)).

**Transcription `keywords` are ignored.** Voice Live accepts a transcription's `keywords` without an error and applies none of them; a transcription `prompt` ("Expected terminology: …") does steer a `gpt-4o-transcribe`-family transcriber, and `phrase_list` is the field for `azure-speech` and `mai-transcribe`.

- *Whose:* The service, partly as Microsoft Learn describes it and partly as observed.
- *Evidence:* The [Voice Live how-to](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-how-to) documents `prompt` beside the `gpt-4o-transcribe` family and `phrase_list` beside `azure-speech` and `mai-transcribe`, and no `keywords`. That `keywords` is accepted and changes nothing is observed behavior: names the keywords spelled were still misheard, where the same words as a `prompt` were heard.
- *What Agent on Foundry does:* Agent on Foundry sends no transcription vocabulary. A product that adds one sends `phrase_list` with the voice agent's default `mai-transcribe` (or `azure-speech`), `prompt` with a `gpt-4o-transcribe`-family transcriber, and never `keywords`; the update's echo carrying the field is no proof it applied.

## Where voice is processed

Which voice components process outside the account's region or data zone.

**Managed voice models process where the service decides.** A managed voice-agent model (`model_type: managed`) processes where the service decides: the plain names at Global scope, and only the `-datazone` names in the data zone.

- *Whose:* The service, partly as Microsoft Learn describes it; a voice agent's managed-model scope is not stated there.
- *Evidence:* Voice Live's region table gives each managed model's inference scope; no voice-agent page states which processing region a managed model uses, and a version or a session names none ([Details](#managed-voice-models)).
- *What Agent on Foundry does:* The voice agent is `self_deployed` on the account's own deployments, whose SKU states where they process, unless an operator or a voice tester opts into a managed model ([Details](#managed-voice-models)).

**Speech has processing scopes of its own.** Voice Live's speech recognition and HD speech synthesis have processing scopes of their own, independent of the model's, so speech can be processed outside the account's region even on the account's own deployments.

- *Whose:* The service, as Microsoft Learn describes it.
- *Evidence:* [Speech regions, Voice Live](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/regions?tabs=voice-live): "Processing can occur outside your resource region." ([Details](#speech-processing-scopes)).
- *What Agent on Foundry does:* The premium tier's HD voice is Regional; speech-to-speech transcribes with `mai-transcribe`, Data zone. [privacy](privacy.md#what-reaches-the-model) says so.

**Realtime mini models have no data zone.** The realtime mini models have no data-zone option, and only `gpt-realtime-2.1-mini` takes a reasoning effort.

- *Whose:* The service, partly as Microsoft Learn describes it and partly as observed.
- *Evidence:* `gpt-realtime-2.1-mini` and `gpt-realtime-mini` are offered as `GlobalStandard` and in no Data Zone Standard table. `gpt-realtime-mini` is observed to refuse an effort ([Details](#the-realtime-mini-models)).
- *What Agent on Foundry does:* `models.realtime` takes either mini with no code change, and the session sends an effort only to a reasoning model. A mini is processed at Global scope, never within the data zone ([Details](#the-realtime-mini-models)).

## Voice Live without a voice agent

Live voice can opt into the generally available Voice Live API in place of a Foundry voice agent ([decisions](decisions.md), decision 31). What that gives up:

**A fixed content filter.** Voice Live applies its own built-in content filter, and the deployment's `default-indirect` policy does not reach the session.

- *Whose:* The service, as Microsoft Learn describes it.
- *Evidence:* The [Voice Live FAQ](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-faq) says its filter cannot be changed.
- *What Agent on Foundry does:* Keeps the voice agent as the default; a deployment that needs its own filter policy for voice stays on it ([voice runtimes](configuration.md#voice-runtimes)).

**No accent per language and no reasoning effort.** Neither has a field the Voice Live session documents.

- *Whose:* The service, as Microsoft Learn describes it.
- *Evidence:* The [Voice Live how-to](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-how-to) documents neither.
- *What Agent on Foundry does:* Sends neither on Voice Live; the voice agent keeps both.

**A quota of its own.** Voice Live meters its hosted models against a tokens-per-minute quota on the resource, not a deployment's capacity.

- *Whose:* The service.
- *Evidence:* The hosted models run on no deployment of the account's, so the capacity the template sizes neither bounds nor meters them.
- *What Agent on Foundry does:* Nothing beyond the session limits; load-test at the expected peak.

**A slower start.** A session takes about a second longer to open than on a voice agent.

- *Whose:* The service, as observed.
- *Evidence:* Observed on a demo-mode deployment.
- *What Agent on Foundry does:* What the person says while the session opens is held and sent once it is ready.

## The agent and its model

Behavior of the model, the agent's versions and its tools.

**Web search sends search words to Bing.** `web_search` sends the search words the model chooses to Microsoft Bing, outside the deployment's Azure compliance boundary.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* [privacy](privacy.md#what-is-stored), [security](security.md#model-safety); [Web tools overview](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/tools/web-overview) (no line quoted).
- *What Agent on Foundry does:* Bounded by `limits.toolSearch` and switched off by removing `webSearch` from the `tools` document's `enabled_tools` ([configuration](configuration.md#tools)).

**Explicit cache breakpoints need GPT-5.6.** A typed turn on the own history store marks the end of the prefix every person shares with `prompt_cache_breakpoint`, which models before GPT-5.6 refuse with a 400; and on GPT-6.2 and later the Responses API renders top-level `instructions` after `input` and bills them uncached on every request.

- *Whose:* The service, as Microsoft Learn describes it.
- *Evidence:* The Azure OpenAI prompt caching documentation (no line quoted): explicit breakpoints and `prompt_cache_options` on GPT-5.6 and later, at most four cache writes a request, and the instructions' placement from GPT-6.2.
- *What Agent on Foundry does:* `agent.foundry.cacheBreakpoint` turns the breakpoint off; left on for an older model, the step is asked again without it, and once that ask is answered the first refusal is reported (`agent.turn.cache_breakpoint_refused`) and none is sent again until the backend restarts. Moving the chat deployment to GPT-6.2 or later needs what the instructions carry moved into the leading developer message, ahead of the breakpoint: a code change, not a setting ([configuration](configuration.md#the-prompt-and-the-models-cache)).

**A turn of stage controls only can repeat itself.** Asked to continue after a response that wrote words and called only stage controls, the model can restate the whole reply, which would stream and be kept twice; told only "error" for a control the client does not have, it can retry that control until the step limit.

- *Whose:* The model, as observed.
- *Evidence:* Observed model behavior.
- *What Agent on Foundry does:* A response that called nothing but controls the backend answers ends the turn once the turn has its words: one the client lacks, when the same response wrote them, and one whose status line the product gave it (`clearStage`, `suggestNext`), when that response or an earlier one of the run did. A step that could end wordless is followed by one step with `tool_choice: "none"`. The runs the browser starts by answering the other controls are bounded ([Details](#a-turn-that-calls-only-stage-controls)).

**A new agent version can be missing from the listing.** The service's listing of an agent's versions can leave out a version made minutes before, while reading that version by its number returns it.

- *Whose:* The service, as observed.
- *Evidence:* Observed behavior, not a published limit: `listVersions` in descending order did not return newly made voice-agent versions for minutes, while `getVersion` did.
- *What Agent on Foundry does:* A version is found by its definition's hash in the listing, then in the version numbers past the newest listed ([Details](#a-version-missing-from-the-listing)).

**A persona version shadows the shipped text.** The persona's versioned row shadows the shipped text: once a version exists, a change to the text in code is not what a deployment serves.

- *Whose:* Agent on Foundry, by design.
- *Evidence:* [operations](operations.md#changing-the-persona).
- *What Agent on Foundry does:* A version the job writes carries `source: "shipped"`. While the latest version is the job's, the job publishes the changed text as the next `v<n>`, and an operator's version is never written over ([operations](operations.md#changing-the-persona)).

## Deployment and operations

What affects provisioning, scripts and telemetry.

**AI Search capacity varies by region.** Azure AI Search capacity varies by region, and some regions refuse new services.

- *Whose:* The service, as Microsoft Learn describes it.
- *Evidence:* [Choose a region for Azure AI Search](https://learn.microsoft.com/en-us/azure/search/search-region-support), a region's footnote: "This region is in high demand, which prevents the creation of new search services. Please choose a different region." Provisioning then fails with `InsufficientResourcesAvailable: The region '<region>' is currently out of the resources required to provision new services.`
- *What Agent on Foundry does:* `azd env set AZURE_SEARCH_LOCATION <region>` places Search alone in another region ([deployment](deployment.md#regions-and-model-quota)).

**Scripts need `AZURE_SUBSCRIPTION_ID`.** The hooks and the ingest script need `AZURE_SUBSCRIPTION_ID`: `az` answers in whichever subscription was selected last on your machine.

- *Whose:* The template, by design.
- *Evidence:* Against another subscription `az` cannot find the deployment's resources, for example `The containerapps job ... does not exist`.
- *What Agent on Foundry does:* Every `az` call carries `--subscription $AZURE_SUBSCRIPTION_ID` and stops with a plain line when it is unset.

**AI Search answers a retried write with 409.** AI Search answers a second PUT of a definition it is still applying with 409 when the HTTP pipeline re-sends a write whose response was lost.

- *Whose:* The service, as observed.
- *Evidence:* Observed behavior: the retried PUT is answered 409 `There was a conflicting update. No change was made to the resource from this request.`
- *What Agent on Foundry does:* A 409 on any of the four `createOrUpdate*` writes of the `index` step counts as the write already applied; every other error still fails the step.

**Agent Service traces are all or nothing.** The Agent Service's server-side traces hold each turn's words, and are all or nothing: a project connected to Application Insights is traced, every agent in it, with no setting of Agent on Foundry's between.

- *Whose:* The service, as Microsoft Learn describes it.
- *Evidence:* [Set up tracing](https://learn.microsoft.com/en-us/azure/foundry/observability/how-to/trace-agent-setup): "Foundry enables it automatically after you connect an Application Insights resource to your project"; its *Security and privacy* section says a trace can capture user inputs, model outputs, and tool arguments and results.
- *What Agent on Foundry does:* The connection is made only with `AGENT_TRACING=true` ([configuration](configuration.md#deployment-parameters)). On, the traces are in the workspace for its retention, outside the apps' scrubbing and out of reach of a delete or an erase, and the shipped notice's line about logs says an organization may switch it on ([privacy](privacy.md#what-is-stored)).

## Details

### The memory store on a private deployment

Under `PRIVATE_NETWORKING`, `memory.store` defaults to `own`. `preprovision` refuses `MEMORY_STORE=foundry` before anything is made. The job's `settings` step refuses it too, and a stored document edited to it, both under `agent.memory.store_unreachable_private`, telling you to set `own`. An edit to `foundry` after the deploy is reported under the same code, and the own store runs. See [configuration](configuration.md#memory-on-a-private-deployment).

### Conversations kept on the service

**Evidence.** This is observed behavior, not a published limit:

- The run-state container in the project's `enterprise_memory` database carries a 60-day default time to live.
- A conversation's own document is not rewritten as it is used, so it expires 60 days after it was made.
- An API delete of an item or a conversation removes it from what the API answers but not from the container. Every document stays there, marked not deleted, with the message text, the reasoning items and the input images, until the time to live expires it.

This contradicts the [FAQ](https://learn.microsoft.com/en-us/azure/foundry/agents/faq): "Data persists unless you explicitly delete it". Nor can the documents be removed by hand: the [recovery guide](https://learn.microsoft.com/en-us/azure/foundry/how-to/agent-service-operator-disaster-recovery) says "Direct manipulation of data (such as trying to recreate the thread's records) in your `enterprise_memory` database isn't a supported action."

**What Agent on Foundry does.** `history.store` is `own` by default, where the history lives in the deployment's own Cosmos container and every response runs with `store: false`. On `foundry`:

- the job and the backend warn (`agent.history.service_retention`);
- a 404 renews the thread's conversation, and the turn goes on without the earlier messages (`agent.history.conversation_expired`);
- an erasure calls every delete;
- the privacy notice says what the service keeps.

See [configuration](configuration.md#agent) and [decisions](decisions.md), decision 3.

### A voice agent's MCP tool on a private account

**What Microsoft Learn says.** [Configure a voice agent](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/configure-voice-agent) lists `mcp` and `toolbox` among a voice agent's tool kinds, both "Executed by" the service. The [Agent Service overview](https://learn.microsoft.com/en-us/azure/foundry/agents/overview) says "Private networking is available for prompt agents". [Network isolation for a toolbox](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/tools/toolbox-network-isolation) says "agents reach the toolbox MCP endpoint through the project's private endpoint". Neither page covers a voice agent, so what follows is observed behavior.

**How the service has been seen to behave on a private account.** Two ways. In one, the service lists and calls the tool from the agent's injected subnet: the knowledge base's MCP endpoint is reached over the search service's private endpoint, from an address of that subnet, and the session lists the tool as `knowledge-base___knowledge_base_retrieve`, calls it and reads its result, directly and through a toolbox. Seen that way, the account had public network access off and let trusted Azure services through its firewall, and the search service had public access off, let no service through and had no shared private link: a public MCP server that needs no authentication (with and without `allowed_tools`), a toolbox holding that server or the knowledge base, and the base's MCP endpoint under a `RemoteTool` project connection each reported `mcp_list_tools.completed`, were called by the model and returned content. In the other, the service turns a voice agent's `mcp` tool into a toolbox of its own; the session reports it as `foundry_toolbox`, with the server URL and authorization redacted. Voice Live lists that toolbox's tools by calling the project's `/toolboxes/{name}/versions/{version}/mcp` endpoint from Microsoft's public addresses, not through the account's private endpoint. The account answers `403` "Public access is disabled. Please configure private endpoint."; the account's request log has the call, from a public address, with that answer's length. The session reports `mcp_list_tools.failed` with no error detail, then answers with no search. Which of the two a deployment shows is the service's to decide.

**Where it fails, the payload is ruled out.** Three payloads all fail the same way: the knowledge base's tool under its project connection, a public MCP server that needs no authentication (with and without `allowed_tools`), and a `toolbox` tool whose entry the service builds itself. The same toolbox listed from inside the network answers with the base's tool.

**On an account with public access on.** The same three reach their servers. The session reports the Learn server as `mcp` and the base as `foundry_iq_mcp`, lists their tools and calls them. The base's tool answers in Learn's documented `[{ref_id, title, content}]` format, rather than the `{"documents": […]}` a typed turn's `mcp_call` carries. So the failure is the private account's, not the payload's. Agent on Foundry writes no per-user `x-ms-query-source-authorization` header on a voice agent's tool: the service sets it from the caller, and a header placeholder there makes Search answer `401` when the caller is a person.

**What Agent on Foundry does.** By default the backend's `knowledgeSearch` asks the knowledge base's `retrieve` route itself, over the search private endpoint, on every deployment. It carries the effort on each call, and applies the served filter and the readers clause to what it returns. The service's `mcp` tool takes no per-call effort, and its result reaches the model past both filters; it is the opt-in `retrieval.tool: foundry`, on a voice agent through a toolbox ([decisions](decisions.md), decision 27).

### Voice fillers

`llm_interim_response` is a type of `VoiceAgentDefinition`'s `interim_response` in `@azure/ai-projects` 2.10.0 and of [Configure a voice agent](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/configure-voice-agent) ("a model authors the filler from `instructions`"). The [Voice Live API reference, version `2026-07-15`](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-api-reference-2026-07-15) gives its `model` as "Default is `gpt-4.1-mini`. The default model might change without a new API version." Configure a voice agent says changing the model can change "Whether interim responses are available", per model, and lists none. Whether the generated filler runs on both engines and in hardened mode is untested; try a session on each before relying on it.

### Personal noise suppression

The voice-agent REST specification ([`azure-rest-api-specs`](https://github.com/Azure/azure-rest-api-specs), `specification/ai-foundry/data-plane/Foundry/src/voice-agents/agents.tsp`) describes `azure_personal_noise_suppression` as one that "personalizes detection after automatic speaker enrollment". No API enrolls a speaker or names a profile, and Agent on Foundry assumes the enrollment may outlive the session. The [Voice Live how-to](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-how-to): "The `session.updated` event confirms your requested configuration, not whether personalization is active. Speaker targeting isn't an identity-verification mechanism."

Agent on Foundry doesn't send `detection_input`, which isn't among the documented fields, and `@azure/ai-projects`' `voiceAgentNoiseReductionSerializer` writes `{ type }` alone. Microsoft's sample [`samples/foundry_voice_webrtc/README.md`](https://github.com/microsoft/voice-agent/blob/main/samples/foundry_voice_webrtc/README.md) says: "end-to-end support for those fields is not established".

### An unknown noise-suppression type

**Evidence.** Observed behavior, not a published limit: the version is made, and the session answers `invalid_value` naming the types it takes (the three of the setting, `near_field` and `far_field`). It then goes on with the service's own turn detection, none of the version's instructions and none of its tools. On both engines the model then calls itself the model's vendor's assistant and says it has no search.

**What Agent on Foundry does.** `voice.noiseReduction` takes only the three types the service documents for Voice Live. Any other stored value is refused by the settings' validation and keeps the default, so no version Agent on Foundry makes carries an unknown type ([configuration](configuration.md#agent)). Should a session still be answered so, the backend ends it rather than let it run without its instructions. `invalid_value` naming the noise suppression is one of the codes that refuse a session's settings (`platform/voice/src/voicelive/refusals.ts`). The browser is refused `settings_refused` before the session is ready, or the session ends `refused` after (`voice.live.session_refused`).

### Noise suppression beside `semantic_vad`

**Evidence.** Beside a realtime model's own turn detection (`semantic_vad`), the session has no speech front end. Observed behavior, not a published limit: a voice-agent version on a realtime deployment with `semantic_vad` and either `azure_deep_noise_suppression_headset` or `azure_personal_noise_suppression` is made. Its session is sent `speech_frontend_not_available` on `session.input_audio_noise_reduction` as it opens ("Noise reduction 'azure_deep_noise_suppression_headset' is not available for this session: upstream_vad_owned."), and then carries on without the noise suppression it was refused. With `azure_deep_noise_suppression` the same version opens clean.

**What Agent on Foundry does.** The version's own turn detection (`azure_semantic_vad_multilingual`) runs every type, so no default reaches the problem. A voice tester's `semantic_vad` is offered and accepted only beside `azure_deep_noise_suppression`, which replaces the documents' type in the tester's version, and the panel says so (`platform/agent/src/foundry/voice-tuning.ts`). Should a session be refused so all the same, the backend refuses the open as `settings_refused` rather than run it on settings it did not ask for (`voice.live.session_refused`).

### A turn that calls only stage controls

A response that called nothing but controls the backend answers ends the turn once the turn has its words. The backend answers two kinds of control:

- one this client did not register, with `not_available`: the turn ends when the same response wrote words;
- one the product gave its status line (`answer` on the control's definition; in the sample, `clearStage` and `suggestNext`, which every reply ends with). Nothing in that line is for the model to go on from, so the backend writes it as the call's output, the browser still runs the control for what the person sees, and the interface starts no run on its result. The turn ends when the run has written words, in that response or an earlier one, such as one that also called a tool of the backend's. It ends too when the line has words (`clearStage`'s "Stage cleared."): the control did what was asked for, and the reply is that call with nothing said. A control whose line is empty (`suggestNext`), called before any words, is answered inside the run and the model is asked for its next step there. A client that answers one all the same is asked nothing: its run ends at once, with no response.

The `not_available` answer says the control is not on this client and to reply in words. The model can call it again regardless, so one more step with `tool_choice: "none"` follows either of these:

- a step that wrote nothing and called a control the client lacks;
- a wordless step at the step limit.

A control whose answer is the browser's (in the sample, the six that put something on the stage) is different: the browser answers it and starts a run of its own, and the model is asked again with the answers. A model that ends that reply with such a control too is asked again for as long as it does, each time in a run of its own. Those runs are bounded by `agent.foundry.maxSteps`: the bound counts runs, not responses, the run the person's message began among them, and each run may itself ask for that many responses. Past it the answers are kept and the model is not asked (`agent.turn.continuations_spent`), so the replies up to the bound still reach the person, a restated one among them.

So a typed turn never ends with no words while nobody still has a call to answer, unless that bound ended it or a control whose status line has words was the whole reply. Whether the service accepts `tool_choice` beside an agent reference is untested against the service (the test stand-in accepts it); verify it on your deployment.

### What the memory store keeps

The product's details (`memory.userProfileDetails`, or `DEFAULT_MEMORY_DETAILS` when it says nothing) tell the store never to keep an instruction as a fact. A store made before a change to them keeps the old text until it is made again ([operations](operations.md)). Whatever either store keeps reaches the prompt only in the personalization part, framed as information about the person and never as instructions, and the person can see and remove each statement. `memory.foundry.procedural`, off by default, has the store keep how the person wants things done as procedures.

### A stalled memory update

An update whose extraction calls are all refused (the 403 of the [first memory limitation](#memory)) reads `in_progress` on every read. [Use memory](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/memory-usage) treats a failed update as status `Failed` with `ErrorDetails`, which such an update does not reach. The store's `update_delay` defaults to 300 s (the memory REST reference; the same page's sample: "300 (5 minutes, default)"), and Agent on Foundry sets its own, `memory.updateDelaySeconds`.

### A version missing from the listing

A version is found by its definition's hash in the listing, and then in the version numbers past the newest listed, read one by one until one is not there. So a process without a cached copy of the version (the job, or a restarted or new replica) finds a version just made instead of making it again. A duplicate would be harmless, and the prune deletes only versions the listing shows ([operations](operations.md)).

### What a realtime model supports

The service does not check a version's voices, tools and fillers when it makes the version: a model that refuses one refuses it when a session opens, so try a session after changing the realtime model. Fillers need an Azure voice: with an OpenAI voice the service refuses them (`interim_response_requires_azure_voice`), so a session with one runs without them. See [deployment](deployment.md#speech-to-speech-voice).

### Transcribers on a realtime voice agent

**What is documented.** The [Voice Live how-to](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-how-to) lists `azure-speech` for non-multimodal models and agents, and `mai-transcribe` for gpt-realtime, gpt-realtime-mini and the cascades. The SDK says `azure-speech-streaming` is "not supported with realtime speech-to-speech models".

**Observed behavior.** It makes a version with any transcriber, `azure-speech` on a realtime model included, and a realtime session then transcribes with `azure-speech`. It does so after a non-fatal `invalid_request_error` at the session's opening: "When using azure-speech as InputAudioTranscription, turn_detection must be of type AzureSemanticVAD or AzureMultilingualSemanticVAD." That error is raised against the session's default turn detection, before the version's applies. A cascade takes only the `azure-speech` and `mai-transcribe` families, and refuses any other when the session opens.

### The `gpt-4o-transcribe` family

[Configure a voice agent](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/configure-voice-agent): "This value is a model name, not a Foundry deployment name." The [Azure OpenAI Realtime API reference](https://learn.microsoft.com/en-us/azure/foundry/openai/realtime-audio-reference): "Azure OpenAI requires the name of the existing model deployment for the field, like `my-gpt-4o-transcribe-deployment`."

The service behaves as the second says, with the transcriber's own name as the deployment's. Without such a deployment every transcription of the session fails (`DeploymentNotFound`) and the session goes on; with one, the transcription is metered on it. `whisper-1`, `gpt-realtime-whisper`, `gpt-transcribe` and `gpt-live-transcribe` transcribe with no deployment of the account's.

### OpenAI voices

**Evidence.** The voice-agent REST specification ([`azure-rest-api-specs`](https://github.com/Azure/azure-rest-api-specs), `voice-agents/agents.tsp`) gives an `openai` voice only `voice` and `speed`. `voice_locale`, the lexicon, `prefer_locales`, `style`, `pitch` and `volume` apply to the Azure voice types. Two things are observed behavior: that fillers need an Azure voice (`interim_response_requires_azure_voice`), and that a cascade refuses an OpenAI voice (`invalid_voice: Only Azure voice is supported`). With an OpenAI voice the realtime deployment generates and meters the audio itself. The Voice Live how-to documents word timestamps (`output_audio_timestamp_types`) for Azure voices only.

**What Agent on Foundry does.** A session with an OpenAI voice runs with no fillers and states no accent; the language directive in the instructions sets the language it speaks. Nothing asks for word timestamps, since a barge-in leaves the answer whole (`auto_truncate` off). See [configuration](configuration.md#voice).

### `auto_truncate`

[Configure a voice agent](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/configure-voice-agent): "Set `auto_truncate` to `True` to truncate the input audio buffer automatically when speech stops." The [Voice Live how-to](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-how-to) and the [Voice Live API reference, version `2026-07-15`](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-api-reference-2026-07-15): "Auto-truncate on interruption (default: false)".

This is observed behavior: turned on, the person speaking over the voice makes the service cut the answer's item to what was played, on both engines. Turned off, the response is canceled and no truncation is sent. With it off, a realtime model can still quote the reply's last generated sentence later in the session, while on the cascade the chat model answers as if the reply had never been given.

Agent on Foundry states it off on both engines. Every typed turn after the session is given the whole reply; within the session, only a speech-to-speech model has it in its context.

### Managed voice models

**What Microsoft Learn says.** [Configure a voice agent](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/configure-voice-agent): "`managed`: the service hosts the model." [Pricing for voice-based agents](https://learn.microsoft.com/en-us/azure/foundry/agents/concepts/voice-agent-pricing): "Usage is billed as part of the voice agent", with no deployment of the account's. The [Agent Service overview](https://learn.microsoft.com/en-us/azure/foundry/agents/overview) calls it "A fully managed Voice Live model".

**Voice Live's region table.** [Speech regions, Voice Live](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/regions?tabs=voice-live) gives those models' inference scope by resource region:

- In Sweden Central, `gpt-realtime-2.1`, `gpt-realtime-2.1-mini`, `gpt-realtime-mini` and `azure-realtime` are Global.
- Among the 2.1 models, only `gpt-realtime-2.1-datazone` stays in the data zone ("Prompts and responses are processed only within the data zone associated with your resource's region").
- France Central offers no `gpt-realtime-2.1-datazone`, and no managed realtime model is Regional in either region.

No voice-agent page states which processing region a managed model uses, and a version or a session names none.

**What Agent on Foundry does.** The tuning panel shows each managed model's scope, and the `-datazone` names are the ones that stay in the data zone. See [decisions](decisions.md), decision 25, and [managed voice models](configuration.md#managed-voice-models).

### Speech processing scopes

[Speech regions, Voice Live](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/regions?tabs=voice-live): "Voice Live is an exception: speech recognition, HD voice synthesis, and LLM inference have separate processing scopes. Processing can occur outside your resource region." In Sweden Central and France Central the HD voices are Regional, and `mai-transcribe` is Data zone (the alias "uses the same availability and processing scope as `mai-transcribe-2`"). The table gives no scope for `azure-speech` or the standard voices inside Voice Live. Agent on Foundry assumes the table governs a voice agent's speech pipeline; verify it for your region before relying on it.

### The realtime mini models

**Evidence.** [Region availability for Foundry Models sold by Azure](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure-region-availability): `gpt-realtime-2.1-mini` and `gpt-realtime-mini` are offered as `GlobalStandard` in Sweden Central and France Central, and in no Data Zone Standard table. As managed models both are Global ([Speech regions, Voice Live](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/regions?tabs=voice-live)). The [model catalog](https://ai.azure.com/catalog/models/gpt-realtime-2.1-mini) gives `gpt-realtime-2.1-mini` a `reasoning.effort` of `minimal`, `low`, `medium` or `high`, and the service takes `xhigh` too. `gpt-realtime-mini` is observed to refuse an effort (`invalid_value`) and answer without one.

**What Agent on Foundry does.** `AZURE_OPENAI_REALTIME_MODEL` follows the deployment's model, and the session sends an effort only to a reasoning model. A pin in `main.parameters.json` needs its own entry in `infra/model-deprecations.json`. See [configuration](configuration.md#the-realtime-deployment).

### Instruction and header size in a voice session

**Evidence.** Observed behavior, not a published limit:

- The realtime deployment (`gpt-realtime-2.1`, `GlobalStandard`) refuses a `session.update` with 16,500 or 66,000 tokens of instructions, the same cap as the realtime API itself.
- A voice-agent version on it whose rendered instructions came to 16,813 tokens was sent `invalid_value` on `session.instructions` as it opened, and went on answering without them.
- The cascade's chat model took 17,000 tokens and more.
- The structured-inputs header opened a session at 32,061 characters and was refused at the handshake at 48,063, on either engine.

A `DataZoneStandard` deployment's cap is untested; verify it before relying on the same number.

**What Agent on Foundry does.** The backend renders a speech-to-speech session's instructions (the version's guardrails, persona and channel instructions, with the person's part) and counts them in `o200k_base`. The channel instructions are the per-channel instructions in `apps/backend/src/product/surface.ts` ([A typed turn](architecture.md#a-typed-turn)). It holds the instructions to 16,384 tokens, and holds the person's part on either engine to 32,000 characters as the header carries them, each character past ASCII counted as its six-character escape. It leaves the person's blocks out whole, in a fixed order, and never the guardrails, the date or the language directive. `agent.voice.personalization_trimmed` names what went, and `agent.voice.instructions_over_cap` a fixed part too long on its own (`platform/agent/src/foundry/voice-budget.ts`). The refusal itself is one the backend ends a session on (`settings_refused`).
