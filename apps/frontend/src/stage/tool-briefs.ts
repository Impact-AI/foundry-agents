/**
 * The tools the backend briefs the browser to register, as `GET /identity/me`
 * answers them under `stageTools`: a name, the description the model reads
 * and a JSON-schema object for the arguments. The browser registers exactly
 * this list — a handler with no brief is never registered, a brief with no
 * handler is dropped — so the surface block and the controls cannot drift.
 */
export interface StageToolBrief {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
	/**
	 * The status line the backend answers the call with itself, on a tool it
	 * defines with one: the browser runs the tool for what the person sees,
	 * nobody reads its result, and no run follows it ({@link isSettledTool}).
	 */
	answer?: string;
}

export const STAGE_TOOL_NAMES = [
	"showLibrary",
	"openDocument",
	"presentContent",
	"showChart",
	"showRecord",
	"showRecords",
	"clearStage",
	"suggestNext",
] as const;

export type StageToolName = (typeof STAGE_TOOL_NAMES)[number];

/** Whether the backend answers this tool's call itself, as its brief says: no run follows the browser's result. */
export function isSettledTool(
	briefs: readonly StageToolBrief[],
	name: unknown,
): boolean {
	return briefs.some(
		(brief) => brief.name === name && typeof brief.answer === "string",
	);
}

export function isStageToolName(value: unknown): value is StageToolName {
	return (STAGE_TOOL_NAMES as readonly unknown[]).includes(value);
}

const EMPTY_SCHEMA = { type: "object", properties: {} };

function record(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/** The briefs as the wire has them, read defensively; an unknown name is dropped. */
export function readStageToolBriefs(value: unknown): StageToolBrief[] {
	if (!Array.isArray(value)) return [];
	const out: StageToolBrief[] = [];
	for (const entry of value) {
		const brief = record(entry);
		if (!brief || !isStageToolName(brief.name)) continue;
		if (out.some((b) => b.name === brief.name)) continue;
		out.push({
			name: brief.name,
			description:
				typeof brief.description === "string" ? brief.description : "",
			parameters: record(brief.parameters) ?? EMPTY_SCHEMA,
			...(typeof brief.answer === "string" ? { answer: brief.answer } : {}),
		});
	}
	return out;
}

/**
 * What a brief registers with CopilotKit beside its handler. The runtime
 * starts a run after every tool the browser ran unless `followUp` is
 * false: a tool briefed with an `answer` already has the backend's, so a run
 * on its result would ask the model to go on from a reply it had finished.
 */
export function briefRegistration(brief: StageToolBrief) {
	return {
		name: brief.name,
		description: brief.description,
		parameters: briefSchema(brief),
		followUp: typeof brief.answer !== "string",
	};
}

/**
 * A brief's JSON schema as the Standard Schema object CopilotKit's frontend
 * tool takes. The runtime reads `toJSONSchema` first and sends that to the
 * agent as is; the validator passes the arguments through, because every
 * handler already reads them defensively.
 */
export function briefSchema(brief: StageToolBrief) {
	return {
		"~standard": {
			version: 1 as const,
			vendor: "stage-brief",
			validate: (value: unknown) => ({
				value: (record(value) ?? {}) as Record<string, unknown>,
			}),
		},
		toJSONSchema: () => brief.parameters,
	};
}
