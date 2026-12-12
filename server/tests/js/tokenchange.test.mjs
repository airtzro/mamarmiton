import test from "node:test";
import assert from "node:assert/strict";
import { reloadWhenTokenChanges, request } from "../../mamarmiton_server/web/api.js";

function fakeWindow() {
  const listeners = {};
  let reloads = 0;
  return {
    addEventListener: (type, fn) => { listeners[type] = fn; },
    location: { reload: () => { reloads++; } },
    fire: (key) => listeners.storage({ key }),
    get reloads() { return reloads; },
  };
}

test("a tab reloads when another tab signs in, out or as someone else", () => {
  const win = fakeWindow();
  reloadWhenTokenChanges(win);
  win.fire("mamarmiton.theme");  // other settings: nothing happens
  assert.equal(win.reloads, 0);
  win.fire("mamarmiton.token");
  assert.equal(win.reloads, 1);
  win.fire(null);  // localStorage.clear() in another tab
  assert.equal(win.reloads, 2);
});

test("an explicit bearer is sent instead of the stored token", async () => {
  let sent = null;
  globalThis.fetch = async (_path, init) => { sent = init.headers.Authorization; return { ok: true }; };
  await request("POST", "/auth/logout", { bearer: "abc" });
  assert.equal(sent, "Bearer abc");
  await request("POST", "/auth/login", { auth: false });
  assert.equal(sent, undefined);
});
