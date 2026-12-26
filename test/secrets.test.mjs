// The token moves out of the settings file exactly once, and never at the cost of
// the only copy of it. Whatever the secret store does, a device that could sync
// before an upgrade has to be able to sync after it, and against the same vault,
// and nothing the plugin writes may replace a token somebody else is using.
import test from "node:test";
import assert from "node:assert/strict";
import { TOKEN_ID, migrateToken, readToken, storeToken } from "./_secrets.mjs";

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
	assert.equal(migrateToken(saved, store, "My Notes"), true);
	assert.equal("token" in saved, false);
	assert.equal(saved.tokenSecretId, TOKEN_ID);
	assert.equal(readToken(store, saved.tokenSecretId), "obs_abc");
});

test("machines with their own stores write identical settings", () => {
	// A settings file kept in git across machines: each upgrades on its own, and
	// what each writes back has to be the same file, not a merge conflict.
	const laptop = { serverUrl: "https://sync.example.com", token: "obs_shared" };
	const desktop = structuredClone(laptop);
	migrateToken(laptop, memoryStore(), "Notes", fixed("aaaa"));
	migrateToken(desktop, memoryStore(), "notes-clone", fixed("bbbb"));
	assert.deepEqual(laptop, desktop);
});

test("two vaults sharing one store keep their own tokens", () => {
	// Secret storage on a phone has been reported to be shared by every vault on
	// it. The second vault must not take over the first one's token.
	const store = memoryStore();
	const work = { token: "obs_work" };
	const home = { token: "obs_home" };
	migrateToken(work, store, "Work", fixed("aaaa"));
	migrateToken(home, store, "Home", fixed("bbbb"));
	assert.equal(work.tokenSecretId, TOKEN_ID);
	assert.equal(home.tokenSecretId, "lockstep-sync-token-home-bbbb");
	assert.equal(readToken(store, work.tokenSecretId), "obs_work");
	assert.equal(readToken(store, home.tokenSecretId), "obs_home");
});

test("the same token already stored is reused, not duplicated", () => {
	const store = memoryStore();
	store.setSecret(TOKEN_ID, "obs_abc");
	assert.equal(storeToken(store, "obs_abc", "Notes", fixed("aaaa")), TOKEN_ID);
	assert.equal(store.secrets.size, 1);
});

test("pairing again leaves the old token behind rather than overwriting it", () => {
	// The plain ID may be shared with another vault on a phone, so a new token for
	// this one goes beside it. A leftover entry is visible; an overwrite is not.
	const store = memoryStore();
	const saved = { token: "obs_old" };
	migrateToken(saved, store, "Notes", fixed("aaaa"));
	const id = storeToken(store, "obs_new", "Notes", fixed("bbbb"));
	assert.equal(id, "lockstep-sync-token-notes-bbbb");
	assert.equal(store.secrets.get(TOKEN_ID), "obs_old");
	assert.equal(store.secrets.get(id), "obs_new");
});

test("a secret somebody picked is never written to", () => {
	// A token left by a downgrade is the newer one and has to be kept, but not by
	// overwriting a secret that may belong to another plugin.
	const store = memoryStore();
	store.setSecret("my-shared-token", "someone-elses");
	const saved = { tokenSecretId: "my-shared-token", token: "obs_new" };
	assert.equal(migrateToken(saved, store, "Notes"), true);
	assert.equal(saved.tokenSecretId, TOKEN_ID);
	assert.equal(readToken(store, saved.tokenSecretId), "obs_new");
	assert.equal(store.secrets.get("my-shared-token"), "someone-elses");
});

test("a clash of the random part is checked like the plain ID", () => {
	const store = memoryStore();
	store.setSecret(TOKEN_ID, "obs_one");
	store.setSecret("lockstep-sync-token-notes-aaaa", "obs_two");
	const suffixes = ["aaaa", "bbbb"];
	const id = storeToken(store, "obs_three", "Notes", () => suffixes.shift());
	assert.equal(id, "lockstep-sync-token-notes-bbbb");
	assert.equal(store.secrets.get("lockstep-sync-token-notes-aaaa"), "obs_two");
});

test("a broken random source fails instead of spinning", () => {
	const store = memoryStore();
	store.setSecret(TOKEN_ID, "obs_one");
	store.setSecret("lockstep-sync-token-notes-aaaa", "obs_two");
	assert.throws(() => storeToken(store, "obs_three", "Notes", fixed("aaaa")));
});

test("vault names make valid fallback IDs, whatever they contain", () => {
	const occupied = () => {
		const store = memoryStore();
		store.setSecret(TOKEN_ID, "obs_other");
		return store;
	};
	assert.equal(storeToken(occupied(), "t", "Заметки", fixed("dddd")), "lockstep-sync-token-dddd");
	assert.equal(storeToken(occupied(), "t", "  Work / 2026!  ", fixed("eeee")), "lockstep-sync-token-work-2026-eeee");
	const long = storeToken(occupied(), "t", "a".repeat(39) + " b", fixed("ffff"));
	assert.match(long, /^[a-z0-9]+(-[a-z0-9]+)*$/, "no doubled or trailing dash after the cut");
	assert.match(storeToken(occupied(), "t", "Notes"), /-[0-9a-f]{4}$/, "the real random part is four hex characters");
});

test("a second launch changes nothing", () => {
	const store = memoryStore();
	const saved = { token: "obs_abc" };
	migrateToken(saved, store, "Notes");
	const after = structuredClone(saved);
	assert.equal(migrateToken(saved, store, "Notes"), false);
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
