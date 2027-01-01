// Tests for deleting an account (owner decisions, 19 Dec 2026): type DELETE, locked for 7 days,
// signing in again offers to keep it, then the daily clean-up deletes everything. Staff are told
// about trainings the person teaches that have not ended.
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");
const DAY = 24 * 60 * 60 * 1000;
const notes = uid => world.list(`notifications/${uid}/items`).map(n => n.data);
const ask = (uid = "u1", confirm = "DELETE") => fns.requestAccountDeletion(asUser(uid, { data: { confirm } }));

beforeEach(() => {
  world.reset();
  addUser("u1", { joinedGroups: ["g1"] });
  Object.assign(world.get("users/u1"), { displayName: "Uma User" });
  addUser("p1");
  addUser("s1", { role: "admin" });
  addUser("s2", { role: "super-admin" });
});

test("asking needs DELETE, locks the account for 7 days and signs out everywhere; staff cannot", async () => {
  await expectCode(ask("u1", "delete me"), "invalid-argument");
  const { deleteAfter } = await ask();
  assert.ok(Math.abs(deleteAfter - (Date.now() + 7 * DAY)) < 5000);
  assert.equal(world.get("users/u1").status, "deletion_pending");
  assert.ok(world.calls.some(c => c[0] === "revokeRefreshTokens" && c[1] === "u1"));
  // Locked: other functions refuse.
  await expectCode(fns.getMyLearning(asUser("u1")), "failed-precondition", "DELETION_PENDING");
  await expectCode(fns.requestAccountDeletion(asUser("s1", { role: "admin", data: { confirm: "DELETE" } })), "permission-denied");
});

test("keeping the account unlocks it; the clean-up then leaves it alone", async () => {
  await ask();
  const res = await fns.cancelAccountDeletion(asUser("u1"));
  assert.equal(res.cancelled, true);
  assert.equal(world.get("users/u1").status, "active");
  assert.equal(world.get("users/u1").deleteAfter, null);
  await fns.getMyLearning(asUser("u1"));                         // works again
  const summary = await fns.dailyCleanup({});
  assert.equal(summary.accountsDeleted, 0);
  assert.ok(world.get("users/u1"));
});

test("staff are told when a trainer of a training that has not ended asks, keeps, or is deleted", async () => {
  world.seed("trainings/t1", { id: "t1", title: "Spring Boot", trainerId: "u1", endAt: Date.now() + 10 * DAY, status: "published" });
  world.seed("trainings/t0", { id: "t0", title: "Old one", trainerId: "u1", endAt: Date.now() - DAY, status: "published" });
  await ask();
  for (const staff of ["s1", "s2"]) {
    const list = notes(staff).filter(n => n.type === "trainer_account_deletion");
    assert.equal(list.length, 1);                                // only the training that has not ended
    assert.match(list[0].message, /Uma User asked to delete their account/);
    assert.equal(list[0].trainingId, "t1");
  }
  assert.ok(!notes("p1").some(n => n.type === "trainer_account_deletion"));
  await fns.cancelAccountDeletion(asUser("u1"));
  assert.ok(notes("s1").some(n => /decided to keep their account/.test(n.message)));

  await ask();
  world.get("users/u1").deleteAfter = Date.now() - 1000;
  await fns.dailyCleanup({});
  assert.ok(notes("s2").some(n => /account was deleted. Their training Spring Boot/.test(n.message)));
  assert.equal(world.get("trainings/t1").trainerId, null);
  assert.equal(world.get("trainings/t1").trainerAccountDeleted, true);
});

test("after 7 days everything is deleted; jobs removed, applications withdrawn, names taken off", async () => {
  // A job they posted, with an applicant.
  world.seed("jobs/j1", { id: "j1", posterId: "u1", title: "Their job", removed: false, closed: false, groupId: null, attachment: null, lastActivity: Date.now() });
  world.seed("jobs/j1/applications/p1", { jobId: "j1", applicantId: "p1", posterId: "u1", status: "applied" });
  // Their accepted application on someone else's job.
  world.seed("jobs/j2", { id: "j2", posterId: "p1", title: "Other job", removed: false, closed: false, spotsFilled: 1, lastActivity: Date.now() });
  world.seed("jobs/j2/applications/u1", { jobId: "j2", applicantId: "u1", posterId: "p1", applicantName: "Uma User", fileId: "f1", resumeName: "cv.pdf", status: "accepted" });
  // Their own data.
  world.seed("wallets/u1", { coins: 12 });
  world.seed("wallets/u1/ledger/l1", { amount: 30 });
  world.seed("driveFiles/u1/files/f1", { name: "cv.pdf" });
  world.files["drive/u1/f1"] = { size: 10 };
  world.seed("notifications/u1", { unread: 1 });
  world.seed("notifications/u1/items/n1", { read: false });
  world.seed("users/u1/learningHistory/t9", { title: "Done" });
  world.seed("trainings/t2", { id: "t2", title: "Joined one", trainerId: "p1", endAt: Date.now() + DAY, enrolledCount: 3 });
  world.seed("trainings/t2/enrollments/u1", { uid: "u1", trainingId: "t2", status: "joined" });
  world.seed("trainingRequests/r1", { requesterId: "u1", status: "pending" });
  world.seed("groups/g1", { memberCount: 4 });
  world.seed("reports/rep1", { reporterId: "u1", reporterName: "Uma User", reportedUserId: "p1", reportedName: "P", status: "open" });

  await ask();
  let summary = await fns.dailyCleanup({});
  assert.equal(summary.accountsDeleted, 0);                       // not yet: 7 days
  world.get("users/u1").deleteAfter = Date.now() - 1000;
  summary = await fns.dailyCleanup({});
  assert.equal(summary.accountsDeleted, 1);

  assert.equal(world.get('jobs/j1'), undefined);
  assert.ok(!notes('p1').some(n => n.type === 'job_removed' && n.jobId === 'j1'));
  assert.ok(notes('p1').some(n => n.type === 'poster_account_deletion' && n.jobId === 'j1'));
  const app = world.get("jobs/j2/applications/u1");
  assert.equal(app.status, "withdrawn");
  assert.equal(app.applicantName, "Deleted user");
  assert.equal(app.fileId, null);
  assert.ok(app.chatDeleteAfter > Date.now());
  assert.equal(world.get("jobs/j2").spotsFilled, 0);
  assert.ok(notes("p1").some(n => n.type === "application_withdrawn" && /deleted their account/.test(n.message)));

  for (const path of ["users/u1", "wallets/u1", "wallets/u1/ledger/l1", "driveFiles/u1/files/f1", "notifications/u1",
    "notifications/u1/items/n1", "users/u1/learningHistory/t9", "trainings/t2/enrollments/u1", "trainingRequests/r1"]) {
    assert.equal(world.get(path), undefined, path);
  }
  assert.equal(world.files["drive/u1/f1"], undefined);
  assert.equal(world.get("trainings/t2").enrolledCount, 2);
  assert.equal(world.get("groups/g1").memberCount, 3);
  assert.equal(world.get("reports/rep1").reporterName, "Deleted user");
  assert.ok(world.calls.some(c => c[0] === "deleteUser" && c[1] === "u1"));
  assert.ok(world.list("auditLog").some(e => e.data.action === "deleteAccount" && e.data.targetId === "u1"));
});

test("an account staff disabled during the wait is not deleted", async () => {
  await ask();
  Object.assign(world.get("users/u1"), { status: "disabled", deleteAfter: Date.now() - 1000 });
  const summary = await fns.dailyCleanup({});
  assert.equal(summary.accountsDeleted, 0);
  assert.ok(world.get("users/u1"));
});

test("cancellation between the scheduler query and its claim prevents deletion", async () => {
  await ask();
  world.get('users/u1').deleteAfter = Date.now() - 1000;
  world.beforeTransaction = () => fns.cancelAccountDeletion(asUser('u1'));
  const summary = await fns.dailyCleanup({});
  assert.equal(summary.accountsDeleted, 0);
  assert.equal(world.get('users/u1').status, 'active');
  assert.ok(world.authUsers.has('u1'));
});

test("cancellation is refused once deletion has been claimed", async () => {
  Object.assign(world.get('users/u1'), { status: 'deleting', deleteAfter: Date.now() - 1000 });
  await expectCode(fns.cancelAccountDeletion(asUser('u1')), 'failed-precondition');
  assert.equal(world.get('users/u1').status, 'deleting');
});

test("failed Auth deletion retains a retry record and never decrements counts twice", async () => {
  world.seed('groups/g1', { memberCount: 4 });
  world.seed('trainings/t2', { enrolledCount: 3, endAt: Date.now() + DAY });
  world.seed('trainings/t2/enrollments/u1', { uid: 'u1', trainingId: 't2', status: 'joined' });
  await ask();
  world.get('users/u1').deleteAfter = Date.now() - 1000;
  world.failAuthDeletion = true;
  const failed = await fns.dailyCleanup({});
  assert.ok(failed.failed.includes('account u1'));
  assert.equal(world.get('users/u1').status, 'deleting');
  assert.equal(world.get('groups/g1').memberCount, 3);
  assert.equal(world.get('trainings/t2').enrolledCount, 2);
  world.failAuthDeletion = false;
  const retried = await fns.dailyCleanup({});
  assert.equal(retried.accountsDeleted, 1);
  assert.equal(world.get('users/u1'), undefined);
  assert.equal(world.get('groups/g1').memberCount, 3);
  assert.equal(world.get('trainings/t2').enrolledCount, 2);
});

test('a stale token cannot recreate a deleted profile', async () => {
  await ask();
  world.get('users/u1').deleteAfter = Date.now() - 1000;
  await fns.dailyCleanup({});
  const accounts = loadFolder('functions-accounts');
  await expectCode(accounts.syncMyAccount(asUser('u1', { data: { displayName: 'Old session' } })), 'unauthenticated');
  assert.equal(world.get('users/u1'), undefined);
  assert.equal(world.get('accountDeletions/u1').status, 'deleted');
});

// 1 Jan 2027: a disabled account cannot cancel its own deletion with a token it still holds.
test('a disabled account cannot cancel its deletion', async () => {
  addUser('dis');
  Object.assign(world.get('users/dis'), { status: 'deletion_pending', deleteAfter: Date.now() + 86400000 });
  world.authUsers.get('dis').disabled = true;
  await expectCode(fns.cancelAccountDeletion(asUser('dis')), 'permission-denied', 'ACCOUNT_DISABLED');
  assert.equal(world.get('users/dis').status, 'deletion_pending');
});

// 1 Jan 2027: deleting an account removes its own block/mute lists (with the user record) and takes
// it off everyone else's block and mute lists.
test('account deletion removes block and mute lists, in both directions', async () => {
  addUser("gone"); addUser("a"); addUser("b");
  Object.assign(world.get("users/gone"), { blocked: ["a"], muted: ["b"], status: "deletion_pending", deleteAfter: Date.now() - 1000 });
  Object.assign(world.get("users/a"), { blocked: ["gone", "b"], muted: ["gone"] });
  Object.assign(world.get("users/b"), { muted: ["gone"] });
  await fns.dailyCleanup({});
  assert.equal(world.get("users/gone"), undefined);                 // their own lists went with the record
  assert.deepEqual(world.get("users/a").blocked, ["b"]);             // other entries are kept
  assert.deepEqual(world.get("users/a").muted, []);
  assert.deepEqual(world.get("users/b").muted, []);
  const list = await fns.getMyBlockList(asUser("a"));
  assert.ok(!list.people.some(p => p.userId === "gone"));
});
