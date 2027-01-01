// Tests for the "groups" codebase: groups, wallet, jobs, resumes, applications.
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, anonymous, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");

beforeEach(() => { world.reset(); world.useTestGroup(); });

const goodJob = { title: "Python trainer", groupId: "g0", skills: ["python"], spotsTotal: 2 };

// ── Caller checks (apply to every function) ─────────────────────────────────

test("every user function refuses signed-out callers", async () => {
  for (const name of ["ensureMyWallet", "getMyWallet", "createJob",
    "saveDriveFileMetadata", "createJobApplication"]) {
    await expectCode(fns[name](anonymous({})), "unauthenticated");
  }
});

test("every user function refuses an unverified email", async () => {
  addUser("u1", { verified: false });
  for (const name of ["ensureMyWallet", "getMyWallet", "createJob",
    "saveDriveFileMetadata", "createJobApplication"]) {
    await expectCode(fns[name](asUser("u1", { verified: false, data: {} })),
      "failed-precondition", "EMAIL_NOT_VERIFIED");
  }
});

test("a person with no profile record is refused (sign in again to create it)", async () => {
  await expectCode(fns.ensureMyWallet(asUser("ghost")), "failed-precondition", "PROFILE_MISSING");
});

test("a disabled account is refused", async () => {
  addUser("u1", { status: "disabled" });
  await expectCode(fns.ensureMyWallet(asUser("u1")), "permission-denied", "ACCOUNT_DISABLED");
});

// ── Wallet ──────────────────────────────────────────────────────────────────

test("welcome bonus is 30 coins and is given only once", async () => {
  addUser("u1");
  assert.equal((await fns.ensureMyWallet(asUser("u1"))).coins, 30);
  assert.equal((await fns.ensureMyWallet(asUser("u1"))).coins, 30);
  assert.equal(world.get("wallets/u1").coins, 30);
  assert.equal(world.list("wallets/u1/ledger").length, 1);
  assert.equal(world.list("wallets/u1/ledger")[0].data.type, "welcome");
});

// ── Groups ──────────────────────────────────────────────────────────────────

test("createGroup: a normal user is refused", async () => {
  addUser("u1");
  await expectCode(fns.createGroup(asUser("u1", { data: { name: "Java", type: "technical" } })),
    "permission-denied");
});

test("createGroup: a token that still says admin does not help a demoted person", async () => {
  addUser("boss", { role: "user" });       // live account says user
  await expectCode(
    fns.createGroup(asUser("boss", { role: "admin", data: { name: "Java", type: "technical" } })),
    "permission-denied");
});

test("createGroup: a disabled admin and a signed-out-everywhere admin are refused", async () => {
  addUser("a1", { role: "admin" });
  world.authUsers.get("a1").disabled = true;
  await expectCode(fns.createGroup(asUser("a1", { role: "admin", data: { name: "Java", type: "technical" } })),
    "permission-denied", "ACCOUNT_DISABLED");

  addUser("a2", { role: "admin" });
  world.authUsers.get("a2").tokensValidAfterTime = new Date(Date.now() + 60000).toUTCString();
  await expectCode(fns.createGroup(asUser("a2", { role: "admin", data: { name: "Java", type: "technical" } })),
    "unauthenticated", "SESSION_REVOKED");
});

test("createGroup: staff create a group, the audit entry is written, duplicates are blocked", async () => {
  addUser("a1", { role: "admin" });
  const result = await fns.createGroup(asUser("a1", { role: "admin", data: { name: "  Java   Trainers ", type: "technical" } }));
  assert.equal(result.group.name, "Java Trainers");
  assert.equal(world.list("groups").length, 2);   // plus the test group g0

  const audit = world.list("auditLog");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].data.action, "createGroup");
  assert.equal(audit[0].data.actorUid, "a1");

  await expectCode(
    fns.createGroup(asUser("a1", { role: "admin", data: { name: "java trainers", type: "technical" } })),
    "already-exists");
  assert.equal(world.list("groups").length, 2);   // still just the new group plus g0
});

test("createGroup: bad names and types are refused", async () => {
  addUser("a1", { role: "admin" });
  await expectCode(fns.createGroup(asUser("a1", { role: "admin", data: { name: "x", type: "technical" } })), "invalid-argument");
  await expectCode(fns.createGroup(asUser("a1", { role: "admin", data: { name: "Fine name", type: "other" } })), "invalid-argument");
});

// ── Jobs ────────────────────────────────────────────────────────────────────

async function funded(uid) {
  addUser(uid);
  await fns.ensureMyWallet(asUser(uid));
}

test("createJob: costs 1 coin, writes a ledger entry and stores milliseconds", async () => {
  await funded("p1");
  const result = await fns.createJob(asUser("p1", { data: goodJob }));
  assert.equal(result.coins, 29);
  assert.equal(world.get("wallets/p1").coins, 29);
  const job = world.get(`jobs/${result.job.id}`);
  assert.equal(job.posterId, "p1");
  assert.equal(typeof job.lastActivity, "number");
  assert.equal(job.applicantCount, 0);
  assert.equal(job.removed, false);
  const spend = world.list("wallets/p1/ledger").find(e => e.data.type === "spend");
  assert.equal(spend.data.amount, -1);
  assert.equal(spend.data.jobId, result.job.id);
});

test("createJob: refused with no coins, and no job is saved", async () => {
  await funded("p1");
  world.get("wallets/p1").coins = 0;
  await expectCode(fns.createJob(asUser("p1", { data: goodJob })), "failed-precondition");
  assert.equal(world.list("jobs").length, 0);
});

test("staff post jobs for free, have no wallet and see no coins", async () => {
  for (const [uid, role] of [["a1", "admin"], ["s1", "super-admin"]]) {
    addUser(uid, { role });
    const wallet = await fns.ensureMyWallet(asUser(uid, { role }));
    assert.equal(wallet.unlimited, true);
    assert.equal(wallet.coins, null);
    assert.equal(world.get(`wallets/${uid}`), undefined);

    const result = await fns.createJob(asUser(uid, { role, data: goodJob }));
    assert.equal(world.get(`jobs/${result.job.id}`).posterId, uid);
    assert.equal(result.coins, null);
    assert.equal((await fns.getMyWallet(asUser(uid, { role }))).unlimited, true);
  }
  assert.equal(world.list("wallets").length, 0);
});

test("a freshly made admin whose token still says user also posts free", async () => {
  addUser("a2", { role: "admin" });
  const result = await fns.createJob(asUser("a2", { data: goodJob }));
  assert.equal(result.coins, null);
});

test("grantCoins refuses staff accounts", async () => {
  addUser("a1", { role: "admin" });
  addUser("s1", { role: "super-admin" });
  await expectCode(fns.grantCoins(asUser("s1", { role: "super-admin", data: grant({ targetUid: "a1" }) })), "failed-precondition");
});

test("createJob: input checks", async () => {
  await funded("p1");
  await expectCode(fns.createJob(asUser("p1", { data: { groupId: "g0", ...goodJob, title: "" } })), "invalid-argument");
  await expectCode(fns.createJob(asUser("p1", { data: { groupId: "g0", ...goodJob, title: "x".repeat(121) } })), "invalid-argument");
  await expectCode(fns.createJob(asUser("p1", { data: { groupId: "g0", ...goodJob, spotsTotal: "12abc" } })), "invalid-argument");
  await expectCode(fns.createJob(asUser("p1", { data: { groupId: "g0", ...goodJob, spotsTotal: 10001 } })), "invalid-argument");
  await expectCode(fns.createJob(asUser("p1", { data: { ...goodJob, groupId: "nope" } })), "not-found");
  const ok = await fns.createJob(asUser("p1", { data: { groupId: "g0", ...goodJob, spotsTotal: "5", skills: ["y".repeat(100)] } }));
  assert.equal(ok.job.spotsTotal, 5);
  assert.equal(ok.job.skills[0].length, 40);
});

test("getPublicJobs: removed and closed jobs are hidden; 10 per page with a cursor", async () => {
  addUser("u1", { role: "admin" });
  for (let i = 1; i <= 45; i++) {
    world.seed(`jobs/j${i}`, {
      id: `j${i}`, title: `Job ${i}`, createdAt: Date.now() - 10000 + i, updatedAt: Date.now() - 10000 + i,
      removed: i === 45, closed: i === 44
    });
  }
  const page1 = await fns.getPublicJobs(asUser("u1", { role: "admin" }));
  assert.equal(page1.jobs.length, 10);
  assert.equal(page1.jobs[0].id, "j43");
  assert.deepEqual(page1.nextCursor, { at: page1.jobs[9].createdAt, id: page1.jobs[9].id });

  const page2 = await fns.getPublicJobs(asUser("u1", { role: "admin", data: { cursor: page1.nextCursor } }));
  assert.deepEqual(page2.jobs.map(j => j.id), Array.from({ length: 10 }, (_, k) => `j${33 - k}`));

  const page3 = await fns.getPublicJobs(asUser("u1", { role: "admin", data: { cursor: page2.nextCursor } }));
  assert.deepEqual(page3.jobs.map(j => j.id), Array.from({ length: 10 }, (_, k) => `j${23 - k}`));
  const page4 = await fns.getPublicJobs(asUser('u1', { role: 'admin', data: { cursor: page3.nextCursor } }));
  const page5 = await fns.getPublicJobs(asUser('u1', { role: 'admin', data: { cursor: page4.nextCursor } }));
  assert.deepEqual(page5.jobs.map(j => j.id), ['j3', 'j2', 'j1']);
  assert.equal(page5.nextCursor, null);
});

// ── Coins ───────────────────────────────────────────────────────────────────

const grant = (over = {}) => ({ targetUid: "u1", amount: 10, reason: "Contest prize", requestId: "req-12345678", ...over });

test("grantCoins: only a live super-admin, never to yourself", async () => {
  addUser("u1"); await fns.ensureMyWallet(asUser("u1"));
  addUser("a1", { role: "admin" });
  await expectCode(fns.grantCoins(asUser("a1", { role: "admin", data: grant() })), "permission-denied");
  addUser("s1", { role: "super-admin" });
  await expectCode(fns.grantCoins(asUser("s1", { role: "super-admin", data: grant({ targetUid: "s1" }) })), "invalid-argument");
  addUser("fake", { role: "user" });      // token claims super-admin, live account does not
  await expectCode(fns.grantCoins(asUser("fake", { role: "super-admin", data: grant() })), "permission-denied");
});

test("grantCoins: pays once, even when the same request is sent twice", async () => {
  addUser("u1"); await fns.ensureMyWallet(asUser("u1"));
  addUser("s1", { role: "super-admin" });
  const call = () => fns.grantCoins(asUser("s1", { role: "super-admin", data: grant() }));
  const first = await call();
  const second = await call();
  assert.equal(first.coins, 40);
  assert.equal(second.coins, 40);
  assert.equal(second.duplicate, true);
  assert.equal(world.get("wallets/u1").coins, 40);
  assert.equal(world.list("wallets/u1/ledger").filter(e => e.data.type === "grant").length, 1);
  const audit = world.list("auditLog").filter(e => e.data.action === "grantCoins");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].data.detail.amount, 10);
});

test("grantCoins: the same request ID cannot be reused for a different grant", async () => {
  addUser("u1"); await fns.ensureMyWallet(asUser("u1"));
  addUser("s1", { role: "super-admin" });
  await fns.grantCoins(asUser("s1", { role: "super-admin", data: grant() }));
  await expectCode(fns.grantCoins(asUser("s1", { role: "super-admin", data: grant({ amount: 99 }) })), "already-exists");
});

test("grantCoins: needs a request ID, a reason, a valid amount and an active target", async () => {
  addUser("u1"); addUser("off", { status: "disabled" });
  addUser("s1", { role: "super-admin" });
  const as = data => asUser("s1", { role: "super-admin", data });
  await expectCode(fns.grantCoins(as(grant({ requestId: "" }))), "invalid-argument");
  await expectCode(fns.grantCoins(as(grant({ reason: "" }))), "invalid-argument");
  await expectCode(fns.grantCoins(as(grant({ amount: 0 }))), "invalid-argument");
  await expectCode(fns.grantCoins(as(grant({ amount: 10001 }))), "invalid-argument");
  await expectCode(fns.grantCoins(as(grant({ targetUid: "missing" }))), "not-found");
  await expectCode(fns.grantCoins(as(grant({ targetUid: "off" }))), "failed-precondition");
});

test("grantCoins: a person with no wallet yet gets the welcome bonus plus the grant", async () => {
  addUser("u1");
  addUser("s1", { role: "super-admin" });
  const result = await fns.grantCoins(asUser("s1", { role: "super-admin", data: grant() }));
  assert.equal(result.coins, 40);
  assert.equal(world.list("wallets/u1/ledger").length, 2);
});

// ── Resumes ─────────────────────────────────────────────────────────────────

function putFile(uid, fileId, over = {}) {
  world.files[`drive/${uid}/${fileId}`] = {
    size: "1000",
    contentType: "application/pdf",
    metadata: { ownerUid: uid, fileId },
    ...over
  };
}
const register = (uid, over = {}) =>
  fns.saveDriveFileMetadata(asUser(uid, { data: { fileId: "f1", name: "cv.pdf", size: 1000, ...over } }));

test("saveDriveFileMetadata: matching retries reuse the registered file", async () => {
  addUser("u1"); putFile("u1", "f1");
  const result = await register("u1");
  assert.equal(result.storagePath, "drive/u1/f1");
  assert.equal(world.get("driveFiles/u1/files/f1").contentType, "application/pdf");
  const retry = await register('u1');
  assert.equal(retry.storagePath, result.storagePath);
  assert.equal(world.list('driveFiles/u1/files').length, 1);
  await expectCode(fns.saveDriveFileMetadata(asUser('u1', { data: { fileId: 'f1', name: 'changed.pdf', size: 1000 } })), 'already-exists');
});

test("saveDriveFileMetadata: refuses wrong type, wrong size, wrong owner, missing object", async () => {
  addUser("u1");
  putFile("u1", "f1", { contentType: "application/x-msdownload" });
  await expectCode(register("u1"), "invalid-argument");               // type not allowed
  putFile("u1", "f1", { contentType: "image/png" });
  await expectCode(register("u1"), "invalid-argument");               // type does not match .pdf
  putFile("u1", "f1", { size: "999" });
  await expectCode(register("u1"), "permission-denied");              // size differs
  putFile("u1", "f1", { metadata: { ownerUid: "someoneElse", fileId: "f1" } });
  await expectCode(register("u1"), "permission-denied");              // owner differs
  world.files = {};
  await expectCode(register("u1"), "not-found");                      // nothing uploaded
  await expectCode(register("u1", { name: "cv.exe" }), "invalid-argument");
  await expectCode(register("u1", { fileId: "../x" }), "invalid-argument");
});

// ── Applications ────────────────────────────────────────────────────────────

async function jobAndResume() {
  await funded("poster");
  const { job } = await fns.createJob(asUser("poster", { data: goodJob }));
  addUser("app1"); putFile("app1", "f1");
  await register("app1");
  return job.id;
}
const apply = (uid, jobId, fileId = "f1", role) =>
  fns.createJobApplication(asUser(uid, { role, data: { jobId, fileId } }));

test("createJobApplication: saves an 'applied' application, counts it, notifies the poster", async () => {
  const jobId = await jobAndResume();
  const result = await apply("app1", jobId);
  assert.equal(result.application.status, "applied");
  const saved = world.get(`jobs/${jobId}/applications/app1`);
  assert.equal(saved.applicantId, "app1");
  assert.equal(saved.posterId, "poster");
  const job = world.get(`jobs/${jobId}`);
  assert.equal(job.applicantCount, 1);
  assert.equal(typeof job.lastActivity, "number");
  assert.equal(world.list("notifications/poster/items").length, 1);
});

test("createJobApplication: one per person, not your own job, not a closed job", async () => {
  const jobId = await jobAndResume();
  await apply("app1", jobId);
  await expectCode(apply("app1", jobId), "already-exists");

  putFile("poster", "f9"); world.seed("driveFiles/poster/files/f9", { ownerId: "poster", name: "cv.pdf" });
  await expectCode(apply("poster", jobId, "f9"), "permission-denied");

  world.get(`jobs/${jobId}`).closed = true;
  addUser("app2"); world.seed("driveFiles/app2/files/f1", { ownerId: "app2", name: "cv.pdf" });
  await expectCode(apply("app2", jobId), "failed-precondition");
});

test("createJobApplication: another person's resume is refused", async () => {
  const jobId = await jobAndResume();
  addUser("thief");
  await expectCode(apply("thief", jobId, "f1"), "not-found");        // f1 is app1's, not in thief's drive
});

test("staff cannot apply for jobs or use the resume drive", async () => {
  const jobId = await jobAndResume();
  for (const [uid, role] of [["a1", "admin"], ["s1", "super-admin"]]) {
    addUser(uid, { role });
    world.seed(`driveFiles/${uid}/files/f1`, { ownerId: uid, name: "cv.pdf" });
    await expectCode(apply(uid, jobId, "f1", role), "permission-denied");
    putFile(uid, "f1");
    await expectCode(
      fns.saveDriveFileMetadata(asUser(uid, { role, data: { fileId: "f1", name: "cv.pdf", size: 1000 } })),
      "permission-denied");
  }
  assert.equal(world.get(`jobs/${jobId}`).applicantCount ?? 0, 0);
});

test("a freshly promoted admin (old token still says user) is also refused", async () => {
  const jobId = await jobAndResume();
  addUser("p2", { role: "admin" });
  world.seed("driveFiles/p2/files/f1", { ownerId: "p2", name: "cv.pdf" });
  await expectCode(apply("p2", jobId, "f1", "user"), "permission-denied");
});

test("createJob: the same requestId twice makes one job and charges one coin", async () => {
  addUser("u1");
  await fns.ensureMyWallet(asUser("u1"));
  const send = () => fns.createJob(asUser("u1", { data: { groupId: "g0", title: "Python trainer", requestId: "req-1" } }));
  const first = await send();
  const second = await send();
  assert.equal(second.job.id, first.job.id);
  assert.equal(second.duplicate, true);
  assert.equal(world.list("jobs").length, 1);
  assert.equal(world.get("wallets/u1").coins, 29);
  assert.equal(second.coins, 29);
  // A different post gets its own job.
  await fns.createJob(asUser("u1", { data: { groupId: "g0", title: "Java trainer", requestId: "req-2" } }));
  assert.equal(world.list("jobs").length, 2);
  await expectCode(fns.createJob(asUser("u1", { data: { groupId: "g0", title: "x", requestId: "bad id!" } })), "invalid-argument");
});
