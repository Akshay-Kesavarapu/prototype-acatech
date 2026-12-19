// Tests for the daily clean-up (owner decisions, 19 Dec 2026): warn 3 days before a quiet job
// is removed, remove after 60 quiet days, delete read-only chats after 5 days (not reported
// ones), delete removed jobs 5 days after removal, delete trainings 2 days after the last
// session (keeping a "Completed" record), delete job attachments no live job uses.
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser } = require("./fakes");

const fns = loadFolder("functions-groups");
const DAY = 24 * 60 * 60 * 1000;
const run = () => fns.dailyCleanup({});
const notes = uid => world.list(`notifications/${uid}/items`).map(n => n.data);

beforeEach(() => {
  world.reset();
  ["p1", "a1", "a2", "a3", "l1"].forEach(uid => addUser(uid));
});

function seedJob(id, fields = {}) {
  world.seed(`jobs/${id}`, {
    id, posterId: "p1", groupId: null, title: `Job ${id}`, closed: false, removed: false,
    attachment: null, lastActivity: Date.now(), createdAt: Date.now(), ...fields
  });
}
function seedApplication(jobId, applicantId, fields = {}) {
  world.seed(`jobs/${jobId}/applications/${applicantId}`, {
    jobId, applicantId, posterId: "p1", status: "applied", ...fields
  });
  world.seed(`jobs/${jobId}/threads/${applicantId}`, { jobId, applicantId });
  world.seed(`jobs/${jobId}/threads/${applicantId}/messages/m1`, { senderId: applicantId, text: "hi", sentAt: 1 });
}

test("a quiet job is warned first, removed only 3 days after the warning, and everyone is told", async () => {
  seedJob("j1", { lastActivity: Date.now() - 100 * DAY });       // already very old: still warned first
  seedApplication("j1", "a1");
  seedApplication("j1", "a2", { status: "rejected" });
  seedApplication("j1", "a3", { status: "withdrawn" });

  let summary = await run();
  assert.equal(summary.warned, 1);
  assert.equal(world.get("jobs/j1").removed, false);
  assert.match(notes("p1").find(n => n.type === "job_quiet_warning").message, /removed in 3 days. Repost it to keep it/);

  summary = await run();                                          // the next day: no second warning, not removed yet
  assert.equal(summary.warned, 0);
  assert.equal(summary.jobsRemoved, 0);
  assert.equal(notes("p1").filter(n => n.type === "job_quiet_warning").length, 1);

  world.get("jobs/j1").quietWarnedAt = Date.now() - 3 * DAY;
  summary = await run();
  assert.equal(summary.jobsRemoved, 1);
  const job = world.get("jobs/j1");
  assert.equal(job.removed, true);
  assert.equal(job.removedBy, "system");
  assert.match(notes("p1").find(n => n.type === "job_removed").message, /after 60 days without activity/);
  assert.match(notes("a1").find(n => n.type === "job_removed").message, /deleted in 5 days/);
  assert.ok(!notes("a2").some(n => n.type === "job_removed"));  // rejected: no longer connected to the job
  assert.ok(!notes("a3").some(n => n.type === "job_removed"));  // withdrew themselves
  assert.ok(world.get("jobs/j1/applications/a1").chatDeleteAfter > Date.now());
});

test("activity after the warning (a repost) keeps the job; young jobs are left alone", async () => {
  seedJob("j1", { lastActivity: Date.now() - 58 * DAY });
  seedJob("j2", { lastActivity: Date.now() - 10 * DAY });
  await run();
  assert.ok(world.get("jobs/j1").quietWarnedAt);
  assert.equal(world.get("jobs/j2").quietWarnedAt, undefined);
  // Reposted: activity is now newer than the warning.
  Object.assign(world.get("jobs/j1"), { lastActivity: Date.now(), quietWarnedAt: Date.now() - 4 * DAY });
  const summary = await run();
  assert.equal(summary.jobsRemoved, 0);
  assert.equal(world.get("jobs/j1").removed, false);
});

test("read-only chats are deleted after 5 days, except reported ones and chats that are open again", async () => {
  seedJob("j1");
  seedApplication("j1", "a1", { status: "rejected", chatReadOnlyAt: Date.now() - 6 * DAY, chatDeleteAfter: Date.now() - DAY });
  seedApplication("j1", "a2", { status: "rejected", chatDeleteAfter: Date.now() - DAY, openReports: 1 });
  seedApplication("j1", "a3", { status: "applied", chatDeleteAfter: Date.now() - DAY }); // job reopened
  seedApplication("j1", "l1", { status: "rejected", chatDeleteAfter: Date.now() + DAY }); // not yet

  const summary = await run();
  assert.equal(summary.chatsDeleted, 1);
  assert.equal(world.get("jobs/j1/threads/a1/messages/m1"), undefined);
  assert.equal(world.get("jobs/j1/threads/a1"), undefined);
  assert.ok(world.get("jobs/j1/applications/a1").chatDeletedAt);
  assert.equal(world.get("jobs/j1/applications/a1").chatDeleteAfter, null);
  assert.ok(world.get("jobs/j1/threads/a2/messages/m1"));
  assert.ok(world.get("jobs/j1/threads/a3/messages/m1"));
  assert.ok(world.get("jobs/j1/threads/l1/messages/m1"));
  // The deleted chat shows as deleted.
  const opened = await fns.getJobMessages(asUser("a1", { data: { jobId: "j1", applicantId: "a1" } }));
  assert.equal(opened.chat.reason, "deleted");
  assert.equal(opened.messages.length, 0);
});

test("removed jobs are deleted with their applications and chats 5 days after removal, unless reported", async () => {
  seedJob("j1", { removed: true, removedAt: Date.now() - 6 * DAY, attachment: { path: "jobFiles/p1/req-1" } });
  seedApplication("j1", "a1", { status: "applied" });
  world.files["jobFiles/p1/req-1"] = { size: 10, timeCreated: new Date().toISOString() };
  seedJob("j2", { removed: true, removedAt: Date.now() - 6 * DAY });
  world.seed("reports/r1", { jobId: "j2", status: "open" });
  seedJob("j3", { removed: true, removedAt: Date.now() - 4 * DAY });

  const summary = await run();
  assert.equal(summary.jobsDeleted, 1);
  assert.equal(world.get("jobs/j1"), undefined);
  assert.equal(world.get("jobs/j1/applications/a1"), undefined);
  assert.equal(world.get("jobs/j1/threads/a1/messages/m1"), undefined);
  assert.equal(world.files["jobFiles/p1/req-1"], undefined);
  assert.ok(world.get("jobs/j2"));
  assert.ok(world.get("jobs/j3"));
});

test("trainings are deleted 2 days after the last session; joiners keep a Completed record", async () => {
  const ended = Date.now() - 3 * DAY;
  world.seed("trainings/t1", {
    id: "t1", title: "Spring Boot", trainer: { name: "Tara" }, startDate: "2026-11-01", endDate: "2026-11-15",
    startTime: "19:00", endTime: "21:00", startAt: ended - 14 * DAY, endAt: ended, status: "published"
  });
  world.seed("trainings/t1/enrollments/l1", { uid: "l1", trainingId: "t1", status: "joined" });
  world.seed("trainings/t1/private/link", { link: "https://meet.example.com/x" });
  world.seed("trainings/t2", { id: "t2", title: "Paid one", endAt: ended, status: "published" });
  world.seed("trainings/t2/payments/p1", { amount: 100 });
  world.seed("trainings/t3", { id: "t3", title: "Just ended", endAt: Date.now() - DAY, status: "published" });

  const summary = await run();
  assert.equal(summary.trainingsDeleted, 1);
  assert.equal(summary.trainingsKept, 1);
  assert.equal(world.get("trainings/t1"), undefined);
  assert.equal(world.get("trainings/t1/enrollments/l1"), undefined);
  assert.equal(world.get("trainings/t1/private/link"), undefined);
  assert.ok(world.get("trainings/t2"));
  assert.ok(world.get("trainings/t3"));
  const mine = await fns.getMyLearning(asUser("l1"));
  assert.equal(mine.items.length, 0);
  assert.equal(mine.completed.length, 1);
  assert.deepEqual(
    { title: mine.completed[0].title, trainerName: mine.completed[0].trainerName, endDate: mine.completed[0].endDate },
    { title: "Spring Boot", trainerName: "Tara", endDate: "2026-11-15" }
  );
});

test("job attachments no live job uses are deleted after a day; the audit log gets a summary", async () => {
  const old = new Date(Date.now() - 2 * DAY).toISOString();
  world.files["jobFiles/p1/req-orphan"] = { size: 10, timeCreated: old };
  world.files["jobFiles/p1/req-used"] = { size: 10, timeCreated: old };
  world.files["jobFiles/p1/req-new"] = { size: 10, timeCreated: new Date().toISOString() };
  seedJob("p1_req-used", { attachment: { path: "jobFiles/p1/req-used" } });

  const summary = await run();
  assert.equal(summary.filesDeleted, 1);
  assert.equal(world.files["jobFiles/p1/req-orphan"], undefined);
  assert.ok(world.files["jobFiles/p1/req-used"]);
  assert.ok(world.files["jobFiles/p1/req-new"]);
  const audit = world.list("auditLog").find(e => e.data.action === "dailyCleanup");
  assert.equal(audit.data.detail.filesDeleted, 1);
  assert.equal(audit.data.detail.failed, "");
});
