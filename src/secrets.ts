// SPDX-License-Identifier: MIT

import type { SecretStorage } from "obsidian";

/**
 * Every secret ID this plugin creates starts with this, and only those IDs are ever
 * written to. Somebody can point the setting at any other secret; the plugin reads
 * it but never overwrites it, because it may belong to another plugin.
 */
export const TOKEN_ID_PREFIX = "lockstep-sync-token-";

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
 * Where this vault's token is written: the ID already selected if the plugin made
 * it, otherwise a new one.
 *
 * One fixed ID for every vault would be simpler, and wrong on a phone: secret
 * storage there has been reported to be shared by every vault on the device, so a
 * setup link opened in one vault would hand its token to all of them, and another
 * vault would quietly start syncing into the wrong server vault. The vault's name
 * is in the ID so the entries can be told apart in Obsidian's Keychain settings,
 * and the random part because two vaults in different folders can share a name.
 * The ID is chosen once and kept in the settings, so renaming the vault later
 * changes nothing.
 */
export function tokenIdFor(currentId: string, vaultName: string, random: () => string = randomSuffix): string {
	if (currentId.startsWith(TOKEN_ID_PREFIX)) return currentId;
	// IDs are lowercase letters, digits and dashes; a name with none of those, in
	// Cyrillic say, simply contributes nothing.
	const slug = vaultName
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, 40)
		.replace(/^-+|-+$/g, "");
	return `${TOKEN_ID_PREFIX}${slug ? `${slug}-` : ""}${random()}`;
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
	const current = typeof saved["tokenSecretId"] === "string" ? saved["tokenSecretId"] : "";
	const id = tokenIdFor(current, vaultName, random);
	try {
		store.setSecret(id, token);
	} catch {
		return false;
	}
	saved["tokenSecretId"] = id;
	delete saved["token"];
	return true;
}
