// SPDX-License-Identifier: MIT

import type { App, DataAdapter } from "obsidian";
import { ApiError, SyncClient, type ChangeEntry } from "./api";
import { VaultCipher, WrongPassphrase, plaintext, type Cipher, type PathCipher, type VaultKeyRecord } from "./crypto";
import { LocalIndex } from "./index-store";
import { sha256, toNFC } from "./paths";
import { SyncEngine, type SyncReport } from "./sync-engine";
import type { SyncSettings } from "./settings";

/**
 * Files in the configuration folder larger than this never sync.
 *
 * Hard-coded for now (see spec/config-sync.md). The folder holds plugin caches and
 * indexes of tens or hundreds of megabytes that are rewritten constantly, and an
 * upload reads a whole file into memory, which a phone may not survive.
 */
export const CONFIG_MAX_FILE_BYTES = 10 * 1024 * 1024;

/** What the first run will do with one path, as the preview shows it. */
export type PreviewAction = "download" | "upload" | "same" | "different" | "too-large";

export interface PreviewItem {
	path: string;
	action: PreviewAction;
	/** Bytes on this device, or on the server for a download. */
	size: number;
}

export interface ConfigPreview {
	items: PreviewItem[];
	/** The server's change log up to here is settled by the first run. */
	headSeq: number;
	/** The live server entry for each path, read once by the preview. */
	remote: Map<string, ChangeEntry>;
}

/**
 * Config sync cannot go on safely and someone has to step in. Nothing was synced.
 *
 * "too-large": files over the cap that are not excluded; until each is excluded,
 * one of them would silently be out of step. "lost": this device was opted in but
 * its config index is gone, so a run would start blind; it has been opted out and
 * needs a new preview.
 */
export class ConfigBlocked extends Error {
	constructor(
		readonly kind: "too-large" | "lost",
		readonly paths: string[] = [],
	) {
		super(kind === "too-large" ? `files over the size cap: ${paths.join(", ")}` : "config index lost");
	}
}

/** The server could not be reached; nothing was synced. Expected to pass on its own. */
export class ConfigUnreachable extends Error {}

/** Statuses that say "try again later" rather than "something is wrong". */
const TEMPORARY_STATUS = /\b(408|425|429|500|502|503|504)\b/;

/**
 * Whether a failure looks like it will pass on its own: no network, the server
 * down or busy. Those are not worth interrupting anybody for; anything else is.
 * Takes a thrown error, or one of the engine's report lines ("path: 503 kind: ...").
 */
export function isTemporaryFailure(error: unknown): boolean {
	if (error instanceof ConfigUnreachable) return true;
	if (error instanceof ApiError) return TEMPORARY_STATUS.test(String(error.status));
	if (typeof error === "string") return TEMPORARY_STATUS.test(error.split(": ").slice(1, 2).join(""));
	return false;
}

/** Who wins for files that differ, on the first run only. */
export type FirstRunChoice = "server" | "local";

export interface ConfigSyncHost {
	app: App;
	configDir: string;
	/** This plugin's own folder: configDir/plugins/<id>. */
	pluginDir: string;
	/** The notes settings: server URL, passphrase, excludes and device name are shared. */
	settings: () => SyncSettings;
	/** The config vault's token, or empty. */
	token: () => string;
	/** The server's name for the notes vault, or empty if unknown. */
	notesVault: () => Promise<string>;
	/** Whether this device has opted in. Kept on the device, never in data.json. */
	isEnabled: () => boolean;
	setEnabled: (on: boolean) => void;
	/** Both versions of a file were kept; ask the person which one stays. */
	onConflict: (path: string) => void;
	/**
	 * Files gone from this device that are held back from the server until the
	 * person says to delete them everywhere (approveDeletions) or to bring them
	 * back (restoreDeletions). Called after every scan that finds any.
	 */
	onDeletionsPending: (paths: string[]) => void;
	stopped: () => boolean;
	trace: (line: string) => void;
	log: (message: string, error?: unknown) => void;
}

/**
 * Sync of the configuration folder (.obsidian) into a separate server vault.
 *
 * A second instance of the ordinary engine with its own token, index and
 * encryption key. Obsidian raises no events for this folder, so changes are found
 * by comparing each file's size and modification time with the last run, just
 * before each run.
 */
export class ConfigSync {
	readonly index: LocalIndex;
	readonly engine: SyncEngine;
	private cipher: Cipher = plaintext;
	private pathCipher: PathCipher | null = null;
	/** Files found by the last scan, handed to the engine as the local listing. */
	private files: string[] = [];
	/** "mtime:size" per path at the last scan. */
	private stats: Record<string, string> = {};
	/** Token and passphrase the current cipher was unlocked for; runs reuse it. */
	private unlockedFor: string | null = null;
	private running = false;
	/** Files gone from this device and not yet approved for deletion everywhere. */
	pendingDeletions: string[] = [];
	/** Approved by the person; sent as deletions by the next scan. */
	private approvedDeletions = new Set<string>();

	constructor(private host: ConfigSyncHost) {
		const dir = `${host.pluginDir}/config-index`;
		this.index = new LocalIndex(this.adapter, dir);
		this.engine = new SyncEngine({
			app: host.app,
			index: this.index,
			settings: this.engineSettings(),
			client: () => this.client(),
			cipher: () => this.cipher,
			guard: () => this.unlock("run"),
			onConflict: (path, copy) => {
				host.log(`config conflict on ${path}, this device's version kept as ${copy}`);
				host.onConflict(path);
			},
			// Settings and plugin code are never merged; both versions are kept.
			mergeText: false,
			listLocalFiles: () => this.files,
			scratchDir: dir,
			stopped: host.stopped,
			trace: (line) => host.trace(`[config] ${line}`),
			log: host.log,
		});
	}

	private get adapter(): DataAdapter {
		return this.host.app.vault.adapter;
	}

	private get statsFile(): string {
		return `${this.host.pluginDir}/config-index/stats.json`;
	}

	/** Where versions replaced by the first run are kept, on this device only. */
	get backupDir(): string {
		return `${this.host.pluginDir}/config-backups`;
	}

	/** Reads state only; the folder is made when this device first opts in. */
	async load(): Promise<void> {
		await this.index.load();
		try {
			this.stats = JSON.parse(await this.adapter.read(this.statsFile)) as Record<string, string>;
		} catch {
			this.stats = {};
		}
	}

	/** Paths that never sync: this device's own sync state, window layout, repositories. */
	fixedExcludes(): string[] {
		const c = this.host.configDir;
		const p = this.host.pluginDir;
		return [
			`${c}/workspace.json`,
			`${c}/workspace-mobile.json`,
			`${p}/index.json`,
			`${p}/index.prev.json`,
			`${p}/sync-log.txt`,
			`${p}/config-index/`,
			`${p}/config-backups/`,
		];
	}

	private engineSettings(): SyncSettings {
		const shared = this.host.settings();
		return { ...shared, excludes: [...shared.excludes, ...this.fixedExcludes()] };
	}

	isExcluded(path: string): boolean {
		if (path.split("/").some((part) => part === ".git" || part === "node_modules" || part === ".DS_Store")) {
			return true;
		}
		return this.engineSettings().excludes.some((p) => path === p || path.startsWith(p));
	}

	client(): SyncClient | null {
		const s = this.host.settings();
		const token = this.host.token();
		if (!s.serverUrl || !token) return null;
		return new SyncClient(s.serverUrl, token, s.deviceName, this.pathCipher);
	}

	/**
	 * Set up encryption for the config vault, or say why not to sync.
	 *
	 * The same passphrase as the notes, under the config vault's own key record.
	 * For a new, empty config vault the preview makes that record and sends it to
	 * the server, before anything is synced; devices previewing later read it.
	 * Any other mismatch stops the run rather than write plaintext into a vault
	 * meant to be encrypted, or the reverse.
	 */
	async unlock(mode: "run" | "preview"): Promise<string> {
		const s = this.host.settings();
		// Unlocking runs the key derivation, deliberately slow and memory-hungry, so
		// the cipher is reused until the token or the passphrase changes, as the notes
		// side does. That holds for the preview too: turning on takes the preview
		// again, and the server never replaces a key record once it has one.
		const unlockKey = `${this.host.token()}\n${s.passphrase}`;
		if (this.unlockedFor === unlockKey) return "";
		this.unlockedFor = null;
		const plainClient = s.serverUrl && this.host.token()
			? new SyncClient(s.serverUrl, this.host.token(), s.deviceName, null)
			: null;
		if (!plainClient) return "config sync has no token";
		const stored = (await plainClient.getVaultKey()) as VaultKeyRecord | null;
		if (!s.passphrase) {
			if (stored) return "the config vault is encrypted and this device has no passphrase";
			this.cipher = plaintext;
			this.pathCipher = null;
			this.unlockedFor = unlockKey;
			return "";
		}
		try {
			let record = stored;
			if (!record) {
				if (mode === "run") return "the config vault has no encryption key yet; turn config sync off and on again";
				const stats = await plainClient.stats();
				if (Number(stats["files"] ?? 0) > 0) {
					return "the config vault holds unencrypted files and this device has a passphrase; the vaults have to match";
				}
				const { params } = await VaultCipher.create(s.passphrase);
				try {
					await plainClient.putVaultKey(params);
				} catch (e) {
					// Another device got there first; the server keeps the first record.
					if (!(await plainClient.getVaultKey())) throw e;
				}
				record = (await plainClient.getVaultKey()) as VaultKeyRecord | null;
				if (!record) throw new Error("the config vault's encryption key did not reach the server");
			}
			const cipher = await VaultCipher.unlock(s.passphrase, record);
			this.cipher = cipher;
			this.pathCipher = record.paths === "encrypted" ? await cipher.pathCipher() : null;
			this.unlockedFor = unlockKey;
			return "";
		} catch (e) {
			this.cipher = plaintext;
			this.pathCipher = null;
			if (e instanceof WrongPassphrase) return "the passphrase does not open the config vault";
			throw e;
		}
	}

	/** Every file under the configuration folder, with its size and mtime. */
	private async walk(): Promise<{ path: string; size: number; mtime: number }[]> {
		const out: { path: string; size: number; mtime: number }[] = [];
		const visit = async (dir: string): Promise<void> => {
			const listing = await this.adapter.list(dir);
			for (const file of listing.files) {
				const path = toNFC(file);
				if (this.isExcluded(path)) continue;
				const stat = await this.adapter.stat(file);
				if (stat?.type === "file") out.push({ path, size: stat.size, mtime: stat.mtime });
			}
			for (const folder of listing.folders) {
				if (this.isExcluded(toNFC(folder)) || this.isExcluded(`${toNFC(folder)}/`)) continue;
				await visit(folder);
			}
		};
		if (await this.adapter.exists(this.host.configDir)) await visit(this.host.configDir);
		return out;
	}

	/**
	 * Find what changed since the last scan and mark it for the engine.
	 *
	 * New files need nothing: the engine adopts every listed file its index has
	 * never seen. Changed files are marked dirty, as the vault watcher does for
	 * notes. A file the engine itself just wrote is marked too, and the engine skips
	 * it after finding its hash unchanged.
	 *
	 * Files that are gone are not deleted on the server until the person approves.
	 * Nothing here reports a deletion, as Obsidian does for notes: a file missing at
	 * scan time is only inferred to be deleted, and an iCloud eviction, another sync
	 * tool or a folder moved aside would otherwise delete it on every device.
	 */
	async scan(): Promise<void> {
		const found = await this.walk();
		// A file over the cap that is not excluded would be out of step without
		// anybody knowing. Nothing syncs until each one is excluded.
		const tooLarge = found.filter((f) => f.size > CONFIG_MAX_FILE_BYTES).map((f) => f.path);
		if (tooLarge.length > 0) throw new ConfigBlocked("too-large", tooLarge);
		const next: Record<string, string> = {};
		const listed: string[] = [];
		for (const f of found) {
			listed.push(f.path);
			const key = `${f.mtime}:${f.size}`;
			next[f.path] = key;
			const known = this.index.get(f.path);
			if (known && this.stats[f.path] !== key) this.markDirty(f.path);
		}
		const present = new Set(listed);
		const missing: string[] = [];
		for (const path of this.index.paths()) {
			const entry = this.index.get(path);
			if (!entry || entry.folder || present.has(path) || this.isExcluded(path)) continue;
			if (await this.adapter.exists(path)) continue;
			if (this.approvedDeletions.has(path)) {
				this.markDirty(path);
			} else {
				// Held: a dirty entry for a missing file is a deletion to the engine.
				if (entry.dirty) this.index.set(path, { ...entry, dirty: false });
				missing.push(path);
			}
		}
		this.approvedDeletions.clear();
		this.pendingDeletions = missing;
		this.files = listed;
		const changed = JSON.stringify(next) !== JSON.stringify(this.stats);
		this.stats = next;
		if (changed) {
			await this.ensureDir();
			await this.adapter.write(this.statsFile, JSON.stringify(this.stats));
		}
	}

	private markDirty(path: string): void {
		const known = this.index.get(path);
		if (!known) return;
		this.index.set(path, { ...known, mtime: Date.now(), dirty: true });
	}

	/**
	 * One run, if this device has opted in. Throws ConfigBlocked when it is not
	 * safe to go on; then nothing was synced.
	 */
	async run(manual = false): Promise<SyncReport | null> {
		if (!this.host.isEnabled() || !this.host.token() || this.running) return null;
		// Taken before anything is awaited, so a second caller always sees it.
		this.running = true;
		try {
			// Opted in, yet the config index folder, made on opting in, is gone with
			// the plugin's folder (a reinstall, a reset). A run now would fetch
			// everything and make a conflict copy of every file that differs, with no
			// preview and no backups.
			if (!(await this.adapter.exists(`${this.host.pluginDir}/config-index`))) {
				this.host.setEnabled(false);
				throw new ConfigBlocked("lost");
			}
			// Offline, or the server down: one cheap request says so before anything
			// else, so that failure can be told apart from the ones that need a person.
			try {
				await this.client()?.health();
			} catch (e) {
				throw new ConfigUnreachable(e instanceof Error ? e.message : String(e));
			}
			this.engine.updateSettings(this.engineSettings());
			await this.scan();
			if (this.pendingDeletions.length > 0) this.host.onDeletionsPending([...this.pendingDeletions]);
			return await this.engine.sync(manual);
		} finally {
			this.running = false;
		}
	}

	/**
	 * What the first run would do, read-only.
	 *
	 * Only meaningful before this device's first run, with an empty config index:
	 * then nothing has a base revision, and each path is decided by whether it is
	 * here, whether it is on the server, and whether the two are the same. Same
	 * means the same ciphertext hash: encryption is deterministic, so sealing the
	 * local bytes gives exactly the hash the server holds, with nothing downloaded.
	 */
	async preview(): Promise<ConfigPreview> {
		const plainClient = this.client();
		if (!plainClient) throw new Error("config sync has no token");
		// The notes token pasted into this field would send the configuration folder
		// into the notes vault, where every device would download it. Checked first:
		// unlocking may write a key record to the vault.
		const vault = String((await plainClient.stats())["vault"] ?? "");
		const notes = await this.host.notesVault();
		if (!vault || !notes || vault === notes) {
			throw new Error(
				vault && vault === notes
					? `this token opens the notes vault (${vault}); the config vault has to be a separate one`
					: "could not confirm that this token opens a separate vault from the notes; check that both tokens work",
			);
		}
		const reason = await this.unlock("preview");
		if (reason) throw new Error(reason);
		const client = this.client();
		if (!client) throw new Error("config sync has no token");

		const remote = new Map<string, ChangeEntry>();
		let since = 0;
		for (;;) {
			const page = await client.changes(since, 500);
			for (const entry of page.entries) {
				const path = toNFC(entry.path);
				// A vault holding anything outside the configuration folder is a notes
				// vault, and this token belongs in the other field.
				if (path !== this.host.configDir && !path.startsWith(`${this.host.configDir}/`)) {
					throw new Error(`this token opens a vault with files outside ${this.host.configDir}: it is not a config vault`);
				}
				if (entry.folder) continue;
				if (entry.deleted) remote.delete(path);
				else remote.set(path, entry);
			}
			since = page.next_seq;
			if (!page.has_more) break;
		}

		const items: PreviewItem[] = [];
		const local = new Set<string>();
		for (const f of await this.walk()) {
			local.add(f.path);
			if (f.size > CONFIG_MAX_FILE_BYTES) {
				items.push({ path: f.path, action: "too-large", size: f.size });
				continue;
			}
			const entry = remote.get(f.path);
			if (!entry) {
				items.push({ path: f.path, action: "upload", size: f.size });
				continue;
			}
			const sealed = await this.cipher.encrypt(await this.adapter.readBinary(f.path));
			const same = (await sha256(sealed)) === entry.hash;
			items.push({ path: f.path, action: same ? "same" : "different", size: f.size });
		}
		for (const [path, entry] of remote) {
			if (local.has(path) || this.isExcluded(path)) continue;
			const action = entry.size > CONFIG_MAX_FILE_BYTES ? "too-large" : "download";
			items.push({ path, action, size: entry.size });
		}
		items.sort((a, b) => a.path.localeCompare(b.path));
		return { items, headSeq: since, remote };
	}

	/**
	 * Opt this device in. The first run is left to the caller (run(true)), so the
	 * preview can close while it goes on in the background.
	 *
	 * The preview is taken again and must match the one the person reviewed, or
	 * nothing happens. Then the index is set up so the engine's first run does
	 * exactly what was shown: identical files are recorded as in step, files only
	 * on the server and files the server wins are written here, and files this
	 * device wins are marked to go up over the server's revision. Whichever
	 * version loses is copied to the backup folder first. Nothing is deleted
	 * anywhere.
	 */
	async enable(reviewed: ConfigPreview, choice: FirstRunChoice): Promise<void> {
		const now = await this.preview();
		const shape = (p: ConfigPreview) => p.items.map((i) => `${i.action} ${i.path}`).join("\n");
		if (shape(now) !== shape(reviewed)) {
			throw new Error("the folder or the server changed since the preview; review it again");
		}
		const tooLarge = now.items.filter((i) => i.action === "too-large").map((i) => i.path);
		if (tooLarge.length > 0) throw new ConfigBlocked("too-large", tooLarge);
		const client = this.client();
		if (!client) throw new Error("config sync has no token");
		await this.ensureDir();

		this.index.reset();
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		for (const item of now.items) {
			const entry = now.remote.get(item.path);
			if (!entry) continue;
			if (item.action === "same") {
				const plainHash = await sha256(await this.adapter.readBinary(item.path));
				this.recordInStep(item.path, entry, plainHash);
			} else if (item.action === "download" || (item.action === "different" && choice === "server")) {
				const plain = await this.download(client, entry);
				if (item.action === "different") {
					await this.writeFile(`${this.backupDir}/${stamp}/${item.path}`, await this.adapter.readBinary(item.path));
				}
				await this.writeFile(item.path, plain);
				this.recordInStep(item.path, entry, await sha256(plain));
			} else if (item.action === "different" && choice === "local") {
				await this.writeFile(`${this.backupDir}/${stamp}/${item.path}`, await this.download(client, entry));
				this.index.set(item.path, {
					base_rev: entry.rev,
					base_hash: entry.hash ?? "",
					local_hash: "",
					mtime: Date.now(),
					dirty: true,
				});
			}
		}
		// The change log up to the preview is settled above; anything after it is
		// pulled normally by the run. The index is marked as read with the cipher in
		// force, or the engine takes it for a vault encrypted since, forgets the
		// revisions recorded above and starts over from the beginning.
		this.index.setReadEncrypted(this.cipher.enabled);
		this.index.setLastSeq(now.headSeq);
		await this.index.save();
		this.host.setEnabled(true);
	}

	/** Delete these everywhere, at the next run. */
	approveDeletions(paths: string[]): void {
		for (const p of paths) this.approvedDeletions.add(p);
	}

	/** Bring these back on this device from the server's copy; the server is unchanged. */
	async restoreDeletions(paths: string[]): Promise<void> {
		const reason = await this.unlock("run");
		if (reason) throw new Error(reason);
		const client = this.client();
		if (!client) throw new Error("config sync has no token");
		for (const path of paths) {
			const entry = this.index.get(path);
			if (!entry || (await this.adapter.exists(path))) continue;
			const got = await client.getFile(path, entry.base_rev);
			if (entry.base_hash && (await sha256(got.data)) !== entry.base_hash) {
				throw new Error(`${path} arrived damaged; nothing was changed`);
			}
			await this.writeFile(path, await this.cipher.decrypt(got.data));
		}
		this.pendingDeletions = this.pendingDeletions.filter((p) => !paths.includes(p));
	}

	/** Opt this device out. Nothing is deleted, here or on the server. */
	disable(): void {
		this.host.setEnabled(false);
	}

	private recordInStep(path: string, entry: ChangeEntry, plainHash: string): void {
		this.index.set(path, {
			base_rev: entry.rev,
			base_hash: entry.hash ?? "",
			plain_hash: plainHash,
			local_hash: plainHash,
			mtime: entry.mtime,
		});
	}

	private async download(client: SyncClient, entry: ChangeEntry): Promise<ArrayBuffer> {
		const got = await client.getFile(entry.path, entry.rev);
		if (entry.hash && (await sha256(got.data)) !== entry.hash) {
			throw new Error(`${entry.path} arrived damaged; nothing was changed`);
		}
		return this.cipher.decrypt(got.data);
	}

	private async ensureDir(): Promise<void> {
		const dir = `${this.host.pluginDir}/config-index`;
		if (!(await this.adapter.exists(dir))) await this.adapter.mkdir(dir);
	}

	private async writeFile(path: string, data: ArrayBuffer): Promise<void> {
		const parts = path.split("/");
		for (let i = 1; i < parts.length; i++) {
			const dir = parts.slice(0, i).join("/");
			if (!(await this.adapter.exists(dir))) await this.adapter.mkdir(dir);
		}
		await this.adapter.writeBinary(path, data);
	}
}
