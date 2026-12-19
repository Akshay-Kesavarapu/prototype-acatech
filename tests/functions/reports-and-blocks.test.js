// Tests for block, mute and reports (owner decisions, 19 Dec 2026).
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");

beforeEach(() => world.reset());

let clock = Date.now() + 100000;
async function later(fn) {
  clock += 5000;
  const real = Date.now;
  Date.now = () => clock;
  try { return await fn(); } finally { Date.now = real; }
}

// poster's job, applicant a1 waiting.
async function setup() {
  addUser("poster");
  world.get("users/poster").displayName = "Priya";
  await fns.ensureMyWallet(asUser("poster"));
  const { job } = await fns.createJob(asUser("poster", { data: { title: "Java trainer" } }));
  addUser("a1");
  world.get("users/a1").displayName = "Asha";
  world.files["drive/a1/f1"] = { size: "1000", contentType: "application/pdf", metadata: { ownerUid: "a1", fileId: "f1" } };
  world.seed("driveFiles/a1/files/f1", { ownerId: "a1", name: "cv.pdf" });
  await fns.createJobApplication(asUser("a1", { data: { jobId: job.id, fileId: "f1" } }));
  return job.id;
}
const send = (uid, jobId, text) => later(() =>
  fns.sendJobMessage(asUser(uid, { data: { jobId, applicantId: "a1", text } })));
const chatOf = (uid, jobId) => fns.getJobMessages(asUser(uid, { data: { jobId, applicantId: "a1" } }));
const staff = (data, role = "admin") => asUser("s1", { role, data });

// ── Block ───────────────────────────────────────────────────────────────────

test("block closes the chat both ways; the blocked person only sees 'closed'; unblock reopens", async () => {
  const jobId = await setup();
  await fns.setBlocked(asUser("poster", { data: { userId: "a1", blocked: true } }));

  await expectCode(send("a1", jobId, "hi"), "failed-precondition", "closed");
  await expectCode(send("poster", jobId, "hi"), "failed-precondition", "you_blocked");
  assert.equal((await chatOf("poster", jobId)).chat.reason, "you_blocked");
  assert.equal((await chatOf("a1", jobId)).chat.reason, "closed");

  // Applying is still allowed (owner decision): a second job by the same poster.
  const { job: job2 } = await fns.createJob(asUser("poster", { data: { title: "Kotlin trainer" } }));
  await fns.createJobApplication(asUser("a1", { data: { jobId: job2.id, fileId: "f1" } }));

  await fns.setBlocked(asUser("poster", { data: { userId: "a1", blocked: false } }));
  await send("a1", jobId, "hello again");
  assert.equal((await chatOf("poster", jobId)).chat.open, true);
});

test("block list: names shown, not yourself, unknown people refused", async () => {
  await setup();
  await fns.setBlocked(asUser("poster", { data: { userId: "a1", blocked: true } }));
  await fns.setMuted(asUser("poster", { data: { userId: "a1", muted: true } }));
  const { people } = await fns.getMyBlockList(asUser("poster"));
  assert.deepEqual(people, [{ userId: "a1", name: "Asha", blocked: true, muted: true }]);
  await expectCode(fns.setBlocked(asUser("poster", { data: { userId: "poster", blocked: true } })), "invalid-argument");
  await expectCode(fns.setBlocked(asUser("poster", { data: { userId: "ghost", blocked: true } })), "not-found");
});

// ── Mute ────────────────────────────────────────────────────────────────────

test("mute: no bell notices from that person (messages, applications, withdrawals); messages still arrive", async () => {
  const jobId = await setup();
  const before = world.list("notifications/poster/items").length;     // the first application
  await fns.setMuted(asUser("poster", { data: { userId: "a1", muted: true } }));

  await send("a1", jobId, "message while muted");
  const { job: job2 } = await fns.createJob(asUser("poster", { data: { title: "Kotlin trainer" } }));
  await fns.createJobApplication(asUser("a1", { data: { jobId: job2.id, fileId: "f1" } }));
  await fns.withdrawApplication(asUser("a1", { data: { jobId: job2.id } }));
  assert.equal(world.list("notifications/poster/items").length, before);
  assert.equal((await chatOf("poster", jobId)).messages.length, 1);

  await fns.setMuted(asUser("poster", { data: { userId: "a1", muted: false } }));
  await send("a1", jobId, "after unmute");
  assert.equal(world.list("notifications/poster/items").length, before + 1);
});

// ── Reports ─────────────────────────────────────────────────────────────────

test("report a job: one open report per person; not your own job; reason required", async () => {
  const jobId = await setup();
  const report = data => fns.submitReport(asUser("a1", { data: { targetType: "job", jobId, ...data } }));
  await expectCode(report({ category: "made up" }), "invalid-argument");
  const first = await report({ category: "Payment fraud or scam", details: "Asked for a fee" });
  assert.equal(first.alreadyReported, false);
  assert.equal((await report({ category: "Payment fraud or scam" })).alreadyReported, true);
  await expectCode(fns.submitReport(asUser("poster", { data: { targetType: "job", jobId, category: "Payment fraud or scam" } })),
    "invalid-argument");
  const stored = world.get(`reports/${first.reportId}`);
  assert.equal(stored.reportedUserId, "poster");
  assert.equal(stored.reportedName, "Priya");
  // The reported person is not told.
  assert.ok(!world.list("notifications/poster/items").some(n => n.data.type === "report_resolved"));
});

test("report a chat: only its two people; staff read the whole chat while open; audited", async () => {
  const jobId = await setup();
  await send("a1", jobId, "first");
  await send("poster", jobId, "pay me 500 first");
  addUser("x");
  await expectCode(fns.submitReport(asUser("x", { data: { targetType: "chat", jobId, applicantId: "a1", category: "Payment fraud or scam" } })),
    "permission-denied");
  const { reportId } = await fns.submitReport(asUser("a1", { data: { targetType: "chat", jobId, applicantId: "a1", category: "Payment fraud or scam" } }));
  assert.equal(world.get(`jobs/${jobId}/applications/a1`).openReports, 1);

  addUser("s1", { role: "admin" });
  await expectCode(fns.getReportedChat(asUser("a1", { data: { reportId } })), "permission-denied");
  const chat = await fns.getReportedChat(staff({ reportId }));
  assert.deepEqual(chat.messages.map(m => `${m.senderName}: ${m.text}`), ["Asha: first", "Priya: pay me 500 first"]);
  assert.ok(world.list("auditLog").some(e => e.data.action === "viewReportedChat"));

  const { reports } = await fns.getReports(staff({}));
  assert.equal(reports[0].id, reportId);
  assert.equal(reports[0].status, "open");
});

test("resolve a chat report: read-only closes the chat, reporter told the outcome, chat no longer readable", async () => {
  const jobId = await setup();
  await send("a1", jobId, "hello");
  const { reportId } = await fns.submitReport(asUser("a1", { data: { targetType: "chat", jobId, applicantId: "a1", category: "Harassment or abusive conduct" } }));
  addUser("s1", { role: "admin" });

  await expectCode(fns.resolveReport(staff({ reportId, note: "ok", chatAction: "read_only" })), "invalid-argument");
  await expectCode(fns.resolveReport(staff({ reportId, note: "Checked" })), "invalid-argument");
  await fns.resolveReport(staff({ reportId, note: "Abusive messages", chatAction: "read_only" }));

  const application = world.get(`jobs/${jobId}/applications/a1`);
  assert.equal(application.chatClosedByStaff, true);
  assert.equal(application.openReports, 0);
  assert.ok(application.chatDeleteAfter);
  await expectCode(send("a1", jobId, "again"), "failed-precondition", "closed_by_staff");

  const told = world.list("notifications/a1/items").find(n => n.data.type === "report_resolved");
  assert.match(told.data.message, /the conversation was closed/);
  assert.ok(!world.list("notifications/poster/items").some(n => n.data.type === "report_resolved"));
  await expectCode(fns.getReportedChat(staff({ reportId })), "failed-precondition");
  await expectCode(fns.resolveReport(staff({ reportId, note: "again", chatAction: "leave" })), "failed-precondition");
});

test("resolve a job report: remove needs a reason, removes the job and tells the poster", async () => {
  const jobId = await setup();
  const { reportId } = await fns.submitReport(asUser("a1", { data: { targetType: "job", jobId, category: "Misleading job description" } }));
  addUser("s1", { role: "admin" });
  await expectCode(fns.resolveReport(staff({ reportId, note: "Fake job", jobAction: "remove" })), "invalid-argument");
  await fns.resolveReport(staff({ reportId, note: "Fake job", jobAction: "remove", removeReason: "Misleading post" }));
  assert.equal(world.get(`jobs/${jobId}`).removed, true);
  assert.equal(world.get(`jobs/${jobId}`).removalReason, "Misleading post");
  assert.ok(world.list("notifications/poster/items").some(n => n.data.type === "job_removed"));
  const told = world.list("notifications/a1/items").find(n => n.data.type === "report_resolved");
  assert.match(told.data.message, /the job was removed/);
  assert.ok(world.list("auditLog").some(e => e.data.action === "resolveReport"));
});

test("resolve 'leave' keeps the chat open; normal users cannot see or resolve reports", async () => {
  const jobId = await setup();
  const { reportId } = await fns.submitReport(asUser("poster", { data: { targetType: "chat", jobId, applicantId: "a1", category: "Spam or unwanted advertising" } }));
  await expectCode(fns.getReports(asUser("a1")), "permission-denied");
  await expectCode(fns.resolveReport(asUser("a1", { data: { reportId, note: "nope", chatAction: "leave" } })), "permission-denied");
  addUser("s1", { role: "super-admin" });
  await fns.resolveReport(staff({ reportId, note: "Not spam", chatAction: "leave" }, "super-admin"));
  await send("a1", jobId, "still open");
});
