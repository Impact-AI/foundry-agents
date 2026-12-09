import type { DocumentAccess } from "../types";
import {
	entryObject,
	type Manifest,
	manifestEntryFor,
	parseManifest,
	stringEntries,
} from "./manifest";

/**
 * Who may read each file of a library, from the `access.json` at its root:
 * `{ "<path or glob>": { "oids": [...], "groups": [...] }, "*": { ... } }`,
 * resolved by the manifests' one rule, and a file none of its entries names
 * gets the readers the settings say. A manifest that cannot be read fails
 * the whole load before a file is described, since a file indexed with the
 * wrong readers is retrievable by the wrong people until somebody notices.
 */

export const ACCESS_MANIFEST_NAME = "access.json";

export type AccessManifest = Manifest<DocumentAccess>;

const ID = { one: "an id", many: "ids" };

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The ids, an object id in lower case: Entra ID writes one that way in a
 * token, and both enforcers match a reader's id by its exact characters, so
 * an id pasted in capitals would name nobody.
 */
function ids(value: unknown, where: string): string[] {
	return [
		...new Set(
			stringEntries(value, where, ID).map((id) =>
				GUID.test(id) ? id.toLowerCase() : id,
			),
		),
	];
}

function entryAccess(value: unknown, key: string): DocumentAccess {
	const given = entryObject(value, key, ["oids", "groups"]);
	return {
		oids: ids(given.oids, `entry "${key}".oids`),
		groups: ids(given.groups, `entry "${key}".groups`),
	};
}

/** The manifest's text as entries, or a typed error naming what is wrong. */
export function parseAccessManifest(
	text: string,
	path = ACCESS_MANIFEST_NAME,
): AccessManifest {
	return parseManifest(text, path, entryAccess);
}

/** The readers the manifest names for one file, or null when it names none. */
export function manifestAccessFor(
	manifest: AccessManifest | null,
	relPath: string,
): DocumentAccess | null {
	return manifestEntryFor(manifest, relPath);
}
