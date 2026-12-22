// The token moves out of the settings file exactly once, and never at the cost of
// the only copy of it. Whatever the secret store does, a device that could sync
// before an upgrade has to be able to sync after it, and against the same vault.
import test from "node:test";
import assert from "node:assert/strict";
import { TOKEN_ID_PREFIX, migrateToken, readToken, tokenIdFor } from "./_secrets.mjs";

function memoryStore() {
	const secrets = new Map();
	return {
		secrets,
		getSecret: (id) => secrets.get(id) ?? null,
		setSecret: (id, value) => {
			// What Obsidian enforces, so an ID the plugin builds badly fails here too.
			if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`invalid secret ID: ${id}`);
			secrets.set(id, value);
		},
	};
}

const fixed = (suffix) => () => suffix;

test("an old token moves into the store and out of the file", () => {
	const store = memoryStore();
	const saved = { serverUrl: "https://sync.example.com", token: " obs_abc " };
	assert.equal(migrateToken(saved, store, "My Notes", fixed("3f9a")), true);
	assert.equal("token" in saved, false);
	assert.equal(saved.tokenSecretId, "lockstep-sync-token-my-notes-3f9a");
	assert.equal(readToken(store, saved.tokenSecretId), "obs_abc");
});

test("two vaults sharing one store keep their own tokens", () => {
	// Secret storage on a phone has been reported to be shared by every vault on
	// it. Two vaults with the same name, upgraded one after the other, must still
	// each sync with the token that was theirs.
	const store = memoryStore();
	const work = { token: "obs_work" };
	const copy = { token: "obs_copy" };
	migrateToken(work, store, "Notes", fixed("aaaa"));
	migrateToken(copy, store, "Notes", fixed("bbbb"));
	assert.notEqual(work.tokenSecretId, copy.tokenSecretId);
	assert.equal(readToken(store, work.tokenSecretId), "obs_work");
	assert.equal(readToken(store, copy.tokenSecretId), "obs_copy");
});

test("a vault's own ID is reused, not replaced", () => {
	const mine = "lockstep-sync-token-notes-aaaa";
	assert.equal(tokenIdFor(mine, "Renamed since", fixed("bbbb")), mine);
});

test("a secret somebody picked is never written to", () => {
	// A token left by a downgrade is the newer one and has to be kept, but not by
	// overwriting a secret that may belong to another plugin.
	const store = memoryStore();
	store.setSecret("my-shared-token", "someone-elses");
	const saved = { tokenSecretId: "my-shared-token", token: "obs_new" };
	assert.equal(migrateToken(saved, store, "Notes", fixed("cccc")), true);
	assert.equal(saved.tokenSecretId, "lockstep-sync-token-notes-cccc");
	assert.equal(readToken(store, saved.tokenSecretId), "obs_new");
	assert.equal(store.secrets.get("my-shared-token"), "someone-elses");
});

test("a vault name with no latin letters still makes a valid ID", () => {
	assert.equal(tokenIdFor("", "Заметки", fixed("dddd")), "lockstep-sync-token-dddd");
	assert.equal(tokenIdFor("", "  Work / 2026!  ", fixed("eeee")), "lockstep-sync-token-work-2026-eeee");
	const long = tokenIdFor("", "a".repeat(39) + " b", fixed("ffff"));
	assert.match(long, /^[a-z0-9]+(-[a-z0-9]+)*$/, "no doubled or trailing dash after the cut");
});

test("the random part is four hex characters", () => {
	const id = tokenIdFor("", "Notes");
	assert.ok(id.startsWith(TOKEN_ID_PREFIX));
	assert.match(id, /-[0-9a-f]{4}$/);
});

test("a second launch changes nothing", () => {
	const store = memoryStore();
	const saved = { token: "obs_abc" };
	migrateToken(saved, store, "Notes", fixed("aaaa"));
	const after = structuredClone(saved);
	assert.equal(migrateToken(saved, store, "Notes", fixed("bbbb")), false);
	assert.deepEqual(saved, after);
});

test("an empty leftover key is dropped without writing a secret", () => {
	const store = memoryStore();
	const saved = { token: "" };
	assert.equal(migrateToken(saved, store, "Notes"), true);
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
	assert.equal(migrateToken(saved, store, "Notes"), false);
	assert.equal(saved.token, "obs_abc");
	assert.equal(saved.tokenSecretId, undefined);
});

test("no ID, or an ID with nothing behind it, reads as no token", () => {
	const store = memoryStore();
	assert.equal(readToken(store, ""), "");
	assert.equal(readToken(store, "missing-here"), "");
});
