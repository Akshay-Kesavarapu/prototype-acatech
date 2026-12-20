// Tests for the staff screens on the server (owner decisions, 20 Dec 2026): grant coins by
// email, overview counts, audit log, super-admin deletes a user's account at once.
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");
const sa = data => asUser("sa", { role: "super-admin", data });
const admin = data => asUser("ad", { role: "admin", data });

beforeEach(() => {
  world.reset();
  addUser("sa", { role: "super-admin" });
  addUser("ad", { role: "admin" });
  addUser("u1");
  addUser("u2");
});

test("grant coins finds the person by email; staff and unknown emails are refused", async () => {
  const res = await fns.grantCoins(sa({ targetEmail: "U1@example.com", amount: 5, reason: "Thanks", requestId: "req-grant-email-1" }));
  assert.equal(res.coins, 35);                                     // 30 welcome + 5
  assert.equal(world.get("wallets/u1").coins, 35);
  await expectCode(fns.grantCoins(sa({ targetEmail: "nobody@example.com", amount: 5, reason: "x", requestId: "req-grant-email-2" })), "not-found");
  await expectCode(fns.grantCoins(sa({ targetEmail: "ad@example.com", amount: 5, reason: "x", requestId: "req-grant-email-3" })), "failed-precondition");
  await expectCode(fns.grantCoins(admin({ targetEmail: "u1@example.com", amount: 5, reason: "x", requestId: "req-grant-email-4" })), "permission-denied");
});

test("overview counts come from the server; audit log pages newest first", async () => {
  world.seed("groups/g1", { name: "Java" });
  world.seed("jobs/j1", { removed: false, closed: false });
  world.seed("jobs/j2", { removed: true, closed: false });
  world.seed("reports/r1", { status: "open" });
  world.seed("trainingRequests/q1", { status: "pending" });
  for (let i = 1; i <= 55; i++) world.seed(`auditLog/a${i}`, { at: i * 1000, actorEmail: "sa@example.com", action: `act${i}`, detail: { n: i } });

  const overview = await fns.getStaffOverview(admin({}));
  assert.deepEqual(overview.counts, { users: 2, openJobs: 1, removedJobs: 1, groups: 1, openReports: 1, waitingRequests: 1, trainings: 0 });
  assert.deepEqual(overview.recentAudit.map(e => e.action), ["act55", "act54", "act53", "act52", "act51"]);
  await expectCode(fns.getStaffOverview(asUser("u1")), "permission-denied");

  const first = await fns.getAuditLog(admin({}));
  assert.equal(first.entries.length, 50);
  assert.equal(first.entries[0].action, "act55");
  const second = await fns.getAuditLog(admin({ before: first.nextBefore }));
  assert.deepEqual(second.entries.map(e => e.action), ["act5", "act4", "act3", "act2", "act1"]);
  assert.equal(second.nextBefore, null);
});

test("a super-admin deletes a user's account at once; needs DELETE and a reason; never staff", async () => {
  world.seed("wallets/u1", { coins: 9 });
  await expectCode(fns.adminDeleteAccount(sa({ uid: "u1", reason: "Spam", confirm: "delete" })), "invalid-argument");
  await expectCode(fns.adminDeleteAccount(sa({ uid: "u1", reason: "", confirm: "DELETE" })), "invalid-argument");
  await expectCode(fns.adminDeleteAccount(sa({ uid: "ad", reason: "Spam", confirm: "DELETE" })), "failed-precondition");
  await expectCode(fns.adminDeleteAccount(admin({ uid: "u1", reason: "Spam", confirm: "DELETE" })), "permission-denied");

  await fns.adminDeleteAccount(sa({ uid: "u1", reason: "Fake account", confirm: "DELETE" }));
  assert.equal(world.get("users/u1"), undefined);
  assert.equal(world.get("wallets/u1"), undefined);
  assert.ok(world.calls.some(c => c[0] === "deleteUser" && c[1] === "u1"));
  const audit = world.list("auditLog").find(e => e.data.action === "adminDeleteAccount");
  assert.equal(audit.data.detail.reason, "Fake account");
  assert.equal(audit.data.actorUid, "sa");
});
