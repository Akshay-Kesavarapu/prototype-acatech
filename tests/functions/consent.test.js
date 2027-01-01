// Tests for sign-up consent (owner decision, 20 Dec 2026): the required tick box sends the
// terms version; the server saves the version and its own date, and only for the current version.
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser } = require("./fakes");

const accounts = loadFolder("functions-accounts");
const CURRENT = "2027-01-01";

beforeEach(() => {
  world.reset();
  addUser("n1");
  world.docs.delete("users/n1");          // a brand-new sign-up has no profile yet
});

test("a new account that ticked the box records the terms version and the server's date", async () => {
  const res = await accounts.syncMyAccount(asUser("n1", { data: { displayName: "Nina", acceptTermsVersion: CURRENT } }));
  assert.equal(res.profile.termsVersion, CURRENT);
  const saved = world.get("users/n1");
  assert.equal(saved.termsVersion, CURRENT);
  assert.ok(saved.termsAcceptedAt, "date saved");
});

test("an old or made-up version is ignored, and a later save keeps the first date", async () => {
  await accounts.syncMyAccount(asUser("n1", { data: { acceptTermsVersion: "1999-01-01" } }));
  assert.equal(world.get("users/n1").termsVersion, undefined);

  await accounts.syncMyAccount(asUser("n1", { data: { acceptTermsVersion: CURRENT } }));
  const first = world.get("users/n1").termsAcceptedAt;
  world.get("users/n1").termsAcceptedAt = "first";
  await accounts.syncMyAccount(asUser("n1", { data: { acceptTermsVersion: CURRENT } }));
  assert.equal(world.get("users/n1").termsAcceptedAt, "first");
  assert.ok(first);
});

test("the website and the server use the same terms version as the pages", async () => {
  const fs = require("node:fs");
  const read = f => fs.readFileSync(require("node:path").join(__dirname, "..", "..", f), "utf8");
  assert.match(read("auth.js"), new RegExp(`const TERMS_VERSION = '${CURRENT}'`));
  assert.match(read("functions-accounts/index.js"), new RegExp(`const TERMS_VERSION = "${CURRENT}"`));
  assert.match(read("terms.html"), new RegExp(`Version ${CURRENT}`));
  assert.match(read("privacy.html"), new RegExp(`Version ${CURRENT}`));
  // The account guard in every codebase must ask for the same version, or people who accepted
  // the new Terms would be blocked by functions still expecting the old one.
  for (const folder of ["functions", "functions-groups", "functions-accounts"]) {
    assert.match(read(`${folder}/lib/guards.js`), new RegExp(`profile\\.termsVersion !== '${CURRENT}'`), folder);
  }
});

test("someone who accepted only the previous Terms must accept the new version", async () => {
  const { world, loadFolder, asUser, addUser, expectCode } = require("./fakes");
  const groups = loadFolder("functions-groups");
  world.reset();
  addUser("old");
  world.get("users/old").termsVersion = "2026-12-20";
  await expectCode(groups.getGroups(asUser("old")), "failed-precondition", "ACCOUNT_INCOMPLETE");
});
