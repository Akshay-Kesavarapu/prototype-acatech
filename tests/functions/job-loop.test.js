// Tests for the job loop: lists, accept/reject, withdraw, close, remove, resume links.
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");

beforeEach(() => { world.reset(); world.useTestGroup(); });

// A poster with a job of `spots` spots, and applicants a1..aN who applied with resume f1.
async function setup({ spots = 2, applicants = 1 } = {}) {
  addUser("poster");
  await fns.ensureMyWallet(asUser("poster"));
  const { job } = await fns.createJob(asUser("poster", { data: { groupId: "g0", title: "Java trainer", spotsTotal: spots } }));
  for (let i = 1; i <= applicants; i++) {
    const uid = `a${i}`;
    addUser(uid);
    world.get(`users/${uid}`).displayName = `Applicant ${i}`;
    world.files[`drive/${uid}/f1`] = {
      size: "1000", contentType: "application/pdf", metadata: { ownerUid: uid, fileId: "f1" }
    };
    world.seed(`driveFiles/${uid}/files/f1`, { ownerId: uid, name: "cv.pdf" });
    await fns.createJobApplication(asUser(uid, { data: { jobId: job.id, fileId: "f1" } }));
  }
  return job.id;
}
const decide = (jobId, applicantId, decision, uid = "poster") =>
  fns.decideApplication(asUser(uid, { data: { jobId, applicantId, decision } }));
const notes = uid => world.list(`notifications/${uid}/items`).map(n => n.data.type);

// ── Lists ───────────────────────────────────────────────────────────────────

test("getMyJobApplications: sent and received lists, with names but no contact details", async () => {
  const jobId = await setup({ applicants: 2 });
  const posterView = await fns.getMyJobApplications(asUser("poster"));
  assert.equal(posterView.received.length, 2);
  assert.equal(posterView.sent.length, 0);
  const one = posterView.received.find(a => a.applicantId === "a1");
  assert.equal(one.applicantName, "Applicant 1");
  assert.equal(one.jobTitle, "Java trainer");
  assert.equal(one.jobId, jobId);
  assert.equal(one.status, "applied");
  assert.equal(one.phone, undefined);
  assert.equal(one.email, undefined);

  const applicantView = await fns.getMyJobApplications(asUser("a1"));
  assert.equal(applicantView.sent.length, 1);
  assert.equal(applicantView.received.length, 0);
});

// ── Decisions ───────────────────────────────────────────────────────────────

test("accept: fills a spot, notifies, counts as activity; decisions are final", async () => {
  const jobId = await setup();
  world.get(`jobs/${jobId}`).lastActivity = 1;
  const result = await decide(jobId, "a1", "accepted");
  assert.equal(result.application.status, "accepted");
  assert.equal(result.job.spotsFilled, 1);
  assert.equal(world.get(`jobs/${jobId}`).spotsFilled, 1);
  assert.ok(world.get(`jobs/${jobId}`).lastActivity > 1);
  assert.ok(notes("a1").includes("application_accepted"));
  await expectCode(decide(jobId, "a1", "rejected"), "failed-precondition");
});

test("reject: no spot used, applicant told", async () => {
  const jobId = await setup();
  await decide(jobId, "a1", "rejected");
  assert.equal(world.get(`jobs/${jobId}/applications/a1`).status, "rejected");
  assert.equal(world.get(`jobs/${jobId}`).spotsFilled, 0);
  assert.ok(notes("a1").includes("application_rejected"));
});

test("accept stops when all spots are filled", async () => {
  const jobId = await setup({ spots: 1, applicants: 2 });
  await decide(jobId, "a1", "accepted");
  await expectCode(decide(jobId, "a2", "accepted"), "failed-precondition");
  await decide(jobId, "a2", "rejected");          // rejecting is still allowed
});

test("0 spots means unlimited: apply and accept never hit a limit", async () => {
  const jobId = await setup({ spots: 0, applicants: 3 });
  for (const uid of ["a1", "a2", "a3"]) await decide(jobId, uid, "accepted");
  assert.equal(world.get(`jobs/${jobId}`).spotsFilled, 3);
});

test("only the poster decides; bad input and removed jobs are refused", async () => {
  const jobId = await setup({ applicants: 2 });
  await expectCode(decide(jobId, "a2", "accepted", "a1"), "permission-denied");
  await expectCode(decide(jobId, "a1", "maybe"), "invalid-argument");
  await expectCode(decide(jobId, "nobody", "accepted"), "not-found");
  await expectCode(decide("../x", "a1", "accepted"), "invalid-argument");
  world.get(`jobs/${jobId}`).removed = true;
  await expectCode(decide(jobId, "a1", "accepted"), "failed-precondition");
});

// ── Withdraw ────────────────────────────────────────────────────────────────

test("withdraw while waiting: poster told, no spot change, not counted as activity", async () => {
  const jobId = await setup();
  world.get(`jobs/${jobId}`).lastActivity = 1;
  const result = await fns.withdrawApplication(asUser("a1", { data: { jobId } }));
  assert.equal(result.application.status, "withdrawn");
  assert.equal(world.get(`jobs/${jobId}`).lastActivity, 1);
  assert.ok(notes("poster").includes("application_withdrawn"));
  await expectCode(fns.withdrawApplication(asUser("a1", { data: { jobId } })), "failed-precondition");
});

test("withdraw after acceptance frees the spot for someone else", async () => {
  const jobId = await setup({ spots: 1, applicants: 2 });
  await decide(jobId, "a1", "accepted");
  await fns.withdrawApplication(asUser("a1", { data: { jobId } }));
  assert.equal(world.get(`jobs/${jobId}`).spotsFilled, 0);
  await decide(jobId, "a2", "accepted");
});

test("a rejected application cannot be withdrawn; someone with no application gets not-found", async () => {
  const jobId = await setup();
  await decide(jobId, "a1", "rejected");
  await expectCode(fns.withdrawApplication(asUser("a1", { data: { jobId } })), "failed-precondition");
  addUser("stranger");
  await expectCode(fns.withdrawApplication(asUser("stranger", { data: { jobId } })), "not-found");
});

// ── Close and remove ────────────────────────────────────────────────────────

test("close: poster only, blocks new applications, decisions still work", async () => {
  const jobId = await setup({ applicants: 1 });
  await expectCode(fns.closeJob(asUser("a1", { data: { jobId } })), "permission-denied");
  await fns.closeJob(asUser("poster", { data: { jobId } }));
  assert.equal(world.get(`jobs/${jobId}`).closed, true);

  addUser("late");
  world.seed("driveFiles/late/files/f1", { ownerId: "late", name: "cv.pdf" });
  await expectCode(fns.createJobApplication(asUser("late", { data: { jobId, fileId: "f1" } })), "failed-precondition");
  await decide(jobId, "a1", "accepted");
});

test("remove by poster: permanently deleted, poster and active applicants told", async () => {
  const jobId = await setup({ applicants: 2 });
  await fns.withdrawApplication(asUser("a2", { data: { jobId } }));
  const before = notes("a2").length;
  await fns.removeJob(asUser("poster", { data: { jobId } }));

  const job = world.get(`jobs/${jobId}`);
  assert.equal(job, undefined);
  assert.ok(notes('poster').includes('job_removed'));
  assert.ok(notes("a1").includes("job_removed"));
  assert.equal(notes("a2").length, before);       // already withdrew: not told again
  assert.equal(world.list("auditLog").length, 0); // poster's own removal is not audited

  addUser("viewer", { role: "admin" });
  const { jobs } = await fns.getPublicJobs(asUser("viewer", { role: "admin" }));
  assert.equal(jobs.length, 0);
});

test("remove by staff: needs a reason, poster told, audit entry written", async () => {
  const jobId = await setup();
  addUser("mod", { role: "admin" });
  await expectCode(fns.removeJob(asUser("mod", { role: "admin", data: { jobId } })), "invalid-argument");
  await fns.removeJob(asUser("mod", { role: "admin", data: { jobId, reason: "Spam" } }));
  assert.equal(world.get(`jobs/${jobId}`), undefined);
  assert.ok(notes("poster").includes("job_removed"));
  const audit = world.list("auditLog");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].data.action, "removeJob");
});

test("remove: a normal user cannot remove someone else's job; a demoted admin cannot either", async () => {
  const jobId = await setup();
  await expectCode(fns.removeJob(asUser("a1", { data: { jobId, reason: "x" } })), "permission-denied");
  addUser("ex", { role: "user" });          // token still says admin, live account does not
  await expectCode(fns.removeJob(asUser("ex", { role: "admin", data: { jobId, reason: "x" } })), "permission-denied");
  assert.equal(world.get(`jobs/${jobId}`).removed, false);
});

// ── Resume links ────────────────────────────────────────────────────────────

test("resume link: poster gets a permanent download link; the same link every time", async () => {
  const jobId = await setup();
  const first = await fns.getResumeLink(asUser("poster", { data: { jobId, applicantId: "a1" } }));
  assert.match(first.url, /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/.+\/o\/drive%2Fa1%2Ff1\?alt=media&token=/);
  assert.equal(first.name, "cv.pdf");
  const second = await fns.getResumeLink(asUser("poster", { data: { jobId, applicantId: "a1" } }));
  assert.equal(second.url, first.url);
  // The owner metadata the upload check relies on is kept.
  assert.equal(world.files["drive/a1/f1"].metadata.ownerUid, "a1");
});

test("resume link: strangers refused, withdrawn applications refused, deleted files reported", async () => {
  const jobId = await setup({ applicants: 2 });
  await expectCode(fns.getResumeLink(asUser("a2", { data: { jobId, applicantId: "a1" } })), "permission-denied");
  await fns.getResumeLink(asUser("a1", { data: { jobId, applicantId: "a1" } }));   // own resume is fine

  await fns.withdrawApplication(asUser("a2", { data: { jobId } }));
  await expectCode(fns.getResumeLink(asUser("poster", { data: { jobId, applicantId: "a2" } })), "failed-precondition");

  delete world.files["drive/a1/f1"];
  await expectCode(fns.getResumeLink(asUser("poster", { data: { jobId, applicantId: "a1" } })), "not-found");
});

test("getMyJobApplications: a missing index is reported clearly, not as INTERNAL", async () => {
  addUser("u1");
  const proto = Object.getPrototypeOf(require("firebase-admin/firestore").getFirestore());
  const original = proto.collectionGroup;
  proto.collectionGroup = () => ({ where: () => ({ limit: () => ({ get: async () => {
    const e = new Error("9 FAILED_PRECONDITION: The query requires an index."); e.code = 9; throw e;
  } }) }) });
  const silence = console.error; console.error = () => {};
  try {
    await expectCode(fns.getMyJobApplications(asUser("u1")), "failed-precondition");
  } finally {
    proto.collectionGroup = original;
    console.error = silence;
  }
});
