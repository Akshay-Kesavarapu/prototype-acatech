// Tests for "post on behalf of" (owner decision, 20 Dec 2026): a post for someone else has no
// Apply option and carries their contact (optional name, Indian mobile number).
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");

beforeEach(async () => {
  world.reset(); world.useTestGroup();
  addUser("poster");
  addUser("seeker");
  await fns.ensureMyWallet(asUser("poster"));
});
const post = data => fns.createJob(asUser("poster", { data: { groupId: "g0", title: "Java trainer", spotsTotal: 3, ...data } }));

test("an on-behalf post stores the contact, has no spots, costs 1 coin like any post", async () => {
  const { job, coins } = await post({ onBehalf: { name: "  Ravi   Kumar ", phone: "+91 98765-43210" } });
  assert.deepEqual(job.onBehalf, { name: "Ravi Kumar", phone: "+919876543210" });
  assert.equal(job.spotsTotal, 0);
  assert.equal(coins, 29);
  // Name is optional; 0 and 91 prefixes are accepted.
  assert.deepEqual((await post({ onBehalf: { phone: "09876543210" }, requestId: "req-onbehalf-2" })).job.onBehalf,
    { name: "", phone: "+919876543210" });
  assert.equal((await post({ onBehalf: { phone: "919876543210" }, requestId: "req-onbehalf-3" })).job.onBehalf.phone, "+919876543210");
  // A normal post has none.
  assert.equal((await post({ requestId: "req-normal-0001" })).job.onBehalf, null);
});

test("bad phone numbers and names are refused", async () => {
  await expectCode(post({ onBehalf: { phone: "12345" } }), "invalid-argument", "BAD_PHONE");
  await expectCode(post({ onBehalf: { phone: "5876543210" } }), "invalid-argument", "BAD_PHONE");   // must start 6-9
  await expectCode(post({ onBehalf: { phone: "+4420794601234" } }), "invalid-argument", "BAD_PHONE");
  await expectCode(post({ onBehalf: { name: "R", phone: "9876543210" } }), "invalid-argument");
  await expectCode(post({ onBehalf: { name: "chat.whatsapp.com/abc", phone: "9876543210" } }), "invalid-argument", "INVITE_LINK");
  await expectCode(post({ onBehalf: "9876543210" }), "invalid-argument");
});

test("nobody can apply to an on-behalf post", async () => {
  const { job } = await post({ onBehalf: { phone: "9876543210" } });
  world.seed("driveFiles/seeker/files/f1", { name: "cv.pdf", ownerId: "seeker" });
  await expectCode(fns.createJobApplication(asUser("seeker", { data: { jobId: job.id, fileId: "f1" } })), "failed-precondition", "NO_APPLY");
});

test("the same post ID in another group is refused, never returned from the first group", async () => {
  addUser("a1", { role: "admin" });
  const { group: gA } = await fns.createGroup(asUser("a1", { role: "admin", data: { name: "Group A", type: "technical" } }));
  const { group: gB } = await fns.createGroup(asUser("a1", { role: "admin", data: { name: "Group B", type: "technical" } }));
  await fns.joinGroup(asUser("poster", { data: { groupId: gA.id } }));
  await fns.joinGroup(asUser("poster", { data: { groupId: gB.id } }));
  const first = await post({ groupId: gA.id, requestId: "req-same-0001" });
  assert.equal(first.job.groupId, gA.id);
  // A retry in the same group returns the same post (no duplicate).
  assert.equal((await post({ groupId: gA.id, requestId: "req-same-0001" })).duplicate, true);
  await expectCode(post({ groupId: gB.id, requestId: "req-same-0001" }), "failed-precondition", "OTHER_GROUP");
  assert.equal((await post({ groupId: gB.id, requestId: "req-other-0001" })).job.groupId, gB.id);
});
