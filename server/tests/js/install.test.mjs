import test from "node:test";
import assert from "node:assert/strict";
import { PLATFORMS, detectPlatform, installSteps, isInstalled, recentlyDismissed } from "../../mamarmiton_server/web/install.js";

const UA = {
  iphoneSafari: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  iphoneChrome: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0 Mobile/15E148 Safari/604.1",
  ipad: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
  androidChrome: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36",
  samsung: "Mozilla/5.0 (Linux; Android 14; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0 Mobile Safari/537.36",
  androidFirefox: "Mozilla/5.0 (Android 14; Mobile; rv:127.0) Gecko/127.0 Firefox/127.0",
  winEdge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 Edg/126.0",
  winChrome: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
  linuxFirefox: "Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0",
};

test("detects system and browser", () => {
  const d = (ua, touch = 0) => detectPlatform({ userAgent: ua, maxTouchPoints: touch });
  assert.deepEqual(d(UA.iphoneSafari, 5), { os: "ios", browser: "safari" });
  assert.deepEqual(d(UA.iphoneChrome, 5), { os: "ios", browser: "chrome" });
  assert.deepEqual(d(UA.ipad, 5), { os: "ios", browser: "safari" });   // iPadOS looks like a Mac
  assert.deepEqual(d(UA.ipad, 0), { os: "desktop", browser: "safari" }); // a real Mac
  assert.deepEqual(d(UA.androidChrome, 5), { os: "android", browser: "chrome" });
  assert.deepEqual(d(UA.samsung, 5), { os: "android", browser: "samsung" });
  assert.deepEqual(d(UA.androidFirefox, 5), { os: "android", browser: "firefox" });
  assert.deepEqual(d(UA.winEdge), { os: "desktop", browser: "edge" });
  assert.deepEqual(d(UA.winChrome), { os: "desktop", browser: "chrome" });
  assert.deepEqual(d(UA.linuxFirefox), { os: "desktop", browser: "firefox" });
  assert.deepEqual(detectPlatform(), { os: "desktop", browser: "other" });
});

test("every platform and browser has steps", () => {
  for (const [os] of PLATFORMS) {
    for (const browser of ["safari", "chrome", "edge", "firefox", "samsung", "other"]) {
      const steps = installSteps(os, browser);
      assert.ok(steps.length >= 3, `${os}/${browser}`);
      for (const s of steps) assert.equal(typeof s, "string");
    }
  }
  assert.match(installSteps("ios", "safari").join(" "), /Sur l'écran d'accueil/);
  assert.match(installSteps("ios", "chrome").join(" "), /Safari/);
});

test("installed when running standalone", () => {
  const win = (mode, standalone = false) => ({ navigator: { standalone }, matchMedia: (q) => ({ matches: q === `(display-mode: ${mode})` }) });
  assert.equal(isInstalled(win("browser")), false);
  assert.equal(isInstalled(win("standalone")), true);
  assert.equal(isInstalled(win("browser", true)), true);
  assert.equal(isInstalled({}), false);
});

test("'Plus tard' lasts a month", () => {
  const now = Date.UTC(2026, 10, 28);
  const day = 86_400_000;
  assert.equal(recentlyDismissed(String(now - 2 * day), now), true);
  assert.equal(recentlyDismissed(String(now - 31 * day), now), false);
  for (const bad of [null, "", "abc", "-5", String(now + day)]) assert.equal(recentlyDismissed(bad, now), false);
});
