// Tests for reposting a job (owner decision: the same job moves to the newest place, the
// 90-day clock restarts, 1 coin, free for staff, open or closed jobs, once every 24 hours).
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

beforeEach(() => world.reset());

async function at(ms, fn) {
  const real = Date.now;
  Date.now = () => ms;
  try { return await fn(); } finally { Date.now = real; }
}

const T0 = 100 * DAY;

// A poster with one job in group g1 posted at T0, and applicant a1 waiting on it.
async function setup() {
  world.seed("groups/g1", { name: "Java", type: "technical", createdAt: 1, updatedAt: 1 });
  addUser("poster", { joinedGroups: ["g1"] });
  await fns.ensureMyWallet(asUser("poster"));
  const { job } = await at(T0, () =>
    fns.createJob(asUser("poster", { data: { title: "Java trainer", groupId: "g1", spotsTotal: 2 } })));
  addUser("a1");
  world.files["drive/a1/f1"] = { size: "1000", contentType: "application/pdf", metadata: { ownerUid: "a1", fileId: "f1" } };
  world.seed("driveFiles/a1/files/f1", { ownerId: "a1", name: "cv.pdf" });
  await at(T0 + HOUR, () => fns.createJobApplication(asUser("a1", { data: { jobId: job.id, fileId: "f1" } })));
  return job.id;
}
const repost = (jobId, ms, uid = "poster", role) =>
  at(ms, () => fns.repostJob(asUser(uid, { role, data: { jobId } })));

test("repost: same job moves to now, keeps applicants, restarts the clock, costs 1 coin", async () => {
  const jobId = await setup();
  const coinsBefore = world.get("wallets/poster").coins;
  const res = await repost(jobId, T0 + 2 * DAY);

  const job = world.get(`jobs/${jobId}`);
  assert.equal(job.createdAt, T0 + 2 * DAY);
  assert.equal(job.firstPostedAt, T0);
  assert.equal(job.lastActivity, T0 + 2 * DAY);
  assert.equal(job.repostCount, 1);
  assert.equal(job.applicantCount, 1);
  assert.equal(world.list("jobs").length, 1);                 // no new job
  assert.equal(world.get(`jobs/${jobId}/applications/a1`).status, "applied");
  assert.equal(res.coins, coinsBefore - 1);
  assert.equal(world.get("wallets/poster").coins, coinsBefore - 1);
  assert.ok(world.list("wallets/poster/ledger").some(e => e.data.note === "Repost: Java trainer"));
  assert.equal(world.get("groups/g1").lastPostAt, T0 + 2 * DAY);
  assert.equal(world.get("groups/g1").postCount, 1);          // still one post

  // It is the newest on the Jobs page.
  await at(T0 + 3 * DAY, () => fns.createJob(asUser("poster", { data: { title: "Other" } })));
  const { jobs } = await at(T0 + 3 * DAY + HOUR, () => fns.getPublicJobs(asUser("a1")));
  assert.deepEqual(jobs.map(j => j.title), ["Other", "Java trainer"]);
});

test("repost: once every 24 hours, counted from the last posting", async () => {
  const jobId = await setup();
  await expectCode(repost(jobId, T0 + 23 * HOUR), "failed-precondition", "REPOST_TOO_SOON");
  await repost(jobId, T0 + DAY);
  await expectCode(repost(jobId, T0 + DAY + 5 * HOUR), "failed-precondition", "REPOST_TOO_SOON");
  await repost(jobId, T0 + 2 * DAY);
  assert.equal(world.get(`jobs/${jobId}`).repostCount, 2);
});

test("repost: a closed job reopens and waiting applicants' chats open again", async () => {
  const jobId = await setup();
  await at(T0 + 2 * HOUR, () => fns.closeJob(asUser("poster", { data: { jobId } })));
  assert.ok(world.get(`jobs/${jobId}/applications/a1`).chatDeleteAfter);

  const res = await repost(jobId, T0 + 2 * DAY);
  assert.equal(res.reopened, true);
  assert.equal(world.get(`jobs/${jobId}`).closed, false);
  const application = world.get(`jobs/${jobId}/applications/a1`);
  assert.equal(application.chatReadOnlyAt, null);
  assert.equal(application.chatDeleteAfter, null);
  // The applicant can chat again.
  await at(T0 + 2 * DAY + HOUR, () =>
    fns.sendJobMessage(asUser("a1", { data: { jobId, applicantId: "a1", text: "Still keen" } })));
});

test("repost: only the poster, never a removed job, needs a coin", async () => {
  const jobId = await setup();
  await expectCode(repost(jobId, T0 + 2 * DAY, "a1"), "permission-denied");
  await expectCode(repost("nope", T0 + 2 * DAY), "not-found");

  world.get("wallets/poster").coins = 0;
  await expectCode(repost(jobId, T0 + 2 * DAY), "failed-precondition");
  assert.equal(world.get(`jobs/${jobId}`).createdAt, T0);    // nothing changed

  world.get("wallets/poster").coins = 5;
  await at(T0 + 2 * DAY, () => fns.removeJob(asUser("poster", { data: { jobId } })));
  await expectCode(repost(jobId, T0 + 3 * DAY), "failed-precondition");
});

test("repost: a poster who left the group cannot push the job back into it", async () => {
  const jobId = await setup();
  await fns.leaveGroup(asUser("poster", { data: { groupId: "g1" } }));
  await expectCode(repost(jobId, T0 + 2 * DAY), "permission-denied", "JOIN_REQUIRED");
});

test("repost: free for staff, no wallet needed", async () => {
  world.seed("groups/g1", { name: "Java", type: "technical", createdAt: 1, updatedAt: 1 });
  addUser("s1", { role: "admin" });
  const { job } = await at(T0, () =>
    fns.createJob(asUser("s1", { role: "admin", data: { title: "Staff job", groupId: "g1" } })));
  const res = await repost(job.id, T0 + DAY, "s1", "admin");
  assert.equal(res.coins, null);
  assert.equal(world.get("wallets/s1"), undefined);
});
