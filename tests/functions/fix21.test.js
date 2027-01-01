// Tests for Fix 21 (20 Dec 2026): the daily clean-up can no longer get stuck behind items it
// must skip; a repeat report keeps the earlier closed one; an account that is not active cannot
// use a referral code.
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");
const DAY = 24 * 60 * 60 * 1000;
const run = () => fns.dailyCleanup({});

beforeEach(() => {
  world.reset();
  addUser("p1");
});

function seedJob(id, fields = {}) {
  world.seed(`jobs/${id}`, {
    id, posterId: "p1", groupId: null, title: `Job ${id}`, closed: false, removed: false,
    attachment: null, lastActivity: Date.now(), createdAt: Date.now(), ...fields
  });
}

test("all removed jobs are processed daily, and their reports go with them", async () => {
  const old = Date.now() - 30 * DAY;
  for (let i = 0; i < 210; i++) {
    seedJob(`r${i}`, { removed: true, removedAt: old + i });
    world.seed(`reports/rep${i}`, { jobId: `r${i}`, status: "open", createdAt: old });
  }
  seedJob("late", { removed: true, removedAt: old + 1000 });

  const summary = await run();
  assert.equal(summary.jobsDeleted, 211);
  assert.equal(world.get('jobs/r0'), undefined);
  assert.equal(world.get('reports/rep0'), undefined);   // owner rule, 1 Jan 2027
  assert.equal((await run()).jobsDeleted, 0);
  assert.equal(world.get('jobs/late'), undefined);
});

test("an unused attachment listed after 1100 files in use is deleted in one run", async () => {
  const old = new Date(Date.now() - 2 * DAY).toISOString();
  for (let i = 0; i < 1100; i++) {
    const id = `req-${String(i).padStart(4, "0")}`;
    world.files[`jobFiles/p1/${id}`] = { size: 10, timeCreated: old };
    seedJob(`p1_${id}`, { attachment: { path: `jobFiles/p1/${id}` } });
  }
  world.files["jobFiles/p1/zzz-orphan"] = { size: 10, timeCreated: old };

  const summary = await run();
  assert.equal(summary.filesDeleted, 1);
  assert.equal(world.files["jobFiles/p1/zzz-orphan"], undefined);
  assert.equal(world.get("system/orphanFilesCleanup").pageTokens.jobFiles, null, "reached the end, starts again next time");
});

test("daily upload sweep checks beyond 2000 live attachments without postponing abandoned ones", async () => {
  const old = new Date(Date.now() - 2 * DAY).toISOString();
  for (let i = 0; i < 2100; i++) {
    const id = `req-${String(i).padStart(4, "0")}`;
    world.files[`jobFiles/p1/${id}`] = { size: 10, timeCreated: old };
    seedJob(`p1_${id}`, { attachment: { path: `jobFiles/p1/${id}` } });
  }
  world.files["jobFiles/p1/zzz-orphan"] = { size: 10, timeCreated: old };

  assert.equal((await run()).filesDeleted, 1);
  assert.equal(world.get("system/orphanFilesCleanup").pageTokens.jobFiles, null);
  assert.equal((await run()).filesDeleted, 0);
  assert.equal(world.files["jobFiles/p1/zzz-orphan"], undefined);
});

test("reporting the same job again after the first report was closed keeps the first one", async () => {
  addUser("a1");
  seedJob("j1");
  const report = () => fns.submitReport(asUser("a1", { data: { targetType: "job", jobId: "j1", category: "Payment fraud or scam" } }));
  const { reportId } = await report();
  Object.assign(world.get(`reports/${reportId}`), { status: "closed", outcome: "warned", note: "Spoke to the poster" });

  const again = await report();
  assert.equal(again.alreadyReported, false);
  assert.equal(world.get(`reports/${reportId}`).status, "open");
  const kept = world.list("reports").find(r => r.data.status === "closed");
  assert.ok(kept, "the closed report is still there");
  assert.equal(kept.data.note, "Spoke to the poster");
  assert.equal(kept.data.id, kept.path.split("/").pop());
});

test("an account waiting to be deleted cannot use a referral code", async () => {
  addUser("ref");
  world.get("users/ref").displayName = "Priya Sharma";
  await fns.ensureMyWallet(asUser("ref"));
  const { code } = await fns.getMyReferral(asUser("ref"));

  addUser("n1", { status: "deletion_pending" });
  world.authUsers.get("n1").metadata.creationTime = new Date().toUTCString();
  await expectCode(fns.applyReferralCode(asUser("n1", { data: { code } })), "failed-precondition", "NOT_ACTIVE");
  assert.equal(world.get("referrals/n1"), undefined);
});

test("a brand-new Google account is paid at once, even before its profile is saved", async () => {
  addUser("ref");
  world.get("users/ref").displayName = "Priya Sharma";
  await fns.ensureMyWallet(asUser("ref"));
  const { code } = await fns.getMyReferral(asUser("ref"));

  addUser("g2");
  world.docs.delete("users/g2");      // the sign-up saves the profile just after the code
  world.authUsers.get("g2").metadata.creationTime = new Date().toUTCString();
  const res = await fns.applyReferralCode(asUser("g2", { data: { code } }));
  assert.equal(res.bonus, 10);
  assert.equal(world.get("referrals/g2").state, "rewarded");
});
