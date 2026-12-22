// The token moves out of the settings file exactly once, and never at the cost of
// the only copy of it. Whatever the secret store does, a device that could sync
// before an upgrade has to be able to sync after it.
import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_TOKEN_SECRET, migrateToken, readToken } from "./_secrets.mjs";

function memoryStore() {
	const secrets = new Map();
	return {
		secrets,
		getSecret: (id) => secrets.get(id) ?? null,
		setSecret: (id, value) => void secrets.set(id, value),
	};
}

test("an old token moves into the store and out of the file", () => {
	const store = memoryStore();
	const saved = { serverUrl: "https://sync.example.com", token: " obs_abc " };
	assert.equal(migrateToken(saved, store), true);
	assert.equal("token" in saved, false);
	assert.equal(saved.tokenSecretId, DEFAULT_TOKEN_SECRET);
	assert.equal(store.secrets.get(DEFAULT_TOKEN_SECRET), "obs_abc");
	assert.equal(readToken(store, saved.tokenSecretId), "obs_abc");
});

test("a token left by a downgrade wins over the ID already there", () => {
	// An older version keeps unknown keys, so a file can hold both. The token it
	// wrote is the newer one, and the ID has to follow it.
	const store = memoryStore();
	store.setSecret("my-shared-token", "obs_old");
	const saved = { tokenSecretId: "my-shared-token", token: "obs_new" };
	assert.equal(migrateToken(saved, store), true);
	assert.equal(saved.tokenSecretId, DEFAULT_TOKEN_SECRET);
	assert.equal(readToken(store, saved.tokenSecretId), "obs_new");
	assert.equal(store.secrets.get("my-shared-token"), "obs_old", "someone else's secret is untouched");
});

test("a second launch changes nothing", () => {
	const store = memoryStore();
	const saved = { token: "obs_abc" };
	migrateToken(saved, store);
	const after = structuredClone(saved);
	assert.equal(migrateToken(saved, store), false);
	assert.deepEqual(saved, after);
});

test("an empty leftover key is dropped without writing a secret", () => {
	const store = memoryStore();
	const saved = { token: "" };
	assert.equal(migrateToken(saved, store), true);
	assert.equal("token" in saved, false);
	assert.equal(store.secrets.size, 0);
	assert.equal(saved.tokenSecretId, undefined);
});

test("a store that refuses leaves the token where it was", () => {
	const store = {
		getSecret: () => null,
		setSecret: () => {
			throw new Error("refused");
		},
	};
	const saved = { token: "obs_abc" };
	assert.equal(migrateToken(saved, store), false);
	assert.equal(saved.token, "obs_abc");
	assert.equal(saved.tokenSecretId, undefined);
});

test("no ID, or an ID with nothing behind it, reads as no token", () => {
	const store = memoryStore();
	assert.equal(readToken(store, ""), "");
	assert.equal(readToken(store, "missing-here"), "");
});
