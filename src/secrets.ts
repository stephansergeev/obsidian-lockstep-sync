// SPDX-License-Identifier: MIT

import type { SecretStorage } from "obsidian";

/**
 * Where the device token goes when nothing else already holds that ID: the plain
 * name on nearly every device, the same on each, so a settings file shared between
 * machines comes out identical from all of them.
 */
export const TOKEN_ID = "lockstep-sync-token";

/** Only the two calls the plugin makes, so a test can hand in a plain object. */
export type SecretStore = Pick<SecretStorage, "getSecret" | "setSecret">;

/**
 * The token for this device, or nothing. An ID with no secret behind it is the
 * normal case on a device that received a copied settings file, and has to read as
 * "not configured" rather than as an empty bearer header sent to the server.
 */
export function readToken(store: SecretStore, id: string): string {
	if (!id) return "";
	return (store.getSecret(id) ?? "").trim();
}

/** Four hex characters, enough to tell apart two vaults that share a name. */
export function randomSuffix(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(2));
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Store a token and return the ID it went under. The plain ID if it is empty or
 * already holds this very token, otherwise a new one beside it.
 *
 * Nothing is ever written over a different value. Secret storage on a phone has
 * been reported to be shared by every vault on the device, so the plain ID holding
 * some other token may well mean another vault is syncing with it, and replacing it
 * would quietly send that vault into the wrong server vault. The cost is that
 * pairing a vault again leaves its old token behind in Obsidian's Keychain settings,
 * where it can be deleted; that is visible, and an overwrite would not be.
 *
 * The fallback carries the vault's name so the entries can be told apart in the
 * Keychain, and a random part because two vaults in different folders can share a
 * name. Throws whatever the store throws.
 */
export function storeToken(
	store: SecretStore,
	token: string,
	vaultName: string,
	random: () => string = randomSuffix,
): string {
	// IDs are lowercase letters, digits and dashes; a name with none of those, in
	// Cyrillic say, simply contributes nothing.
	const slug = vaultName
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, 40)
		.replace(/^-+|-+$/g, "");
	let id = TOKEN_ID;
	// A clash of the random part is one in 65536 and is checked like any other; the
	// bound only stops a broken random source from spinning forever.
	for (let tries = 0; !free(store, id, token); tries++) {
		if (tries === 16) throw new Error("no free secret ID for the device token");
		id = `${TOKEN_ID}-${slug ? `${slug}-` : ""}${random()}`;
	}
	store.setSecret(id, token);
	return id;
}

function free(store: SecretStore, id: string, token: string): boolean {
	const held = readToken(store, id);
	return held === "" || held === token;
}

/**
 * Move a token written by an older version out of the settings file and into the
 * secret store. Returns true when the settings changed and need saving.
 *
 * If the store refuses, the token stays where it was. It is the only copy on this
 * device, and losing it means fetching a new one from the server; sitting in the
 * file for one more launch costs nothing the previous version did not already.
 */
export function migrateToken(
	saved: Record<string, unknown>,
	store: SecretStore,
	vaultName: string,
	random: () => string = randomSuffix,
): boolean {
	const token = typeof saved["token"] === "string" ? saved["token"].trim() : "";
	if (!token) {
		// An empty leftover is still a key the type no longer has.
		if ("token" in saved) {
			delete saved["token"];
			return true;
		}
		return false;
	}
	// A file holding both a token and an ID came from a downgrade, and the token the
	// older version wrote is the newer one, so the setting follows it.
	let id: string;
	try {
		id = storeToken(store, token, vaultName, random);
	} catch {
		return false;
	}
	saved["tokenSecretId"] = id;
	delete saved["token"];
	return true;
}
