// Tests for the notifications bell (owner decision: newest 50 kept, one notice per chat,
// coins granted, unread count, mark read).
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");

beforeEach(() => { world.reset(); world.useTestGroup(); });

async function at(ms, fn) {
  const real = Date.now;
  Date.now = () => ms;
  try { return await fn(); } finally { Date.now = real; }
}

// A poster's job with applicant a1 waiting.
async function setup() {
  addUser("poster");
  await fns.ensureMyWallet(asUser("poster"));
  const { job } = await fns.createJob(asUser("poster", { data: { groupId: "g0", title: "Java trainer" } }));
  addUser("a1");
  world.get("users/a1").displayName = "Asha";
  world.files["drive/a1/f1"] = { size: "1000", contentType: "application/pdf", metadata: { ownerUid: "a1", fileId: "f1" } };
  world.seed("driveFiles/a1/files/f1", { ownerId: "a1", name: "cv.pdf" });
  await fns.createJobApplication(asUser("a1", { data: { jobId: job.id, fileId: "f1" } }));
  return job.id;
}
const unread = uid => world.get(`notifications/${uid}`)?.unread || 0;
const bell = uid => fns.getMyNotifications(asUser(uid));

test('concurrent and duplicate mark-read calls decrement each notification only once', async () => {
  addUser('u1');
  world.seed('notifications/u1', { unread: 2 });
  for (const id of ['n1', 'n2']) world.seed(`notifications/u1/items/${id}`, { read: false, createdAt: 1 });
  await Promise.all([1, 2].map(() => fns.markNotificationsRead(asUser('u1', { data: { ids: ['n1', 'n1'] } }))));
  assert.equal(world.get('notifications/u1').unread, 1);
  assert.equal(world.get('notifications/u1/items/n2').read, false);
});

test('refreshing the bell cannot overwrite a concurrent new-notification increment', async () => {
  const jobId = await setup();
  addUser('a2');
  world.seed('driveFiles/a2/files/f1', { ownerId: 'a2', name: 'cv.pdf' });
  await Promise.all([
    bell('poster'),
    fns.createJobApplication(asUser('a2', { data: { jobId, fileId: 'f1' } }))
  ]);
  const actual = world.list('notifications/poster/items').filter(n => !n.data.read).length;
  assert.equal(unread('poster'), actual);
  assert.equal(actual, 2);
});

test("a new application shows in the poster's bell with an unread count", async () => {
  await setup();
  assert.equal(unread("poster"), 1);
  const res = await bell("poster");
  assert.equal(res.unread, 1);
  assert.equal(res.notifications[0].type, "application");
  assert.equal(typeof res.notifications[0].createdAt, "number");
});

test("chat messages make ONE notice per conversation, counting messages; opening the chat clears it", async () => {
  const jobId = await setup();
  const t0 = Date.now() + 10000;
  const send = (uid, text, ms) => at(ms, () =>
    fns.sendJobMessage(asUser(uid, { data: { jobId, applicantId: "a1", text } })));
  await send("a1", "Hello", t0);
  await send("a1", "Are you there?", t0 + 2000);
  await send("a1", "Third", t0 + 4000);

  const res = await bell("poster");
  const chat = res.notifications.filter(n => n.type === "chat_message");
  assert.equal(chat.length, 1);
  assert.equal(chat[0].count, 3);
  assert.match(chat[0].message, /Asha: 3 new messages about Java trainer/);
  assert.equal(res.unread, 2);                       // the application + the chat

  // The poster opens the chat: the chat notice is read, the count drops by one.
  await fns.getJobMessages(asUser("poster", { data: { jobId, applicantId: "a1" } }));
  assert.equal(unread("poster"), 1);

  // A new message after reading starts again at 1.
  await send("a1", "Another", t0 + 6000);
  const again = (await bell("poster")).notifications.find(n => n.type === "chat_message");
  assert.equal(again.count, 1);
  assert.equal(again.read, false);

  // Replies notify the applicant.
  await send("poster", "Yes", t0 + 8000);
  const forApplicant = (await bell("a1")).notifications.find(n => n.type === "chat_message");
  assert.match(forApplicant.message, /1 new message from the poster of Java trainer/);
});

test("coins granted are notified with amount and reason", async () => {
  addUser("u1"); await fns.ensureMyWallet(asUser("u1"));
  addUser("s1", { role: "super-admin" });
  await fns.grantCoins(asUser("s1", { role: "super-admin",
    data: { targetUid: "u1", amount: 10, reason: "Contest prize", requestId: "req-grant-0001" } }));
  const res = await bell("u1");
  assert.equal(res.notifications[0].type, "coins_granted");
  assert.match(res.notifications[0].message, /10 coins\. Reason: Contest prize/);
});

test("only the newest 50 are kept, and the unread count is corrected", async () => {
  addUser("u1");
  for (let i = 0; i < 60; i++) {
    world.seed(`notifications/u1/items/n${i}`, { type: "application", read: i < 30, createdAt: Date.now() - 1000 + i, message: `n${i}` });
  }
  world.seed("notifications/u1", { unread: 999 });
  const res = await bell("u1");
  assert.equal(res.notifications.length, 50);
  assert.equal(res.notifications[0].message, "n59");
  assert.equal(world.list("notifications/u1/items").length, 50);
  assert.equal(res.unread, 30);
  assert.equal(unread("u1"), 30);
});

test("mark read: chosen ones or all; never below zero; others' notices are untouched", async () => {
  await setup();
  addUser("x");
  world.seed("notifications/poster/items/extra", { type: "application", read: false, createdAt: Date.now() - 5 });
  world.seed("notifications/poster", { unread: 2 });
  const first = (await bell("poster")).notifications[0].id;

  await fns.markNotificationsRead(asUser("poster", { data: { ids: [first] } }));
  assert.equal(unread("poster"), 1);
  await fns.markNotificationsRead(asUser("poster", { data: { ids: [first] } }));   // again: no change
  assert.equal(unread("poster"), 1);
  await fns.markNotificationsRead(asUser("poster", { data: { all: true } }));
  assert.equal(unread("poster"), 0);
  assert.ok(world.list("notifications/poster/items").every(n => n.data.read === true));

  await expectCode(fns.markNotificationsRead(asUser("poster", { data: {} })), "invalid-argument");
  await fns.markNotificationsRead(asUser("x", { data: { ids: [first] } }));   // not theirs: nothing
  assert.equal(unread("x"), 0);
});
