// Tests for App Check (owner decision, 19 Dec 2026): every callable function goes through
// appCheckedCall; in "watch" mode calls without a token still work but are logged.
// Run with:  npm run test:functions
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
require("./fakes"); // replaces the Firebase modules
const { appCheckedCall, APP_CHECK_MODE } = require("../../functions-groups/lib/guards");

test("watch mode: options say not enforced; calls without a token work and are logged", async () => {
  assert.equal(APP_CHECK_MODE, "watch");
  let options = null;
  const fakeOnCall = (opts, handler) => { options = opts; return handler; };
  const fn = appCheckedCall(fakeOnCall, async request => `hello ${request.auth.uid}`);
  assert.deepEqual(options, { enforceAppCheck: false });

  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    assert.equal(await fn({ auth: { uid: "u1" }, app: { appId: "web" } }), "hello u1");
    assert.equal(warnings.length, 0);
    assert.equal(await fn({ auth: { uid: "u2" } }), "hello u2");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0][0], /App Check: call without a valid token/);
  } finally {
    console.warn = original;
  }
});

test("every callable function in every codebase goes through the App Check wrapper", () => {
  for (const folder of ["functions", "functions-groups", "functions-accounts"]) {
    const source = fs.readFileSync(path.join(__dirname, "..", "..", folder, "index.js"), "utf8");
    assert.ok(source.includes("const onCall = handler => appCheckedCall(plainOnCall, handler);"), folder);
    assert.ok(!/plainOnCall\(/.test(source.replace("appCheckedCall(plainOnCall, handler)", "")), `${folder} calls plainOnCall directly`);
  }
});
