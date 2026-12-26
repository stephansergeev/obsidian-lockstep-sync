// The configuration folder syncs to its own server vault, opted into per device
// after a preview. Two devices, one real server with two vaults, the real engine.
import test from "node:test";
import assert from "node:assert/strict";
import { startServer, makeDevice } from "./harness/device.mjs";
import { ConfigSync, ConfigBlocked, ConfigUnreachable, isTemporaryFailure, CONFIG_MAX_FILE_BYTES } from "./_config-sync.mjs";

const CONFIG = ".obsidian";
const PLUGIN = `${CONFIG}/plugins/lockstep-sync`;

/**
 * Every file under the configuration folder, path to text. The vault's own
 * snapshot skips dot folders, as Obsidian's file list does, so it cannot see these.
 */
async function configFiles(vault) {
	const out = {};
	const walk = async (dir) => {
		const listing = await vault.adapter.list(dir);
		for (const f of listing.files) out[f] = await vault.read(f);
		for (const d of listing.folders) await walk(d);
	};
	if (await vault.exists(CONFIG)) await walk(CONFIG);
	return out;
}

/** What the preview's button does: opt in, then the first run. */
async function turnOn(config, preview, choice) {
	await config.enable(preview, choice);
	return config.run(true);
}

/** A device's config sync, wired the way main.ts wires it. */
function configFor(server, device, token, enabled = false) {
	device.isConfigEnabled = () => enabled;
	const config = new ConfigSync({
		app: { vault: device.vault },
		configDir: CONFIG,
		pluginDir: PLUGIN,
		settings: () => device.settings,
		token: () => token,
		notesVault: async () => "test",
		isEnabled: () => enabled,
		setEnabled: (on) => {
			enabled = on;
		},
		onConflict: (path) => (device.configConflicts ??= []).push(path),
		onDeletionsPending: (paths) => {
			device.configDeletions = paths;
		},
		stopped: () => false,
		trace: (line) => device.logs.push(line),
		log: (message, error) => device.logs.push(`${message}: ${error ?? ""}`),
	});
	return config;
}

async function setup() {
	const server = await startServer();
	const a = await makeDevice(server, "mac", server.tokens.a);
	const b = await makeDevice(server, "iphone", server.tokens.b);
	const ca = configFor(server, a, server.tokens.configA);
	const cb = configFor(server, b, server.tokens.configB);
	await ca.load();
	await cb.load();
	return {
		server,
		a,
		b,
		ca,
		cb,
		async cleanup() {
			await a.cleanup();
			await b.cleanup();
			await server.stop();
		},
	};
}

/** B goes first into an empty config vault, so the server holds B's folder. */
async function bFirst(cb, b) {
	await b.vault.write(`${CONFIG}/app.json`, '{"from":"iphone"}');
	await b.vault.write(`${CONFIG}/hotkeys.json`, "{}");
	const preview = await cb.preview();
	assert.deepEqual(
		preview.items.map((i) => `${i.action} ${i.path}`),
		[`upload ${CONFIG}/app.json`, `upload ${CONFIG}/hotkeys.json`],
	);
	await turnOn(cb, preview, "server");
}

/** A's own folder: one file that differs, one only here. */
async function aFolder(a) {
	await a.vault.write(`${CONFIG}/app.json`, '{"from":"the mac"}');
	await a.vault.write(`${CONFIG}/themes/t.css`, "body{}");
}

const BIG = `${CONFIG}/plugins/big/cache.bin`;
async function writeBig(vault) {
	await vault.writeBinary(BIG, new Uint8Array(CONFIG_MAX_FILE_BYTES + 1).buffer);
}

test("the preview says what the first run would do, and changes nothing", async (t) => {
	const { server, a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	await bFirst(cb, b);
	await aFolder(a);
	await writeBig(a.vault);

	const before = await configFiles(a.vault);
	const changesBefore = await server.rawChanges(server.tokens.configA);
	const preview = await ca.preview();

	assert.deepEqual(
		preview.items.map((i) => `${i.action} ${i.path}`),
		[
			`different ${CONFIG}/app.json`,
			`download ${CONFIG}/hotkeys.json`,
			`too-large ${CONFIG}/plugins/big/cache.bin`,
			`upload ${CONFIG}/themes/t.css`,
		],
	);
	assert.deepEqual(await configFiles(a.vault), before, "nothing on disk changed");
	assert.deepEqual(await server.rawChanges(server.tokens.configA), changesBefore, "nothing on the server changed");
	assert.equal(ca.index.size, 0, "nothing was indexed");
});

test("using the server's versions backs up this device's and uploads nothing over them", async (t) => {
	const { server, a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	await bFirst(cb, b);
	await aFolder(a);

	await turnOn(ca, await ca.preview(), "server");

	assert.equal(await a.vault.read(`${CONFIG}/app.json`), '{"from":"iphone"}');
	assert.equal(await a.vault.read(`${CONFIG}/hotkeys.json`), "{}", "files only on the server arrive");
	const files = await configFiles(a.vault);
	const backup = Object.keys(files).find((p) => p.startsWith(`${ca.backupDir}/`) && p.endsWith("/app.json"));
	assert.ok(backup, `a backup exists: ${Object.keys(files).join(", ")}`);
	assert.equal(files[backup], '{"from":"the mac"}', "and holds this device's version");

	await cb.run();
	assert.equal(await b.vault.read(`${CONFIG}/themes/t.css`), "body{}", "files only here go up");
	assert.equal(await b.vault.read(`${CONFIG}/app.json`), '{"from":"iphone"}', "the server's version stands");
	const paths = (await server.rawChanges(server.tokens.configA)).entries.map((e) => e.path);
	assert.ok(!paths.some((p) => p.includes("conflict")), "no conflict copies on the first run");
});

test("using this device's versions backs up the server's and sends this device's", async (t) => {
	const { a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	await bFirst(cb, b);
	await aFolder(a);

	await turnOn(ca, await ca.preview(), "local");

	assert.equal(await a.vault.read(`${CONFIG}/app.json`), '{"from":"the mac"}');
	const files = await configFiles(a.vault);
	const backup = Object.keys(files).find((p) => p.startsWith(`${ca.backupDir}/`) && p.endsWith("/app.json"));
	assert.ok(backup);
	assert.equal(files[backup], '{"from":"iphone"}', "the server's version is kept");

	await cb.run();
	assert.equal(await b.vault.read(`${CONFIG}/app.json`), '{"from":"the mac"}', "this device's version reached the other");
	assert.equal(b.index.conflicts.length + cb.index.conflicts.length, 0);
});

test("after opting in, changes, new files and deletions travel both ways", async (t) => {
	const { a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	await bFirst(cb, b);
	await turnOn(ca, await ca.preview(), "server");

	// Written without telling anybody, as Obsidian does with its own settings.
	await a.vault.write(`${CONFIG}/app.json`, '{"from":"the mac, later"}');
	await a.vault.write(`${CONFIG}/snippets/new.css`, "p{}");
	await a.vault.remove(`${CONFIG}/hotkeys.json`);
	await ca.run();
	ca.approveDeletions(a.configDeletions);
	await ca.run();
	await cb.run();

	assert.equal(await b.vault.read(`${CONFIG}/app.json`), '{"from":"the mac, later"}');
	assert.equal(await b.vault.read(`${CONFIG}/snippets/new.css`), "p{}");
	assert.equal(await b.vault.exists(`${CONFIG}/hotkeys.json`), false);

	await b.vault.write(`${CONFIG}/app.json`, '{"from":"iphone, later on"}');
	await cb.run();
	await ca.run();
	assert.equal(await a.vault.read(`${CONFIG}/app.json`), '{"from":"iphone, later on"}');
});

test("a device that has not opted in is left alone", async (t) => {
	const { a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	await bFirst(cb, b);
	await a.vault.write(`${CONFIG}/app.json`, '{"from":"the mac"}');

	assert.equal(await ca.run(), null, "no run without opting in");
	await a.sync();
	assert.equal(await a.vault.read(`${CONFIG}/app.json`), '{"from":"the mac"}');
	assert.equal(await a.vault.exists(`${CONFIG}/hotkeys.json`), false);
});

test("this device's sync state never leaves it, its settings do", async (t) => {
	const { server, b, cb, cleanup } = await setup();
	t.after(cleanup);
	for (const p of ["index.json", "index.prev.json", "sync-log.txt", "data.json"]) {
		await b.vault.write(`${PLUGIN}/${p}`, "{}");
	}
	await b.vault.write(`${CONFIG}/workspace.json`, "{}");
	await b.vault.write(`${CONFIG}/plugins/x/.git/HEAD`, "ref");
	await turnOn(cb, await cb.preview(), "server");
	await cb.run();

	const paths = (await server.rawChanges(server.tokens.configB)).entries.map((e) => e.path);
	assert.ok(paths.includes(`${PLUGIN}/data.json`), "the plugin's settings sync");
	for (const p of paths) {
		assert.ok(!/index(\.prev)?\.json$|sync-log\.txt$|config-index|config-backups|workspace\.json|\.git\//.test(p), p);
	}
});

test("the notes token in the config field is refused", async (t) => {
	const { server, b, cleanup } = await setup();
	t.after(cleanup);
	const wrong = configFor(server, b, server.tokens.b);
	await wrong.load();
	await assert.rejects(wrong.preview(), /notes vault/);
});

test("a preview that no longer matches the folder enables nothing", async (t) => {
	const { b, cb, cleanup } = await setup();
	t.after(cleanup);
	await b.vault.write(`${CONFIG}/app.json`, "{}");
	const preview = await cb.preview();
	await b.vault.write(`${CONFIG}/new.json`, "{}");
	await assert.rejects(turnOn(cb, preview, "server"), /review it again/);
	assert.equal(cb.index.size, 0);
});

test("a deleted config file comes back from the config trash", async (t) => {
	const { a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	await bFirst(cb, b);
	await turnOn(ca, await ca.preview(), "server");

	await a.vault.remove(`${CONFIG}/hotkeys.json`);
	await ca.run();
	ca.approveDeletions(a.configDeletions);
	await ca.run();
	await cb.run();
	assert.equal(await b.vault.exists(`${CONFIG}/hotkeys.json`), false);

	const gone = (await cb.engine.deletedFiles()).find((f) => f.path === `${CONFIG}/hotkeys.json`);
	assert.ok(gone, "listed in the config trash");
	await cb.engine.restore(gone.path, gone.rev, gone.content_rev);
	await ca.run();
	assert.equal(await a.vault.read(`${CONFIG}/hotkeys.json`), "{}");
});

test("an encrypted config vault: the first preview sets up the key, and the other device reads it", async (t) => {
	const { server, a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	a.settings.passphrase = "correct horse battery staple";
	b.settings.passphrase = "correct horse battery staple";
	await b.vault.write(`${CONFIG}/app.json`, '{"from":"iphone"}');

	const preview = await cb.preview();
	const keyAfterPreview = await fetch(`${server.url}/v1/vaultkey`, {
		headers: { Authorization: `Bearer ${server.tokens.configB}` },
	});
	assert.equal(keyAfterPreview.status, 200, "the key record is on the server");
	assert.equal((await server.rawChanges(server.tokens.configB)).entries.length, 0, "and no files yet");

	await turnOn(cb, preview, "server");
	const raw = (await server.rawChanges(server.tokens.configB)).entries.map((e) => e.path);
	assert.ok(raw.length > 0 && !raw.some((p) => p.includes("app.json")), "names are sealed on the server");

	await a.vault.write(`${CONFIG}/app.json`, '{"from":"iphone"}');
	const fromA = await ca.preview();
	assert.deepEqual(fromA.items.map((i) => `${i.action} ${i.path}`), [`same ${CONFIG}/app.json`]);
	await turnOn(ca, fromA, "server");
	await b.vault.write(`${CONFIG}/app.json`, '{"from":"iphone, later on"}');
	await cb.run();
	await ca.run();
	assert.equal(await a.vault.read(`${CONFIG}/app.json`), '{"from":"iphone, later on"}');
});

test("a file over the cap blocks turning on until it is excluded", async (t) => {
	const { a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	await bFirst(cb, b);
	await writeBig(a.vault);

	const preview = await ca.preview();
	assert.ok(preview.items.some((i) => i.action === "too-large" && i.path === BIG));
	await assert.rejects(turnOn(ca, preview, "server"), ConfigBlocked);
	assert.equal(a.isConfigEnabled(), false);
	assert.equal(await a.vault.exists(`${CONFIG}/hotkeys.json`), false, "nothing was written");

	a.settings.excludes.push(`${CONFIG}/plugins/big/`);
	const fixed = await ca.preview();
	assert.ok(!fixed.items.some((i) => i.action === "too-large"));
	await turnOn(ca, fixed, "server");
	assert.equal(await a.vault.read(`${CONFIG}/hotkeys.json`), "{}");
});

test("a file growing over the cap stops every run until it is excluded", async (t) => {
	const { a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	await bFirst(cb, b);
	await turnOn(ca, await ca.preview(), "server");

	await writeBig(a.vault);
	await a.vault.write(`${CONFIG}/app.json`, '{"from":"the mac, later"}');
	await assert.rejects(ca.run(), (e) => e instanceof ConfigBlocked && e.kind === "too-large" && e.paths[0] === BIG);
	await cb.run();
	assert.equal(await b.vault.read(`${CONFIG}/app.json`), '{"from":"iphone"}', "nothing else went up either");

	a.settings.excludes.push(BIG);
	await ca.run();
	await cb.run();
	assert.equal(await b.vault.read(`${CONFIG}/app.json`), '{"from":"the mac, later"}');
});

test("a lost config index turns sync off instead of running blind", async (t) => {
	const { server, b, cb, cleanup } = await setup();
	t.after(cleanup);
	await bFirst(cb, b);

	// The plugin reinstalled: its folder is gone, the on flag in local storage is not.
	await b.vault.rmdir(`${PLUGIN}/config-index`, true);
	const reinstalled = configFor(server, b, server.tokens.configB, true);
	await reinstalled.load();
	await b.vault.write(`${CONFIG}/app.json`, '{"from":"iphone, reset"}');

	await assert.rejects(reinstalled.run(), (e) => e instanceof ConfigBlocked && e.kind === "lost");
	assert.equal(b.isConfigEnabled(), false, "opted out, so the next step is a preview");
	const raw = (await server.rawChanges(server.tokens.configB)).entries;
	assert.ok(!raw.some((e) => e.path.includes("conflict")), "no conflict copies");
	assert.ok(raw.every((e) => e.rev === 1), "nothing new went up");
});

test("overlapping runs: the second does nothing while the first is going", async (t) => {
	const { b, cb, cleanup } = await setup();
	t.after(cleanup);
	await bFirst(cb, b);
	await b.vault.write(`${CONFIG}/app.json`, '{"from":"iphone, again"}');
	const [first, second] = await Promise.all([cb.run(), cb.run()]);
	assert.ok(first, "the first ran");
	assert.equal(second, null, "the second stood aside");
});

test("the folder is only made when the device opts in", async (t) => {
	const { b, cb, cleanup } = await setup();
	t.after(cleanup);
	assert.equal(await b.vault.exists(`${PLUGIN}/config-index`), false);
	await bFirst(cb, b);
	assert.equal(await b.vault.exists(`${PLUGIN}/config-index`), true);
});

test("two devices previewing an empty encrypted config vault at once end up with one key", async (t) => {
	const { a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	a.settings.passphrase = "correct horse battery staple";
	b.settings.passphrase = "correct horse battery staple";
	await a.vault.write(`${CONFIG}/app.json`, '{"from":"the mac"}');
	await b.vault.write(`${CONFIG}/hotkeys.json`, "{}");

	const [pa, pb] = await Promise.all([ca.preview(), cb.preview()]);
	await turnOn(cb, pb, "server");
	// A's preview is now out of date (B uploaded), so A looks again, as the modal does.
	await assert.rejects(turnOn(ca, pa, "server"), /review it again/);
	await turnOn(ca, await ca.preview(), "server");
	await cb.run();
	assert.equal(await b.vault.read(`${CONFIG}/app.json`), '{"from":"the mac"}');
	assert.equal(await a.vault.read(`${CONFIG}/hotkeys.json`), "{}");
});

test("a config file edited on both devices is never merged: both kept, and the choice is asked for", async (t) => {
	const { a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	const base = '{\n  "one": 1,\n  "two": 2,\n  "three": 3\n}';
	await b.vault.write(`${CONFIG}/app.json`, base);
	await turnOn(cb, await cb.preview(), "server");
	await turnOn(ca, await ca.preview(), "server");

	// Edits to different lines: a line-by-line merge would apply cleanly.
	await a.vault.write(`${CONFIG}/app.json`, base.replace('"one": 1', '"one": 10'));
	await b.vault.write(`${CONFIG}/app.json`, base.replace('"three": 3', '"three": 30 '));
	await ca.run();
	await cb.run();

	assert.equal(await b.vault.read(`${CONFIG}/app.json`), base.replace('"one": 1', '"one": 10'), "the server's version, unmerged");
	assert.deepEqual(b.configConflicts, [`${CONFIG}/app.json`], "the person is asked");
	const pending = cb.index.conflicts[0];
	assert.equal(pending.mergeable, false, "no merge offered");
	assert.equal(await b.vault.read(pending.copy), base.replace('"three": 3', '"three": 30 '), "this device's version kept beside it");

	await cb.engine.resolveConflict(pending.path, "mine");
	await ca.run();
	assert.equal(await a.vault.read(`${CONFIG}/app.json`), base.replace('"three": 3', '"three": 30 '));
});

test("an encrypted config vault: using this device's versions sends them up, with no conflict", async (t) => {
	const { a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	a.settings.passphrase = "correct horse battery staple";
	b.settings.passphrase = "correct horse battery staple";
	await bFirst(cb, b);
	await a.vault.write(`${CONFIG}/app.json`, '{"from":"the mac"}');

	await turnOn(ca, await ca.preview(), "local");
	assert.deepEqual(a.configConflicts ?? [], [], "no conflict on the first run");
	await cb.run();
	assert.equal(await b.vault.read(`${CONFIG}/app.json`), '{"from":"the mac"}');
	assert.deepEqual(b.configConflicts ?? [], []);
});

test("the same change made on both devices is not a conflict", async (t) => {
	const { a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	await b.vault.write(`${CONFIG}/plugins/x/main.js`, "v1");
	await turnOn(cb, await cb.preview(), "server");
	await turnOn(ca, await ca.preview(), "server");

	// Both devices update the plugin to the same version before either syncs.
	await a.vault.write(`${CONFIG}/plugins/x/main.js`, "version 2");
	await b.vault.write(`${CONFIG}/plugins/x/main.js`, "version 2");
	await ca.run();
	await cb.run();

	assert.deepEqual(b.configConflicts ?? [], [], "no question to answer");
	assert.equal(cb.index.conflicts.length, 0);
	const files = await configFiles(b.vault);
	assert.ok(!Object.keys(files).some((p) => p.includes("conflict")), Object.keys(files).join(", "));
});

test("a server that cannot be reached is a temporary failure; a refusal is not", async (t) => {
	const { server, b, cb, cleanup } = await setup();
	t.after(cleanup);
	await bFirst(cb, b);
	await server.stop();
	await assert.rejects(cb.run(), (e) => e instanceof ConfigUnreachable && isTemporaryFailure(e));

	assert.equal(isTemporaryFailure(".obsidian/app.json: 503 unavailable: try later"), true);
	assert.equal(isTemporaryFailure(".obsidian/app.json: 401 unauthorized: bad token"), false);
	assert.equal(isTemporaryFailure("the passphrase does not open the config vault"), false);
	assert.equal(isTemporaryFailure(new ConfigBlocked("too-large", ["x"])), false);
});

test("a file gone from this device is held back until the deletion is approved", async (t) => {
	const { server, a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	await bFirst(cb, b);
	await turnOn(ca, await ca.preview(), "server");

	const before = await server.rawChanges(server.tokens.configA);
	await a.vault.remove(`${CONFIG}/hotkeys.json`);
	await ca.run();
	assert.deepEqual(a.configDeletions, [`${CONFIG}/hotkeys.json`], "the person is asked");
	assert.deepEqual(await server.rawChanges(server.tokens.configA), before, "nothing reached the server");
	await cb.run();
	assert.equal(await b.vault.read(`${CONFIG}/hotkeys.json`), "{}", "the other device keeps it");

	// Still missing, still asked, at every run.
	a.configDeletions = null;
	await ca.run();
	assert.deepEqual(a.configDeletions, [`${CONFIG}/hotkeys.json`]);

	ca.approveDeletions(a.configDeletions);
	await ca.run();
	await cb.run();
	assert.equal(await b.vault.exists(`${CONFIG}/hotkeys.json`), false, "approved, deleted everywhere");
});

test("a held deletion can be undone: the file comes back from the server", async (t) => {
	const { server, a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	await bFirst(cb, b);
	await turnOn(ca, await ca.preview(), "server");

	await a.vault.remove(`${CONFIG}/hotkeys.json`);
	await ca.run();
	const before = await server.rawChanges(server.tokens.configA);
	await ca.restoreDeletions(a.configDeletions);
	assert.equal(await a.vault.read(`${CONFIG}/hotkeys.json`), "{}");
	assert.deepEqual(ca.pendingDeletions, []);

	a.configDeletions = null;
	await ca.run();
	assert.equal(a.configDeletions, null, "nothing left to ask about");
	assert.deepEqual(await server.rawChanges(server.tokens.configA), before, "the server never changed");
});

test("an edit elsewhere beats a held deletion: the file comes back", async (t) => {
	const { a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	await bFirst(cb, b);
	await turnOn(ca, await ca.preview(), "server");

	await a.vault.remove(`${CONFIG}/hotkeys.json`);
	await ca.run();
	await b.vault.write(`${CONFIG}/hotkeys.json`, '{"edited":"on the iphone"}');
	await cb.run();
	await ca.run();
	assert.equal(await a.vault.read(`${CONFIG}/hotkeys.json`), '{"edited":"on the iphone"}');
	a.configDeletions = null;
	await ca.run();
	assert.equal(a.configDeletions, null, "no longer missing, no longer asked about");
});

test("a whole folder vanishing deletes nothing anywhere on its own", async (t) => {
	const { a, b, ca, cb, cleanup } = await setup();
	t.after(cleanup);
	await b.vault.write(`${CONFIG}/app.json`, "{}");
	for (let i = 0; i < 20; i++) await b.vault.write(`${CONFIG}/snippets/s${i}.css`, `v${i}`);
	await turnOn(cb, await cb.preview(), "server");
	await turnOn(ca, await ca.preview(), "server");

	await a.vault.rmdir(`${CONFIG}/snippets`, true);
	await ca.run();
	await ca.run();
	await cb.run();
	assert.equal(a.configDeletions.length, 20);
	for (let i = 0; i < 20; i++) assert.equal(await b.vault.read(`${CONFIG}/snippets/s${i}.css`), `v${i}`);
});
