// Tests for referral (owner decisions, 20 Dec 2026): name-based code made once; entered only at
// sign-up; both get 10 coins when the new user's email is verified; referrer paid for at most 20.
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, anonymous, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");
const notes = uid => world.list(`notifications/${uid}/items`).map(n => n.data);

function newAccount(uid, { verified = false, minutesAgo = 1 } = {}) {
  addUser(uid, { verified });
  world.authUsers.get(uid).metadata.creationTime = new Date(Date.now() - minutesAgo * 60000).toUTCString();
}

beforeEach(async () => {
  world.reset();
  addUser("ref");
  world.get("users/ref").displayName = "Priya Sharma";
  await fns.ensureMyWallet(asUser("ref"));
});

const myCode = async () => (await fns.getMyReferral(asUser("ref"))).code;

test("the code is based on the name, made once, and never changes", async () => {
  const code = await myCode();
  assert.match(code, /^PRIYA\d{2}$/);
  world.get("users/ref").displayName = "Someone Else";
  assert.equal(await myCode(), code);
  assert.equal(world.get(`referralCodes/${code}`).uid, "ref");
  // No usable letters: HT + digits. Staff have no code.
  addUser("x"); world.get("users/x").displayName = "李 明";
  assert.match((await fns.getMyReferral(asUser("x"))).code, /^HT\d{2}$/);
  addUser("ad", { role: "admin" });
  await expectCode(fns.getMyReferral(asUser("ad", { role: "admin" })), "permission-denied");
});

test("sign-up check: valid codes only, works before signing in", async () => {
  const code = await myCode();
  assert.equal((await fns.checkReferralCode(anonymous({ code: code.toLowerCase() }))).valid, true);
  assert.equal((await fns.checkReferralCode(anonymous({ code: "NOPE99" }))).valid, false);
  assert.equal((await fns.checkReferralCode(anonymous({ code: "<script>" }))).valid, false);
});

test("an unverified sign-up waits; verifying the email pays both 10 coins, once", async () => {
  const code = await myCode();
  newAccount("n1");
  const res = await fns.applyReferralCode(asUser("n1", { verified: false, data: { code } }));
  assert.equal(res.pending, true);
  assert.equal(world.get(`referralCodes/${code}`).joined, 1);

  world.get("users/n1").emailVerified = true;
  const wallet = await fns.ensureMyWallet(asUser("n1"));
  assert.equal(wallet.coins, 40);                                    // 30 welcome + 10
  assert.equal(world.get("wallets/ref").coins, 40);
  assert.equal(world.get(`referralCodes/${code}`).rewarded, 1);
  assert.ok(notes("ref").some(n => /joined with your code/.test(n.message)));
  assert.ok(world.list("wallets/n1/ledger").some(e => e.data.type === "referral"));

  await fns.ensureMyWallet(asUser("n1"));                             // never twice
  assert.equal(world.get("wallets/n1").coins, 40);
  assert.equal(world.get("wallets/ref").coins, 40);

  const stats = await fns.getMyReferral(asUser("ref"));
  assert.deepEqual({ joined: stats.joined, rewarded: stats.rewarded, coinsEarned: stats.coinsEarned }, { joined: 1, rewarded: 1, coinsEarned: 10 });
});

test("a verified (Google) sign-up is paid at once", async () => {
  const code = await myCode();
  newAccount("g1", { verified: true });
  const res = await fns.applyReferralCode(asUser("g1", { data: { code } }));
  assert.equal(res.bonus, 10);
  assert.equal(world.get("wallets/g1").coins, 40);
  assert.equal(world.get("wallets/ref").coins, 40);
});

test("only at sign-up, once, never your own, never staff, bad codes refused", async () => {
  const code = await myCode();
  newAccount("late", { minutesAgo: 120 });
  await expectCode(fns.applyReferralCode(asUser("late", { data: { code } })), "failed-precondition", "TOO_LATE");
  newAccount("n2");
  await fns.applyReferralCode(asUser("n2", { verified: false, data: { code } }));
  await expectCode(fns.applyReferralCode(asUser("n2", { verified: false, data: { code } })), "already-exists", "ALREADY_USED");
  world.authUsers.get("ref").metadata.creationTime = new Date().toUTCString();
  await expectCode(fns.applyReferralCode(asUser("ref", { data: { code } })), "invalid-argument", "OWN_CODE");
  newAccount("n3");
  await expectCode(fns.applyReferralCode(asUser("n3", { data: { code: "NOPE99" } })), "not-found", "BAD_CODE");
  await expectCode(fns.applyReferralCode(asUser("n3", { role: "admin", data: { code } })), "permission-denied");
});

test("after 20 paid referrals the referrer gets nothing more; the new user still gets 10", async () => {
  const code = await myCode();
  world.get(`referralCodes/${code}`).rewarded = 20;
  newAccount("n21", { verified: true });
  await fns.applyReferralCode(asUser("n21", { data: { code } }));
  assert.equal(world.get("wallets/n21").coins, 40);
  assert.equal(world.get("wallets/ref").coins, 30);
  assert.equal(world.get("referrals/n21").referrerPaid, false);
});
