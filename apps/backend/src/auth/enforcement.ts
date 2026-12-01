import { type AuthMode, authMode } from "@platform/identity";
import {
	type AccessSettings,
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
 * For the backend's start: refused while the stored settings cannot work
 * under this process's sign-in mode. Settings no store has answered for yet
 * refuse nothing here; every search is refused on them until they are read.
 */
export async function assertEnforceable(): Promise<void> {
	const settings = await readableSettings();
	const refusal = settings && enforcementRefusal(settings, authMode());
	if (refusal) throw new Error(refusal);
}

/** For the job's steps, which have no later request to try again on. */
export async function assertEnforceableSettled(): Promise<void> {
	const refusal = enforcementRefusal(await settledAccessSettings(), authMode());
	if (refusal) throw new Error(refusal);
}
