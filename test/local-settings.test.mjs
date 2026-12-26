// A device's name is what the server records as the author of every change, and
// what the engine compares to recognise the echo of its own upload. It has to stay
// with the device: carried in a settings file to another machine, it makes two
// devices one, and each skips the other's edits.
import test from "node:test";
import assert from "node:assert/strict";
import { DEVICE_NAME_KEY, loadDeviceName } from "./_local-settings.mjs";

function memoryStore(initial) {
	const values = new Map(initial === undefined ? [] : [[DEVICE_NAME_KEY, initial]]);
	return {
		values,
		loadLocalStorage: (key) => values.get(key) ?? null,
		saveLocalStorage: (key, data) => void (data === null ? values.delete(key) : values.set(key, data)),
	};
}

const fallback = () => "Default Mac";

test("the name an older version saved moves out of the file", () => {
	const store = memoryStore();
	const saved = { serverUrl: "https://sync.example.com", deviceName: " laptop " };
	assert.deepEqual(loadDeviceName(saved, store, fallback), { name: "laptop", changed: true });
	assert.equal("deviceName" in saved, false);
	assert.equal(store.values.get(DEVICE_NAME_KEY), "laptop");
});

test("the name on this device wins over one carried in the file", () => {
	// A settings file pulled from another machine must not rename this one.
	const store = memoryStore("desktop");
	const saved = { deviceName: "laptop" };
	assert.deepEqual(loadDeviceName(saved, store, fallback), { name: "desktop", changed: true });
	assert.equal("deviceName" in saved, false);
	assert.equal(store.values.get(DEVICE_NAME_KEY), "desktop");
});

test("a fresh install is named for the device and leaves the file alone", () => {
	const store = memoryStore();
	assert.deepEqual(loadDeviceName({}, store, fallback), { name: "Default Mac", changed: false });
	assert.equal(store.values.get(DEVICE_NAME_KEY), "Default Mac");
});

test("a second launch changes nothing", () => {
	const store = memoryStore();
	const saved = { deviceName: "laptop" };
	loadDeviceName(saved, store, fallback);
	assert.deepEqual(loadDeviceName(saved, store, () => "should not be used"), { name: "laptop", changed: false });
	assert.equal(store.values.get(DEVICE_NAME_KEY), "laptop");
});

test("an empty name means the default, wherever it is stored", () => {
	const blankLocal = memoryStore("  ");
	assert.equal(loadDeviceName({ deviceName: "laptop" }, blankLocal, fallback).name, "laptop");
	const blankBoth = memoryStore("");
	assert.equal(loadDeviceName({ deviceName: "" }, blankBoth, fallback).name, "Default Mac");
	assert.equal(blankBoth.values.get(DEVICE_NAME_KEY), "Default Mac");
});

test("something that is not a name is treated as no name", () => {
	const store = memoryStore(42);
	assert.equal(loadDeviceName({ deviceName: { nested: true } }, store, fallback).name, "Default Mac");
});
