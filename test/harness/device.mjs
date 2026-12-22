// SPDX-License-Identifier: MIT

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SyncEngine } from "../_sync-engine.mjs";
import { LocalIndex } from "../_index-store.mjs";
import { SyncClient } from "../_sync-engine.mjs";
import { FakeVault } from "./fake-vault.mjs";
import net from "node:net";

const BINARY = path.resolve("bin/sync-server");

/** A running server with its own data directory, thrown away afterwards. */
/** An OS-assigned free TCP port on loopback. */
async function freePort() {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.on("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const { port } = srv.address();
			srv.close(() => resolve(port));
		});
	});
}

export async function startServer() {
	const data = await fs.mkdtemp(path.join(os.tmpdir(), "lockstep-server-"));
	// A real free port from the OS, not a pseudo-random one. The old scheme picked
	// 9000 + hrtime % 900, and with dozens of servers starting close together two
	// would land on the same port: waitFor then succeeded against the WRONG server,
	// tests cross-talked, and the suite hung. Binding :0, reading the assigned port
	// and handing it on leaves only a negligible TOCTOU window.
	const port = await freePort();

	const token = async (name, vault = "test") => {
		const out = await run(BINARY, ["token", "add", "--data", data, "--vault", vault, "--name", name]);
		const m = out.match(/(obs_[A-Za-z0-9_-]+)/);
		if (!m) throw new Error(`no token in output: ${out}`);
		return m[1];
	};

	const tokens = {
		a: await token("device-a"),
		b: await token("device-b"),
		// The separate vault the configuration folder syncs to.
		configA: await token("device-a", "test-config"),
		configB: await token("device-b", "test-config"),
	};

	const proc = spawn(BINARY, ["serve", "--data", data, "--addr", `127.0.0.1:${port}`], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	const url = `http://127.0.0.1:${port}`;
	await waitFor(url);

	return {
		url,
		tokens,
		data,
		async stop() {
			proc.kill();
			await fs.rm(data, { recursive: true, force: true });
		},
		/** The change log exactly as the server stores it, names and all. */
		async rawChanges(token) {
			const resp = await fetch(`${url}/v1/changes?since=0&limit=500`, {
				headers: { Authorization: `Bearer ${token}` },
			});
			return resp.json();
		},
		/** What the server actually holds, to prove encryption is real. */
		async rawBytes(token, filePath) {
			const resp = await fetch(`${url}/v1/file?path=${encodeURIComponent(filePath)}`, {
				headers: { Authorization: `Bearer ${token}` },
			});
			return Buffer.from(await resp.arrayBuffer());
		},
	};
}

async function run(cmd, args) {
	return new Promise((resolve, reject) => {
		const p = spawn(cmd, args);
		let out = "";
		p.stdout.on("data", (d) => (out += d));
		p.stderr.on("data", (d) => (out += d));
		p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(out))));
	});
}

async function waitFor(url) {
	for (let i = 0; i < 100; i++) {
		try {
			const r = await fetch(`${url}/v1/health`);
			if (r.ok) return;
		} catch {
			/* not up yet */
		}
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error("server never came up");
}

/**
 * One device: its own vault on disk, its own index, its own engine.
 *
 * This is the real engine, not a reimplementation of it. Only Obsidian is stubbed.
 */
export async function makeDevice(server, name, token, options = {}) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), `lockstep-${name}-`));
	const vault = new FakeVault(root);
	await vault.mkdir(".index");
	const index = new LocalIndex(vault.adapter, ".index");
	await index.load();

	const settings = {
		serverUrl: server.url,
		deviceName: name,
		excludes: [".index/"],
		autoSync: true,
		intervalSeconds: 60,
		encryption: false,
		passphrase: "",
	};

	const conflicts = [];
	const logs = [];
	const stopFlag = { value: false };
	let cipher = options.cipher ?? { enabled: false, encrypt: async (d) => d, decrypt: async (d) => d };
	let pathCipher = options.pathCipher ?? null;

	const engine = new SyncEngine({
		app: { vault },
		index,
		settings,
		client: () => {
			const c = new SyncClient(server.url, token, settings.deviceName, pathCipher);
			return options.wrapClient ? options.wrapClient(c) : c;
		},
		scratchDir: ".index",
		chunkBytes: options.chunkBytes,
		// Tests retry at once unless they say otherwise; the plugin waits a minute.
		deferBaseMs: options.deferBaseMs ?? 0,
		cipher: () => cipher,
		guard: async () => options.guard ? options.guard() : "",
		listLocalFiles: () => Object.keys(vault.snapshotSync()),
		stopped: () => stopFlag.value,
		onConflict: (path, copy) => conflicts.push({ path, copy }),
		log: (message, error) => logs.push(`${message}: ${error ?? ""}`),
		trace: (line) => logs.push(`[${name}] ${line}`),
	});

	return {
		name,
		vault,
		index,
		engine,
		settings,
		conflicts,
		logs,
		setCipher(c) {
			cipher = c;
		},
		setPathCipher(pc) {
			pathCipher = pc;
		},
		/** Clients the way the plugin builds them for encryptInPlace. */
		clients(pc) {
			return {
				plain: new SyncClient(server.url, token, settings.deviceName, null),
				sealed: new SyncClient(server.url, token, settings.deviceName, pc),
			};
		},
		/** Pretend the plugin was unloaded mid-pass. */
		stop() {
			stopFlag.value = true;
		},
		resume() {
			stopFlag.value = false;
		},
		/** Write a file and tell the index about it, the way the watcher would. */
		async edit(filePath, text) {
			await vault.write(filePath, text);
			const known = index.get(filePath);
			index.set(filePath, {
				base_rev: known?.base_rev ?? 0,
				base_hash: known?.base_hash ?? "",
				plain_hash: known?.plain_hash,
				local_hash: known?.local_hash ?? "",
				mtime: Date.now(),
				dirty: true,
			});
		},
		async delete(filePath) {
			await vault.remove(filePath);
			const known = index.get(filePath);
			if (known) index.set(filePath, { ...known, dirty: true });
		},
		async rename(from, to) {
			await vault.rename(from, to);
			const known = index.get(from);
			if (known && known.base_rev > 0) {
				index.queueRename({ from, to, base_rev: known.base_rev });
				index.set(to, { ...known, dirty: known.dirty ?? false });
				index.remove(from);
			}
		},
		async sync() {
			return engine.sync();
		},
		async cleanup() {
			await fs.rm(root, { recursive: true, force: true });
		},
	};
}
