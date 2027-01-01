// Tests for the server fixes from the full app scan (docs/APP-SCAN-2026-12-20.md).
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");
const staff = loadFolder("functions");

beforeEach(() => { world.reset(); world.useTestGroup(); });

async function jobWithApplicant() {
  addUser("poster");
  world.get("users/poster").displayName = "Priya";
  await fns.ensureMyWallet(asUser("poster"));
  const { job } = await fns.createJob(asUser("poster", { data: { groupId: "g0", title: "Java trainer", template: "Long text" } }));
  addUser("a1");
  world.files["drive/a1/f1"] = { size: "1000", contentType: "application/pdf", metadata: { ownerUid: "a1", fileId: "f1" } };
  world.seed("driveFiles/a1/files/f1", { ownerId: "a1", name: "cv.pdf" });
  await fns.createJobApplication(asUser("a1", { data: { jobId: job.id, fileId: "f1" } }));
  return job.id;
}

test("C2: the poster's applications say whether they were seen, and opening the job marks them seen", async () => {
  const jobId = await jobWithApplicant();
  let mine = await fns.getMyJobApplications(asUser("poster"));
  assert.equal(mine.received[0].seenByPoster, false);
  const theirs = await fns.getMyJobApplications(asUser("a1"));
  assert.equal(theirs.sent[0].seenByPoster, undefined, "the applicant is not told");

  await expectCode(fns.markApplicationsSeen(asUser("a1", { data: { jobId } })), "permission-denied");
  const res = await fns.markApplicationsSeen(asUser("poster", { data: { jobId } }));
  assert.equal(res.marked, 1);
  mine = await fns.getMyJobApplications(asUser("poster"));
  assert.equal(mine.received[0].seenByPoster, true);
});

test("B1: notifications carry the training they are about", async () => {
  addUser("u1");
  world.seed("notifications/u1/items/n1", { type: "training_approved", title: "Approved", message: "", read: false, createdAt: Date.now(), trainingId: "t9" });
  const res = await fns.getMyNotifications(asUser("u1"));
  assert.equal(res.notifications[0].trainingId, "t9");
});

test("D3: staff can open the job a report is about, even after it was removed; users cannot", async () => {
  const jobId = await jobWithApplicant();
  const { reportId } = await fns.submitReport(asUser("a1", { data: { targetType: "job", jobId, category: "Payment fraud or scam" } }));
  await expectCode(fns.getReportedJob(asUser("a1", { data: { reportId } })), "permission-denied");
  addUser("s1", { role: "admin" });
  world.get(`jobs/${jobId}`).removed = true;
  const res = await fns.getReportedJob(asUser("s1", { role: "admin", data: { reportId } }));
  assert.equal(res.job.title, "Java trainer");
  assert.equal(res.job.template, "Long text");
  assert.equal(res.job.removed, true);
});

test("D17: disabling an account that waits to be deleted keeps it waiting (so it is still deleted)", async () => {
  addUser("boss", { role: "super-admin" });
  addUser("u1", { status: "deletion_pending" });
  await staff.setUserDisabled(asUser("boss", { role: "super-admin", data: { uid: "u1", disabled: true } }));
  assert.equal(world.get("users/u1").status, "deletion_pending");
  await staff.setUserDisabled(asUser("boss", { role: "super-admin", data: { uid: "u1", disabled: false } }));
  assert.equal(world.get("users/u1").status, "deletion_pending");
});
