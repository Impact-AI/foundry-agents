import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SEARCH_SIGN_IN_SCOPE } from "./search-token";
import { providerOnly } from "./sign-in";

test("the backend is told which provider signed the person in, and none of the provider's tokens", () => {
	expect(
		providerOnly({
			provider: "microsoft-entra-id",
			access_token: "a",
			id_token: "i",
			refresh_token: "r",
		} as never),
	).toEqual({ provider: "microsoft-entra-id" });
	expect(providerOnly(null)).toBeNull();
	expect(providerOnly({} as never)).toBeNull();
});

test("the sign-in asks the provider for no refresh token, except where the deployment redeems one for the person's Search token; nothing else here would use one", () => {
	const config = readFileSync(
		join(import.meta.dir, "..", "auth.config.ts"),
		"utf8",
	);
	// The one scope the config spells out; the other is the switch's, from one module.
	expect(config).toContain(': "openid profile email",');
	expect(config).not.toContain("offline_access");
	expect(config.match(/SEARCH_SIGN_IN_SCOPE/g)).toHaveLength(2);
	expect(config).toContain("scope: searchPermissionsOn()");
	expect(SEARCH_SIGN_IN_SCOPE).toBe(
		"offline_access https://search.azure.com/user_impersonation",
	);
});
