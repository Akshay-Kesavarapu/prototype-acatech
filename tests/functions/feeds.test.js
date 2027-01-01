// Tests for the cached feeds: jobs page, group posts, groups list, my postings.
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser } = require("./fakes");

const fns = loadFolder("functions-groups");
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

beforeEach(() => world.reset());

// Runs fn with Date.now() fixed at "ms".
async function at(ms, fn) {
  const real = Date.now;
  Date.now = () => ms;
  try { return await fn(); } finally { Date.now = real; }
}

function seedJob(id, fields) {
  world.seed(`jobs/${id}`, {
    id, title: id, removed: false, closed: false, groupId: null,
    createdAt: 1000, updatedAt: 1000, ...fields
  });
}

test("jobs feed is reused for 1 minute, then refreshed by reading only changed jobs", async () => {
  addUser("u1", { role: "admin" });
  const t0 = 10 * DAY;
  for (let i = 1; i <= 30; i++) seedJob(`j${i}`, { createdAt: t0 - i * MIN, updatedAt: t0 - i * MIN });

  const first = await at(t0, () => fns.getPublicJobs(asUser("u1", { role: "admin" })));
  assert.equal(first.jobs[0].id, "j1");

  seedJob("new", { createdAt: t0 + MIN, updatedAt: t0 + MIN });

  // Within 1 minute: same answer, and only the feed document is read (the staff check uses Auth).
  world.reads = 0;
  const cached = await at(t0 + 50 * 1000, () => fns.getPublicJobs(asUser("u1", { role: "admin" })));
  assert.equal(cached.jobs[0].id, "j1");
  assert.equal(world.reads, 1);

  // After the minute: the new job shows, and the refresh read just the one changed job.
  world.reads = 0;
  const fresh = await at(t0 + 3 * MIN, () => fns.getPublicJobs(asUser("u1", { role: "admin" })));
  assert.equal(fresh.jobs[0].id, "new");
  assert.equal(world.reads, 2);   // feed document + 1 changed job
});

test("a job closed or removed drops out of the jobs feed at the next refresh", async () => {
  addUser("u1", { role: "admin" });
  const t0 = 10 * DAY;
  for (let i = 1; i <= 5; i++) seedJob(`j${i}`, { createdAt: t0 - i * MIN, updatedAt: t0 - i * MIN });
  await at(t0, () => fns.getPublicJobs(asUser("u1", { role: "admin" })));

  Object.assign(world.get("jobs/j1"), { closed: true, updatedAt: t0 + MIN });
  Object.assign(world.get("jobs/j2"), { removed: true, updatedAt: t0 + MIN });
  const { jobs } = await at(t0 + 3 * MIN, () => fns.getPublicJobs(asUser("u1", { role: "admin" })));
  assert.deepEqual(jobs.map(j => j.id), ["j3", "j4", "j5"]);
});

test("when the feed shrinks below its size and older jobs exist, it is rebuilt in full", async () => {
  addUser("u1", { role: "admin" });
  const t0 = 10 * DAY;
  for (let i = 1; i <= 45; i++) seedJob(`j${i}`, { createdAt: t0 - i * MIN, updatedAt: t0 - i * MIN });
  await at(t0, () => fns.getPublicJobs(asUser("u1", { role: "admin" })));           // feed holds the newest 40

  Object.assign(world.get("jobs/j1"), { removed: true, updatedAt: t0 + MIN });
  await at(t0 + 3 * MIN, () => fns.getPublicJobs(asUser("u1", { role: "admin" })));
  const feed = world.get("feeds/jobs");
  assert.equal(feed.items.length, 40);
  assert.equal(feed.items[39].id, "j41");                        // refilled from older jobs
});

test("group first load: today's posts when there are at least 25", async () => {
  addUser("u1", { joinedGroups: ["g1"] });
  const now = Date.UTC(2026, 11, 18, 12, 0);                     // 17:30 in India
  for (let i = 1; i <= 30; i++) seedJob(`t${i}`, { groupId: "g1", createdAt: now - i * MIN, updatedAt: now - i * MIN });
  for (let i = 1; i <= 10; i++) seedJob(`y${i}`, { groupId: "g1", createdAt: now - DAY - i * MIN, updatedAt: now - DAY });
  seedJob("other", { groupId: "g2", createdAt: now, updatedAt: now });

  const { jobs, nextCursor } = await at(now, () =>
    fns.getGroupJobs(asUser("u1", { data: { groupId: "g1" } })));
  assert.equal(jobs.length, 30);
  assert.ok(jobs.every(j => j.id.startsWith("t")));
  assert.deepEqual(nextCursor, { at: jobs[29].createdAt, id: jobs[29].id });

  const older = await at(now, () =>
    fns.getGroupJobs(asUser("u1", { data: { groupId: "g1", before: nextCursor } })));
  assert.deepEqual(older.jobs.map(j => j.id), Array.from({ length: 10 }, (_, k) => `y${k + 1}`));
  assert.equal(older.nextCursor, null);
});

test('ten-job pages retain timestamp ties across cached and database pages', async () => {
  addUser('u1', { role: 'admin' });
  for (let i = 0; i < 65; i++) seedJob(`same${String(i).padStart(3, '0')}`, { createdAt: Date.now() - 1000 });
  const ids = [];
  let cursor;
  do {
    const page = await fns.getPublicJobs(asUser('u1', { role: 'admin', data: cursor ? { cursor } : {} }));
    assert.ok(page.jobs.length <= 10);
    ids.push(...page.jobs.map(j => j.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(ids.length, 65);
  assert.equal(new Set(ids).size, 65);
});

test("group first load: the newest 25 when today has fewer (yesterday fills in)", async () => {
  addUser("u1", { joinedGroups: ["g1"] });
  const now = Date.UTC(2026, 11, 18, 12, 0);
  for (let i = 1; i <= 3; i++) seedJob(`t${i}`, { groupId: "g1", createdAt: now - i * MIN, updatedAt: now });
  for (let i = 1; i <= 40; i++) seedJob(`o${i}`, { groupId: "g1", createdAt: now - DAY - i * MIN, updatedAt: now - DAY });

  const { jobs, nextCursor } = await at(now, () =>
    fns.getGroupJobs(asUser("u1", { data: { groupId: "g1" } })));
  assert.equal(jobs.length, 25);
  assert.deepEqual(jobs.slice(0, 4).map(j => j.id), ["t1", "t2", "t3", "o1"]);
  assert.ok(nextCursor);
});

test("'today' uses India time: 00:30 IST counts as today, 23:30 IST yesterday does not", async () => {
  addUser("u1", { joinedGroups: ["g1"] });
  const now = Date.UTC(2026, 11, 18, 6, 0);                      // 11:30 IST on 18 Dec
  const todayIst0030 = Date.UTC(2026, 11, 17, 19, 0);            // 00:30 IST 18 Dec
  const yesterdayIst2330 = Date.UTC(2026, 11, 17, 18, 0);        // 23:30 IST 17 Dec
  for (let i = 0; i < 25; i++) seedJob(`a${i}`, { groupId: "g1", createdAt: todayIst0030 + i, updatedAt: now });
  seedJob("late", { groupId: "g1", createdAt: yesterdayIst2330, updatedAt: now });

  const { jobs } = await at(now, () => fns.getGroupJobs(asUser("u1", { data: { groupId: "g1" } })));
  assert.equal(jobs.length, 25);
  assert.ok(!jobs.some(j => j.id === "late"));
});

test("groups list: latest post and post count kept on the group, most recently active first", async () => {
  addUser("a1", { role: "admin" });
  const { group: g1 } = await fns.createGroup(asUser("a1", { role: "admin", data: { name: "Java", type: "technical" } }));
  const { group: g2 } = await fns.createGroup(asUser("a1", { role: "admin", data: { name: "Design", type: "non-technical" } }));

  addUser("p1");
  await fns.ensureMyWallet(asUser("p1"));
  await fns.joinGroup(asUser("p1", { data: { groupId: g1.id } }));
  await fns.joinGroup(asUser("p1", { data: { groupId: g2.id } }));
  const t0 = Date.now();
  await at(t0 + MIN, () => fns.createJob(asUser("p1", { data: { title: "Old post", groupId: g2.id } })));
  const { job } = await at(t0 + 2 * MIN,
    () => fns.createJob(asUser("p1", { data: { title: "Spring trainer", groupId: g1.id } })));

  const { groups } = await at(t0 + 5 * MIN, () => fns.getGroups(asUser("p1")));
  assert.equal(groups[0].id, g1.id);
  assert.equal(groups[0].lastPostTitle, "Spring trainer");
  assert.equal(groups[0].postCount, 1);

  await fns.removeJob(asUser("p1", { data: { jobId: job.id } }));
  assert.equal(world.get(`groups/${g1.id}`).postCount, 0);
});

test("getMyJobs: own jobs only, closed included, removed left out", async () => {
  addUser("p1");
  seedJob("mine1", { posterId: "p1", createdAt: Date.now() - 100 + 3 });
  seedJob("mine2", { posterId: "p1", createdAt: Date.now() - 100 + 2, closed: true });
  seedJob("gone", { posterId: "p1", createdAt: Date.now() - 100 + 1, removed: true });
  seedJob("theirs", { posterId: "p2", createdAt: Date.now() - 100 + 4 });
  const { jobs } = await fns.getMyJobs(asUser("p1"));
  assert.deepEqual(jobs.map(j => j.id), ["mine1", "mine2"]);
});

test("groups list is reused for 2 minutes on the server", async () => {
  addUser("u1");
  const t0 = 10 * DAY;
  world.seed("groups/g1", { name: "Java", type: "technical", createdAt: 1, updatedAt: 1 });
  await at(t0, () => fns.getGroups(asUser("u1")));
  world.seed("groups/g2", { name: "Design", type: "technical", createdAt: 2, updatedAt: t0 + 1000 });
  assert.equal((await at(t0 + 90 * 1000, () => fns.getGroups(asUser("u1")))).groups.length, 1);
  assert.equal((await at(t0 + 3 * MIN, () => fns.getGroups(asUser("u1")))).groups.length, 2);
});

// Owner rule (1 Jan 2027): users read group posts only inside groups they joined.
test("getPublicJobs (every group's jobs) is for staff only", async () => {
  addUser("u1", { joinedGroups: ["g1"] });
  seedJob("j1", { groupId: "g1", createdAt: Date.now() });
  await assert.rejects(fns.getPublicJobs(asUser("u1")), err => err.code === "permission-denied");
});

test("groups list hides the latest post title of groups the user has not joined", async () => {
  addUser("u1", { joinedGroups: ["g1"] });
  world.seed("groups/g1", { name: "Java", createdAt: 1, lastPostAt: 5, lastPostTitle: "Java trainer" });
  world.seed("groups/g2", { name: "SAP", createdAt: 2, lastPostAt: 6, lastPostTitle: "SAP trainer" });
  const { groups } = await fns.getGroups(asUser("u1"));
  const byId = Object.fromEntries(groups.map(g => [g.id, g]));
  assert.equal(byId.g1.lastPostTitle, "Java trainer");
  assert.equal(byId.g2.lastPostTitle, "");
  assert.equal(byId.g2.joined, false);
});

// Owner rule (1 Jan 2027): joining shows the group's whole history, not only posts after joining.
test("a new member can read every post made before they joined, back to the first", async () => {
  addUser("late");
  world.seed("groups/g1", { name: "Java", createdAt: 1, memberCount: 0 });
  const t0 = 30 * DAY;
  for (let i = 1; i <= 60; i++) seedJob(`old${i}`, { groupId: "g1", createdAt: t0 - i * DAY / 4, updatedAt: t0 - i * DAY / 4 });

  await at(t0, () => expectJoinRequired(fns.getGroupJobs(asUser("late", { data: { groupId: "g1" } }))));
  await at(t0 + HOUR_MS, () => fns.joinGroup(asUser("late", { data: { groupId: "g1" } })));

  const ids = [];
  let before;
  do {
    const page = await at(t0 + 2 * HOUR_MS, () => fns.getGroupJobs(asUser("late", { data: before ? { groupId: "g1", before } : { groupId: "g1" } })));
    ids.push(...page.jobs.map(j => j.id));
    before = page.nextCursor;
  } while (before);
  assert.equal(new Set(ids).size, 60);
  assert.ok(ids.includes("old60"));   // the oldest post, made long before joining
});

const HOUR_MS = 60 * MIN;
async function expectJoinRequired(promise) {
  await assert.rejects(promise, err => err.details?.reason === "JOIN_REQUIRED");
}
