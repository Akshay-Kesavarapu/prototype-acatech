// Tests for reposting a job (owner decision: the same job is posted again as a new group
// message, the 90-day clock restarts, free, open or closed jobs, once every 2 hours).
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

beforeEach(() => { world.reset(); world.useTestGroup(); });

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

test("repost: same job posted again (new message), keeps applicants, restarts the clock, free", async () => {
  const jobId = await setup();
  const coinsBefore = world.get("wallets/poster").coins;
  const res = await repost(jobId, T0 + 2 * DAY);

  const job = world.get(`jobs/${jobId}`);
  assert.equal(job.createdAt, T0 + 2 * DAY);
  assert.equal(job.firstPostedAt, T0);
  assert.equal(job.lastActivity, T0 + 2 * DAY);
  assert.equal(job.repostCount, 1);
  assert.deepEqual(job.postedTimes, [T0, T0 + 2 * DAY]);      // two messages in the group
  assert.equal(job.applicantCount, 1);
  assert.equal(world.list("jobs").length, 1);                 // no new job
  assert.equal(world.get(`jobs/${jobId}/applications/a1`).status, "applied");
  assert.equal(world.get("wallets/poster").coins, coinsBefore);     // free
  assert.ok(!world.list("wallets/poster/ledger").some(e => /Repost/.test(e.data.note)));
  assert.equal(res.reopened, false);
  assert.equal(world.get("groups/g1").lastPostAt, T0 + 2 * DAY);
  assert.equal(world.get("groups/g1").postCount, 1);          // still one post

  // It is the newest on the staff Jobs page.
  addUser("boss", { role: "admin" });
  await at(T0 + 3 * DAY, () => fns.createJob(asUser("poster", { data: { groupId: "g1", title: "Other" } })));
  const { jobs } = await at(T0 + 3 * DAY + HOUR, () => fns.getPublicJobs(asUser("boss", { role: "admin" })));
  assert.deepEqual(jobs.map(j => j.title), ["Other", "Java trainer"]);
});

test("repost: once every 2 hours, counted from the last posting", async () => {
  const jobId = await setup();
  await expectCode(repost(jobId, T0 + 2 * HOUR - 1), "failed-precondition", "REPOST_TOO_SOON");
  await repost(jobId, T0 + 2 * HOUR);
  await expectCode(repost(jobId, T0 + 3 * HOUR), "failed-precondition", "REPOST_TOO_SOON");
  await repost(jobId, T0 + 4 * HOUR);
  assert.equal(world.get(`jobs/${jobId}`).repostCount, 2);
  assert.equal(world.get(`jobs/${jobId}`).postedTimes.length, 3);
});

test("repost: only the newest 50 posting times are kept", async () => {
  const jobId = await setup();
  for (let i = 1; i <= 55; i++) await repost(jobId, T0 + i * 2 * HOUR);
  const times = world.get(`jobs/${jobId}`).postedTimes;
  assert.equal(times.length, 50);
  assert.equal(times[49], T0 + 55 * 2 * HOUR);
  assert.equal(world.get(`jobs/${jobId}`).firstPostedAt, T0);
});

test("repost: a closed job reopens and waiting applicants' chats open again", async () => {
  const jobId = await setup();
  await at(T0 + 2 * HOUR, () => fns.closeJob(asUser("poster", { data: { jobId } })));
  assert.equal(world.get(`jobs/${jobId}/applications/a1`).chatDeleteAfter, null);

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

test("repost: only the poster, never a removed job, works with 0 coins", async () => {
  const jobId = await setup();
  await expectCode(repost(jobId, T0 + 2 * DAY, "a1"), "permission-denied");
  await expectCode(repost("nope", T0 + 2 * DAY), "not-found");

  world.get("wallets/poster").coins = 0;
  await repost(jobId, T0 + DAY);
  assert.equal(world.get(`jobs/${jobId}`).createdAt, T0 + DAY);

  await at(T0 + 2 * DAY, () => fns.removeJob(asUser("poster", { data: { jobId } })));
  await expectCode(repost(jobId, T0 + 3 * DAY), "not-found");
});

test("repost: a poster who left the group cannot push the job back into it", async () => {
  const jobId = await setup();
  await fns.leaveGroup(asUser("poster", { data: { groupId: "g1" } }));
  await expectCode(repost(jobId, T0 + 2 * DAY), "permission-denied", "JOIN_REQUIRED");
});

test("repost: staff repost too, no wallet needed", async () => {
  world.seed("groups/g1", { name: "Java", type: "technical", createdAt: 1, updatedAt: 1 });
  addUser("s1", { role: "admin" });
  const { job } = await at(T0, () =>
    fns.createJob(asUser("s1", { role: "admin", data: { title: "Staff job", groupId: "g1" } })));
  await repost(job.id, T0 + DAY, "s1", "admin");
  assert.equal(world.get(`jobs/${job.id}`).repostCount, 1);
  assert.equal(world.get("wallets/s1"), undefined);
});
