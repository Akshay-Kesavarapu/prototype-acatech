const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { world, loadFolder, asUser, addUser, expectCode } = require('./fakes');
const { inboxRef } = require('../../functions-groups/lib/dms');
const { getFirestore } = require('firebase-admin/firestore');
const fns = loadFolder('functions-groups');
const req = (uid, extra = {}) => asUser(uid, { data: { jobId: 'j', applicantId: 'a', ...extra } });
beforeEach(() => {
  world.reset(); for (const uid of ['p', 'a', 'outsider']) addUser(uid);
  world.seed('jobs/j', { createdAt: Date.now(), title: 'Same title', posterId: 'p', posterName: 'Poster', removed: false, closed: false });
  world.seed('jobs/j/applications/a', { jobId: 'j', applicantId: 'a', applicantName: 'Applicant', posterId: 'p', status: 'accepted' });
});
const send = (uid, text) => fns.sendJobMessage(req(uid, { text }));
const read = uid => fns.getJobMessages(req(uid));
const list = uid => fns.getMyJobChats(asUser(uid));

test('messages create both DM inboxes; preferences and newest-first order come from the server', async () => {
  await send('p', 'Hello');
  assert.equal((await list('a')).chats[0].jobId, 'j');
  assert.equal((await list('p')).chats[0].otherName, 'Applicant');
  await fns.setJobChatPreference(req('a', { pinned: true, muted: true }));
  assert.equal((await list('a')).chats[0].pinned, true);
  assert.equal((await list('p')).chats[0].pinned, false);
  const opened = await fns.getJobChat(req('a'));
  assert.equal(opened.application.jobId, 'j'); assert.equal(opened.job.title, 'Same title');
  const copy = inboxRef(getFirestore(), 'a', 'other', 'a');
  world.seed('jobs/other', { createdAt: Date.now(), title: 'Same title', posterId: 'p' });
  world.seed('jobs/other/applications/a', { applicantId: 'a', posterId: 'p', status: 'accepted' });
  await copy.set({ jobId: 'other', applicantId: 'a', otherId: 'p', visible: true, pinned: false, lastMessageAt: Date.now() + 100000 });
  assert.equal((await list('a')).chats[0].jobId, 'j');
  await fns.setJobChatPreference(req('a', { pinned: false }));
  assert.equal((await list('a')).chats[0].jobId, 'other');
});

test('deletion removes only my history and inbox; a new message returns only new history even at the same clock time', async () => {
  await send('p', 'Old message');
  const deleted = await fns.deleteJobChat(req('a', { confirm: true }));
  assert.equal((await read('a')).messages.length, 0);
  assert.equal((await read('p')).messages[0].text, 'Old message');
  assert.equal((await list('a')).chats.length, 0);
  // Different sender avoids the ordinary one-second sender rate limit.
  const realNow = Date.now; Date.now = () => deleted.deletedBefore;
  try { await send('a', 'New message'); } finally { Date.now = realNow; }
  assert.deepEqual((await read('a')).messages.map(message => message.text), ['New message']);
  assert.equal((await read('p')).messages.length, 2);
  assert.equal((await list('a')).chats.length, 1);
  await expectCode(fns.deleteJobChat(req('outsider', { confirm: true })), 'permission-denied');
  await expectCode(fns.deleteJobChat(req('a')), 'invalid-argument');
});

test('chat mute suppresses notices for this thread and block is enforced on send', async () => {
  await fns.setJobChatPreference(req('a', { muted: true }));
  await send('p', 'Quiet message');
  assert.equal(world.get('notifications/a'), undefined);
  assert.equal((await read('a')).messages.length, 1);
  await fns.setBlocked(asUser('a', { data: { userId: 'p', blocked: true } }));
  await expectCode(send('a', 'Blocked message'), 'failed-precondition');
  await expectCode(fns.setJobChatPreference(req('outsider', { pinned: true })), 'permission-denied');
  assert.equal((await list('a')).chats[0].blocked, true);
});

test('legacy threads are indexed without the old 500-application cap and deleted copies stay deleted on reindex', async () => {
  world.seed('jobs/j/threads/a', { jobId: 'j', applicantId: 'a', lastMessageAt: 100, lastMessageText: 'Legacy' });
  assert.equal((await list('p')).indexing, true);
  assert.equal((await list('p')).chats[0].preview, 'Legacy');
  await fns.deleteJobChat(req('a', { confirm: true }));
  assert.equal((await list('a')).chats.length, 0);
  assert.equal((await list('a')).chats.length, 0);
  assert.equal((await inboxRef(getFirestore(), 'a', 'j', 'a').get()).data().preview, '');
});

test('existing-chat indexing continues beyond 500 applications', async () => {
  for (let i = 0; i < 505; i++) {
    const id = `old${String(i).padStart(3, '0')}`;
    world.seed(`jobs/${id}/applications/a`, { jobId: id, applicantId: 'a', posterId: 'p', status: 'accepted' });
  }
  world.seed('jobs/old504', { createdAt: Date.now(), title: 'Older job', posterId: 'p' });
  world.seed('jobs/old504/threads/a', { lastMessageAt: 10, lastMessageText: 'From the far end' });
  let result, pages = 0;
  do { result = await list('a'); pages++; } while (result.indexing && pages < 20);
  assert.equal(result.indexing, false);
  assert.ok(pages > 5);
  assert.equal(result.chats[0].jobId, 'old504');
});

// Owner rule (1 Jan 2027): Block and delete. The chat leaves my DMs, the other person sees
// "You have been blocked by …" (read-only), and it returns with only new messages after unblock.
test('block and delete: hidden from my DMs, read-only for the other person, back with only new messages after unblock', async () => {
  await send('p', 'Old message');
  await fns.setBlocked(asUser('a', { data: { userId: 'p', blocked: true } }));
  await fns.deleteJobChat(req('a', { confirm: true }));
  assert.equal((await list('a')).chats.length, 0);
  assert.equal((await read('p')).chat.reason, 'blocked_by_them');
  assert.equal((await read('p')).chat.open, false);
  await expectCode(send('p', 'Are you there?'), 'failed-precondition', 'blocked_by_them');
  assert.equal((await list('a')).chats.length, 0);        // nothing can bring it back while blocked

  await fns.setBlocked(asUser('a', { data: { userId: 'p', blocked: false } }));
  const now = Date.now; Date.now = () => now() + 60000;
  try { await send('p', 'New message'); } finally { Date.now = now; }
  assert.equal((await list('a')).chats.length, 1);
  assert.deepEqual((await read('a')).messages.map(m => m.text), ['New message']);
});
