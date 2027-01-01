// Tests for the per-user 10 MB drive, deleting resumes, and the upload backstop.
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");
const MB = 1024 * 1024;

beforeEach(() => { world.reset(); world.useTestGroup(); });

function upload(uid, fileId, size, type = "application/pdf") {
  world.files[`drive/${uid}/${fileId}`] = {
    size: String(size), contentType: type, metadata: { ownerUid: uid, fileId }
  };
}
const register = (uid, fileId, size, name = "cv.pdf") =>
  fns.saveDriveFileMetadata(asUser(uid, { data: { fileId, name, size } }));

test('a failed file deletion remains discoverable and daily retry removes upload, metadata and all resume pointers', async () => {
  addUser('u1'); addUser('poster');
  upload('u1', 'f1', 1000);
  await register('u1', 'f1', 1000);
  world.seed('jobs/j1', { posterId: 'poster', createdAt: Date.now(), title: 'Job', removed: false, closed: false });
  world.seed('jobs/j1/applications/u1', { jobId: 'j1', applicantId: 'u1', posterId: 'poster', status: 'rejected', decidedAt: Date.now(), fileId: 'f1', resumeName: 'cv.pdf' });
  world.failFileDeletionPaths.add('drive/u1/f1');
  await assert.rejects(fns.deleteDriveFile(asUser('u1', { data: { fileId: 'f1' } })), /Temporary Storage/);
  assert.equal(world.get('driveFiles/u1/files/f1').deleting, true);
  const requested = world.get('driveFiles/u1/files/f1').deletionRequestedAt;
  await fns.dailyCleanup({});
  assert.equal(world.get('driveFiles/u1/files/f1').deletionRequestedAt, requested);
  world.failFileDeletionPaths.clear();
  await fns.dailyCleanup({});
  assert.equal(world.files['drive/u1/f1'], undefined);
  assert.equal(world.get('driveFiles/u1/files/f1'), undefined);
  assert.equal(world.get('jobs/j1/applications/u1').fileId, null);
  assert.equal(world.get('jobs/j1/applications/u1').resumeName, '');
});

test("resume deletion checks active uses beyond 500 applications", async () => {
  addUser('u1');
  world.seed('driveFiles/u1/files/f1', { ownerId: 'u1', name: 'cv.pdf' });
  for (let i = 0; i < 501; i++) {
    world.seed(`jobs/j${i}/applications/u1`, { applicantId: 'u1', jobId: `j${i}`, fileId: i === 500 ? 'f1' : 'other', status: 'applied' });
  }
  await expectCode(fns.deleteDriveFile(asUser('u1', { data: { fileId: 'f1' } })), 'failed-precondition', 'FILE_IN_USE');
  assert.ok(world.get('driveFiles/u1/files/f1'));
});

test('concurrent application and resume deletion cannot leave a live application with a deleted resume', async () => {
  addUser('u1'); addUser('poster');
  upload('u1', 'f1', 1000);
  await register('u1', 'f1', 1000);
  world.seed('jobs/j1', { createdAt: Date.now(), posterId: 'poster', title: 'Job', closed: false, removed: false, spotsTotal: 0 });
  await Promise.allSettled([
    fns.createJobApplication(asUser('u1', { data: { jobId: 'j1', fileId: 'f1' } })),
    fns.deleteDriveFile(asUser('u1', { data: { fileId: 'f1' } }))
  ]);
  const application = world.get('jobs/j1/applications/u1');
  assert.ok(!application || application.status !== 'applied' || world.get('driveFiles/u1/files/f1'));
});

test("each person has their own 10 MB; another person's files do not count", async () => {
  addUser("u1"); addUser("u2");
  upload("u2", "big", 9 * MB);                  // someone else's files
  upload("u1", "a", 6 * MB);
  const first = await register("u1", "a", 6 * MB);
  assert.equal(first.usedBytes, 6 * MB);
  assert.equal(first.quotaBytes, 10 * MB);

  upload("u1", "b", 3 * MB);
  await register("u1", "b", 3 * MB);           // 9 MB: fine

  upload("u1", "c", 2 * MB);                    // would make 11 MB
  await expectCode(register("u1", "c", 2 * MB), "resource-exhausted", "DRIVE_FULL");
  assert.equal(world.files["drive/u1/c"], undefined, "the upload over the limit is removed");
  assert.equal(world.get("driveFiles/u1/files/c"), undefined);
});

test("getDriveUsage reports my bytes only", async () => {
  addUser("u1");
  upload("u1", "a", 2 * MB);
  upload("u2", "x", 5 * MB);
  const usage = await fns.getDriveUsage(asUser("u1"));
  assert.equal(usage.usedBytes, 2 * MB);
});

test("upload backstop: a direct upload that goes over 10 MB is deleted, with its record", async () => {
  addUser("u1");
  upload("u1", "a", 8 * MB);
  await register("u1", "a", 8 * MB);
  upload("u1", "sneaky", 5 * MB);
  world.seed("driveFiles/u1/files/sneaky", { ownerId: "u1" });
  const silence = console.warn; console.warn = () => {};
  try {
    await fns.enforceDriveQuota({ data: { name: "drive/u1/sneaky" } });
  } finally { console.warn = silence; }
  assert.equal(world.files["drive/u1/sneaky"], undefined);
  assert.equal(world.get("driveFiles/u1/files/sneaky"), undefined);
  assert.ok(world.files["drive/u1/a"], "files within the limit stay");

  await fns.enforceDriveQuota({ data: { name: "drive/u1/a" } });   // under the limit: nothing happens
  assert.ok(world.files["drive/u1/a"]);
  await fns.enforceDriveQuota({ data: { name: "something/else.png" } }); // not a drive file
});

async function applied(uid, fileId) {
  addUser("poster");
  await fns.ensureMyWallet(asUser("poster"));
  const { job } = await fns.createJob(asUser("poster", { data: { groupId: "g0", title: "Java trainer", spotsTotal: 1 } }));
  await fns.createJobApplication(asUser(uid, { data: { jobId: job.id, fileId } }));
  return job.id;
}

test("delete a resume that is not in use: file and record go, space is freed", async () => {
  addUser("u1");
  upload("u1", "a", 3 * MB);
  await register("u1", "a", 3 * MB);
  const result = await fns.deleteDriveFile(asUser("u1", { data: { fileId: "a" } }));
  assert.equal(result.withdrawn, 0);
  assert.equal(result.usedBytes, 0);
  assert.equal(world.files["drive/u1/a"], undefined);
  assert.equal(world.get("driveFiles/u1/files/a"), undefined);
});

test("delete a resume in use: first a warning listing the jobs, then withdraw and delete", async () => {
  addUser("u1");
  upload("u1", "a", MB);
  await register("u1", "a", MB);
  const jobId = await applied("u1", "a");
  await fns.decideApplication(asUser("poster", { data: { jobId, applicantId: "u1", decision: "accepted" } }));

  const warning = await expectCode(
    fns.deleteDriveFile(asUser("u1", { data: { fileId: "a" } })), "failed-precondition", "FILE_IN_USE");
  assert.deepEqual(warning.details.applications.map(a => [a.jobTitle, a.status]), [["Java trainer", "accepted"]]);
  assert.ok(world.files["drive/u1/a"], "nothing deleted before confirmation");

  const result = await fns.deleteDriveFile(asUser("u1", { data: { fileId: "a", withdrawApplications: true } }));
  assert.equal(result.withdrawn, 1);
  const app = world.get(`jobs/${jobId}/applications/u1`);
  assert.equal(app.status, "withdrawn");
  assert.ok(app.chatDeleteAfter);
  assert.equal(world.get(`jobs/${jobId}`).spotsFilled, 0);
  const posterNote = world.list("notifications/poster/items").find(n => n.data.type === "application_withdrawn");
  assert.match(posterNote.data.message, /deleted the resume/);
  assert.equal(world.files["drive/u1/a"], undefined);
});

test("rejected or withdrawn applications do not block deleting", async () => {
  addUser("u1");
  upload("u1", "a", MB);
  await register("u1", "a", MB);
  const jobId = await applied("u1", "a");
  await fns.decideApplication(asUser("poster", { data: { jobId, applicantId: "u1", decision: "rejected" } }));
  const result = await fns.deleteDriveFile(asUser("u1", { data: { fileId: "a" } }));
  assert.equal(result.withdrawn, 0);
});

test("you can only delete your own files", async () => {
  addUser("u1"); addUser("u2");
  upload("u1", "a", MB);
  await register("u1", "a", MB);
  await expectCode(fns.deleteDriveFile(asUser("u2", { data: { fileId: "a" } })), "not-found");
  assert.ok(world.files["drive/u1/a"]);
});
