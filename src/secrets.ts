// SPDX-License-Identifier: MIT

import type { SecretStorage } from "obsidian";

/**
 * The name the device token is kept under when this plugin chooses it: on the move
 * out of an old settings file, and when a setup link is opened. Somebody can point
 * the setting at any other secret afterwards; this is only where the plugin itself
 * ever writes.
 */
export const DEFAULT_TOKEN_SECRET = "lockstep-sync-token";

/** Only the two calls the plugin makes, so a test can hand in a plain object. */
export type SecretStore = Pick<SecretStorage, "getSecret" | "setSecret">;

/**
 * The token for this device, or nothing. A name with no secret behind it is the
 * normal case on a device that received a copied settings file, and has to read as
 * "not configured" rather than as an empty bearer header sent to the server.
 */
export function readToken(store: SecretStore, name: string): string {
	if (!name) return "";
	return (store.getSecret(name) ?? "").trim();
}

/**
 * Move a token written by an older version out of the settings file and into the
 * secret store. Returns true when the settings changed and need saving.
 *
 * If the store refuses, the token stays where it was. It is the only copy on this
 * device, and losing it means fetching a new one from the server; sitting in the
 * file for one more launch costs nothing the previous version did not already.
 */
export function migrateToken(saved: Record<string, unknown>, store: SecretStore): boolean {
	const token = typeof saved["token"] === "string" ? saved["token"].trim() : "";
	if (!token) {
		// An empty leftover is still a key the type no longer has.
		if ("token" in saved) {
			delete saved["token"];
			return true;
		}
		return false;
	}
	try {
		store.setSecret(DEFAULT_TOKEN_SECRET, token);
	} catch {
		return false;
	}
	// Pointed at where the token now is, whatever name was there: a file holding both
	// came from a downgrade, and the token the older version wrote is the newer one.
	saved["tokenSecret"] = DEFAULT_TOKEN_SECRET;
	delete saved["token"];
	return true;
}
