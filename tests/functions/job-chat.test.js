// Tests for job chat: who can write, when it becomes read-only, the 5-day countdown.
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");
const FIVE_DAYS = 5 * 24 * 60 * 60 * 1000;

beforeEach(() => { world.reset(); world.useTestGroup(); });

async function setup({ applicants = 1, spots = 0 } = {}) {
  addUser("poster");
  await fns.ensureMyWallet(asUser("poster"));
  const { job } = await fns.createJob(asUser("poster", { data: { groupId: "g0", title: "Java trainer", spotsTotal: spots } }));
  for (let i = 1; i <= applicants; i++) {
    const uid = `a${i}`;
    addUser(uid);
    world.seed(`driveFiles/${uid}/files/f1`, { ownerId: uid, name: "cv.pdf" });
    await fns.createJobApplication(asUser(uid, { data: { jobId: job.id, fileId: "f1" } }));
  }
  return job.id;
}

// Each send gets a fresh clock so the one-message-per-second limit does not interfere.
let clock = Date.now();
async function send(uid, jobId, applicantId, text = "Hello") {
  clock += 5000;
  const realNow = Date.now;
  Date.now = () => clock;
  try {
    return await fns.sendJobMessage(asUser(uid, { data: { jobId, applicantId, text } }));
  } finally {
    Date.now = realNow;
  }
}
const read = (uid, jobId, applicantId, extra = {}) =>
  fns.getJobMessages(asUser(uid, { data: { jobId, applicantId, ...extra } }));

// Cost plan (1 Jan 2027): a page is the newest 50 messages; older ones load on request.
test('chat reads the newest 50 messages and pages back through older history', async () => {
  const jobId = await setup();
  for (let i = 1; i <= 101; i++) world.seed(`jobs/${jobId}/threads/a1/messages/m${i}`, { text: `Message ${i}`, senderId: 'poster', sentAt: i });
  const latest = await read('a1', jobId, 'a1');
  assert.equal(latest.messages.length, 50);
  assert.equal(latest.messages.at(-1).sentAt, 101);
  const middle = await read('a1', jobId, 'a1', { before: latest.nextBefore });
  assert.equal(middle.messages.length, 50);
  const oldest = await read('a1', jobId, 'a1', { before: middle.nextBefore });
  assert.deepEqual(oldest.messages.map(m => m.sentAt), [1]);
  assert.equal(oldest.nextBefore, null);
});

test('the chat status check reads no messages', async () => {
  const jobId = await setup();
  for (let i = 1; i <= 30; i++) world.seed(`jobs/${jobId}/threads/a1/messages/m${i}`, { text: `Message ${i}`, senderId: 'poster', sentAt: i });
  world.reads = 0;
  const state = await read('a1', jobId, 'a1', { stateOnly: true });
  assert.equal(state.messages.length, 0);
  assert.equal(state.chat.open, true);
  assert.ok(world.reads < 10, `status check read ${world.reads}`);
});

test('the fallback asks only for messages newer than the newest one it has', async () => {
  const jobId = await setup();
  for (let i = 1; i <= 40; i++) world.seed(`jobs/${jobId}/threads/a1/messages/m${i}`, { text: `Message ${i}`, senderId: 'poster', sentAt: i });
  world.reads = 0;
  const fresh = await read('a1', jobId, 'a1', { after: 38 });
  assert.deepEqual(fresh.messages.map(m => m.sentAt), [39, 40]);
  assert.ok(world.reads < 12, `incremental read ${world.reads}`);
});

test("poster and applicant can chat; messages come back oldest first", async () => {
  const jobId = await setup();
  await send("a1", jobId, "a1", "Hi, I applied");
  await send("poster", jobId, "a1", "Thanks, when are you free?");
  const { messages, chat } = await read("poster", jobId, "a1");
  assert.deepEqual(messages.map(m => [m.senderId, m.text]),
    [["a1", "Hi, I applied"], ["poster", "Thanks, when are you free?"]]);
  assert.equal(chat.open, true);
  const mine = await read("a1", jobId, "a1");
  assert.equal(mine.messages.length, 2);
});

test("messages are free and are not 90-day activity", async () => {
  const jobId = await setup();
  world.get(`jobs/${jobId}`).lastActivity = 1;
  const coinsBefore = world.get("wallets/poster").coins;
  await send("poster", jobId, "a1");
  assert.equal(world.get("wallets/poster").coins, coinsBefore);
  assert.equal(world.get(`jobs/${jobId}`).lastActivity, 1);
});

test("outsiders cannot read or write; empty and oversized messages are refused", async () => {
  const jobId = await setup({ applicants: 2 });
  await expectCode(send("a2", jobId, "a1"), "permission-denied");
  await expectCode(read("a2", jobId, "a1"), "permission-denied");
  await expectCode(send("a1", jobId, "a1", "   "), "invalid-argument");
  await expectCode(send("a1", jobId, "a1", "x".repeat(2001)), "invalid-argument");
  await expectCode(send("a1", jobId, "nobody"), "not-found");
});

test("one message per second per person", async () => {
  const jobId = await setup();
  await fns.sendJobMessage(asUser("a1", { data: { jobId, applicantId: "a1", text: "one" } }));
  await expectCode(
    fns.sendJobMessage(asUser("a1", { data: { jobId, applicantId: "a1", text: "two" } })),
    "resource-exhausted");
  // The other person is not slowed down by it.
  await fns.sendJobMessage(asUser("poster", { data: { jobId, applicantId: "a1", text: "hi" } }));
});

test("rejected: read-only, 5-day countdown starts, old messages still readable", async () => {
  const jobId = await setup();
  await send("a1", jobId, "a1");
  await fns.decideApplication(asUser("poster", { data: { jobId, applicantId: "a1", decision: "rejected" } }));
  const app = world.get(`jobs/${jobId}/applications/a1`);
  assert.equal(app.chatDeleteAfter - app.chatReadOnlyAt, FIVE_DAYS);
  await expectCode(send("poster", jobId, "a1"), "failed-precondition", "rejected");
  const { messages, chat } = await read("a1", jobId, "a1");
  assert.equal(messages.length, 1);
  assert.equal(chat.open, false);
  assert.equal(chat.reason, "rejected");
});

test("accepted: chat stays open", async () => {
  const jobId = await setup();
  await fns.decideApplication(asUser("poster", { data: { jobId, applicantId: "a1", decision: "accepted" } }));
  assert.equal(world.get(`jobs/${jobId}/applications/a1`).chatReadOnlyAt, undefined);
  await send("a1", jobId, "a1");
});

test("withdrawn: read-only with a 5-day countdown", async () => {
  const jobId = await setup();
  await fns.withdrawApplication(asUser("a1", { data: { jobId } }));
  assert.ok(world.get(`jobs/${jobId}/applications/a1`).chatDeleteAfter);
  await expectCode(send("poster", jobId, "a1"), "failed-precondition", "withdrawn");
});

test("closing the job: waiting chats become read-only, accepted chats stay open", async () => {
  const jobId = await setup({ applicants: 2 });
  await fns.decideApplication(asUser("poster", { data: { jobId, applicantId: "a1", decision: "accepted" } }));
  await fns.closeJob(asUser("poster", { data: { jobId } }));

  assert.equal(world.get(`jobs/${jobId}/applications/a1`).chatReadOnlyAt, undefined);
  assert.ok(world.get(`jobs/${jobId}/applications/a2`).chatReadOnlyAt);
  await send("poster", jobId, "a1", "Welcome aboard");
  await expectCode(send("poster", jobId, "a2"), "failed-precondition", "job_closed");
});

test('removing a job permanently deletes all chats, including rejected conversations', async () => {
  const jobId = await setup({ applicants: 2 });
  await send('a1', jobId, 'a1', 'Hello');
  await fns.decideApplication(asUser('poster', { data: { jobId, applicantId: 'a2', decision: 'rejected' } }));
  await fns.removeJob(asUser('poster', { data: { jobId } }));
  assert.equal(world.get(`jobs/${jobId}`), undefined);
  for (const uid of ['a1', 'a2']) {
    assert.equal(world.get(`jobs/${jobId}/applications/${uid}`), undefined);
    assert.equal(world.list(`jobs/${jobId}/threads/${uid}/messages`).length, 0);
    await expectCode(send(uid, jobId, uid), 'not-found');
  }
});

test("getJobMessages 'after' returns only newer messages", async () => {
  const jobId = await setup();
  const { message: m1 } = await send("a1", jobId, "a1", "first");
  await send("poster", jobId, "a1", "second");
  const { messages } = await read("a1", jobId, "a1", { after: m1.sentAt });
  assert.deepEqual(messages.map(m => m.text), ["second"]);
});
