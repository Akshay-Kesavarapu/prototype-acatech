// Tests for joining and leaving groups (owner decision: join a group to read and post in it;
// staff see every group without joining).
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, anonymous, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");

beforeEach(() => {
  world.reset();
  world.seed("groups/g1", { name: "Java", type: "technical", createdAt: 1, updatedAt: 1 });
  world.seed("groups/g2", { name: "Design", type: "non-technical", createdAt: 2, updatedAt: 2 });
  world.seed("jobs/j1", { id: "j1", title: "Spring", groupId: "g1", removed: false, closed: false,
    posterId: "p9", createdAt: 5, updatedAt: 5 });
});

test("join and leave: signed-out and unknown groups are refused", async () => {
  addUser("u1");
  await expectCode(fns.joinGroup(anonymous({ groupId: "g1" })), "unauthenticated");
  await expectCode(fns.joinGroup(asUser("u1", { data: { groupId: "nope" } })), "not-found");
  await expectCode(fns.joinGroup(asUser("u1", { data: { groupId: "../x" } })), "invalid-argument");
});

test("a user must join before reading a group's posts or posting in it", async () => {
  addUser("u1");
  await fns.ensureMyWallet(asUser("u1"));
  await expectCode(fns.getGroupJobs(asUser("u1", { data: { groupId: "g1" } })),
    "permission-denied", "JOIN_REQUIRED");
  await expectCode(fns.createJob(asUser("u1", { data: { title: "Python", groupId: "g1" } })),
    "permission-denied", "JOIN_REQUIRED");
  // Nothing was charged for the refused post.
  assert.equal(world.get("wallets/u1").coins, 30);

  const joined = await fns.joinGroup(asUser("u1", { data: { groupId: "g1" } }));
  assert.equal(joined.memberCount, 1);
  const { jobs } = await fns.getGroupJobs(asUser("u1", { data: { groupId: "g1" } }));
  assert.deepEqual(jobs.map(j => j.id), ["j1"]);
  await fns.createJob(asUser("u1", { data: { title: "Python", groupId: "g1" } }));
  // A job with no group needs no membership.
  await fns.createJob(asUser("u1", { data: { title: "Freelance" } }));
});

test("joining twice counts once; leaving takes the member off and is safe to repeat", async () => {
  addUser("u1");
  addUser("u2");
  await fns.joinGroup(asUser("u1", { data: { groupId: "g1" } }));
  await fns.joinGroup(asUser("u1", { data: { groupId: "g1" } }));
  await fns.joinGroup(asUser("u2", { data: { groupId: "g1" } }));
  assert.equal(world.get("groups/g1").memberCount, 2);
  assert.deepEqual(world.get("users/u1").joinedGroups, ["g1"]);

  await fns.leaveGroup(asUser("u1", { data: { groupId: "g1" } }));
  await fns.leaveGroup(asUser("u1", { data: { groupId: "g1" } }));
  assert.equal(world.get("groups/g1").memberCount, 1);
  assert.deepEqual(world.get("users/u1").joinedGroups, []);
  await expectCode(fns.getGroupJobs(asUser("u1", { data: { groupId: "g1" } })),
    "permission-denied", "JOIN_REQUIRED");
});

test("the groups list marks joined groups and shows member counts", async () => {
  addUser("u1");
  await fns.joinGroup(asUser("u1", { data: { groupId: "g2" } }));
  const res = await fns.getGroups(asUser("u1"));
  const byId = Object.fromEntries(res.groups.map(g => [g.id, g]));
  assert.equal(byId.g1.joined, false);
  assert.equal(byId.g2.joined, true);
  assert.equal(byId.g2.memberCount, 1);
  assert.equal(res.seesAllGroups, false);
});

test("staff see and post in every group without joining, and cannot join", async () => {
  addUser("a1", { role: "admin" });
  const admin = data => asUser("a1", { role: "admin", data });
  const res = await fns.getGroups(admin({}));
  assert.ok(res.groups.every(g => g.joined));
  assert.equal(res.seesAllGroups, true);
  assert.equal((await fns.getGroupJobs(admin({ groupId: "g1" }))).jobs.length, 1);
  await fns.createJob(admin({ title: "Staff post", groupId: "g2" }));
  await expectCode(fns.joinGroup(admin({ groupId: "g1" })), "failed-precondition");
});

test("leaving keeps the user's own jobs in that group", async () => {
  addUser("u1");
  await fns.ensureMyWallet(asUser("u1"));
  await fns.joinGroup(asUser("u1", { data: { groupId: "g1" } }));
  await fns.createJob(asUser("u1", { data: { title: "Mine", groupId: "g1" } }));
  await fns.leaveGroup(asUser("u1", { data: { groupId: "g1" } }));
  const { jobs } = await fns.getMyJobs(asUser("u1"));
  assert.deepEqual(jobs.map(j => j.title), ["Mine"]);
});
