// Tests for the poster's real name on posts (owner decision, 20 Dec 2026).
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser } = require("./fakes");

const groups = loadFolder("functions-groups");
const accounts = loadFolder("functions-accounts");

beforeEach(async () => {
  world.reset(); world.useTestGroup();
  addUser("p1");
  world.get("users/p1").displayName = "Priya Sharma";
  await groups.ensureMyWallet(asUser("p1"));
});

test("a post stores the poster's name; a new name is copied onto live posts only", async () => {
  const { job } = await groups.createJob(asUser("p1", { data: { groupId: "g0", title: "Java trainer" } }));
  assert.equal(job.posterName, "Priya Sharma");
  const { job: old } = await groups.createJob(asUser("p1", { data: { groupId: "g0", title: "Old one", requestId: "req-old-00001" } }));
  world.get(`jobs/${old.id}`).removed = true;

  await accounts.syncMyAccount(asUser("p1", { data: { displayName: "Priya S. Rao" } }));
  assert.equal(world.get(`jobs/${job.id}`).posterName, "Priya S. Rao");
  assert.equal(world.get(`jobs/${old.id}`).posterName, "Priya Sharma");   // removed posts are left alone
});

test("no name saved yet: posts say 'HireTrainers user'", async () => {
  delete world.get("users/p1").displayName;
  const { job } = await groups.createJob(asUser("p1", { data: { groupId: "g0", title: "Java trainer" } }));
  assert.equal(job.posterName, "HireTrainers user");
});
