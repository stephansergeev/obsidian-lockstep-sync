// SPDX-License-Identifier: MIT

import type { App } from "obsidian";

/**
 * Where this device's name is kept: Obsidian's local storage for the vault, which
 * stays on the device. The settings file can travel between machines, and a name
 * that travels with it is no longer the name of a device.
 */
export const DEVICE_NAME_KEY = "lockstep-sync-device-name";

/** Only the two calls the plugin makes, so a test can hand in a plain object. */
export type LocalStore = Pick<App, "loadLocalStorage" | "saveLocalStorage">;

/**
 * This device's name, moving one an older version left in the settings file into
 * local storage. `changed` says the settings file needs saving without it.
 *
 * Adopting the old name rather than starting fresh keeps the name this device's
 * conflict copies and server history already carry. On a settings file shared
 * between machines that means each adopts the one shared name and has to be renamed
 * once by hand; picking a new default instead would rename every ordinary user's
 * device on upgrade, which is the worse trade.
 */
export function loadDeviceName(
	saved: Record<string, unknown>,
	store: LocalStore,
	fallback: () => string,
): { name: string; changed: boolean } {
	const changed = "deviceName" in saved;
	const old = typeof saved["deviceName"] === "string" ? saved["deviceName"].trim() : "";
	delete saved["deviceName"];

	const local: unknown = store.loadLocalStorage(DEVICE_NAME_KEY);
	if (typeof local === "string" && local.trim()) return { name: local.trim(), changed };

	// An empty name means "the default" here just as it always did in the file.
	const name = old || fallback();
	store.saveLocalStorage(DEVICE_NAME_KEY, name);
	return { name, changed };
}

/**
 * Whether this device syncs the configuration folder. On the device, not in
 * data.json: that file itself syncs once this is on, and each device opts in
 * after reviewing its own preview.
 */
export const CONFIG_SYNC_KEY = "lockstep-sync-config-enabled";

export function loadConfigSyncEnabled(store: LocalStore): boolean {
	return store.loadLocalStorage(CONFIG_SYNC_KEY) === true;
}

export function saveConfigSyncEnabled(store: LocalStore, on: boolean): void {
	store.saveLocalStorage(CONFIG_SYNC_KEY, on ? true : null);
}
