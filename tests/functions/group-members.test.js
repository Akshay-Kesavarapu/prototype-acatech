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
    posterId: "p9", createdAt: Date.now() - 5, updatedAt: Date.now() - 5 });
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
  // Every job needs a group now (owner rule, 1 Jan 2027), and the poster must be a member.
  await expectCode(fns.createJob(asUser("u1", { data: { title: "Freelance" } })), "invalid-argument", "GROUP_REQUIRED");
  world.seed("groups/g9", { name: "Other", createdAt: 1 });
  await expectCode(fns.createJob(asUser("u1", { data: { title: "Freelance", groupId: "g9" } })), "permission-denied", "JOIN_REQUIRED");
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

// ── Group info (description, icon) ─────────────────────────────────────────

test("createGroup takes an optional description; the list shows description, icon, date", async () => {
  addUser("a1", { role: "admin" });
  const admin = data => asUser("a1", { role: "admin", data });
  const { group } = await fns.createGroup(admin({ name: "Cloud", type: "technical", description: "AWS and Azure trainers" }));
  addUser("u1");
  const { groups } = await fns.getGroups(asUser("u1"));
  const cloud = groups.find(g => g.id === group.id);
  assert.equal(cloud.description, "AWS and Azure trainers");
  assert.equal(cloud.iconUrl, "");
  assert.ok(cloud.createdAt > 0);
  await expectCode(fns.createGroup(admin({ name: "Long", type: "technical", description: "x".repeat(501) })),
    "invalid-argument");
  await expectCode(fns.createGroup(admin({ name: "Spam", type: "technical", description: "join t.me/abc" })),
    "invalid-argument", "INVITE_LINK");
});

test("updateGroupInfo: staff only; description and icon are checked; old icon deleted; audited", async () => {
  addUser("a1", { role: "admin" });
  addUser("u1");
  const admin = data => fns.updateGroupInfo(asUser("a1", { role: "admin", data }));
  await expectCode(fns.updateGroupInfo(asUser("u1", { data: { groupId: "g1", description: "hi" } })),
    "permission-denied");

  await admin({ groupId: "g1", description: "Java and Spring trainers" });
  assert.equal(world.get("groups/g1").description, "Java and Spring trainers");

  await expectCode(admin({ groupId: "g1", iconFileName: "missing" }), "not-found");

  world.files["groupIcons/g1/big"] = { size: String(2 * 1024 * 1024), contentType: "image/png", metadata: {} };
  await expectCode(admin({ groupId: "g1", iconFileName: "big" }), "invalid-argument");
  assert.equal(world.files["groupIcons/g1/big"], undefined);          // rejected upload deleted

  world.files["groupIcons/g1/one"] = { size: "5000", contentType: "image/png", metadata: {} };
  const first = await admin({ groupId: "g1", iconFileName: "one" });
  assert.match(first.group.iconUrl, /groupIcons%2Fg1%2Fone\?alt=media&token=/);

  world.files["groupIcons/g1/two"] = { size: "5000", contentType: "image/jpeg", metadata: {} };
  await admin({ groupId: "g1", iconFileName: "two" });
  assert.equal(world.files["groupIcons/g1/one"], undefined);          // old icon removed
  assert.equal(world.get("groups/g1").iconPath, "groupIcons/g1/two");

  await admin({ groupId: "g1", removeIcon: true });
  assert.equal(world.get("groups/g1").iconUrl, "");
  await expectCode(admin({ groupId: "g1" }), "invalid-argument");
  await expectCode(admin({ groupId: "nope", description: "x" }), "not-found");
  assert.ok(world.list("auditLog").some(e => e.data.action === "updateGroupInfo"));
});
