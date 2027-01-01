const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { world, loadFolder, asUser, addUser, expectCode } = require('./fakes');
const fns = loadFolder('functions-groups');
const HOUR = 3600000;
beforeEach(() => {
  world.reset(); addUser('p'); addUser('a'); addUser('other');
  const now = Date.now();
  world.seed('jobs/j', { posterId: 'p', title: 'Original', groupId: 'g', createdAt: now - HOUR, firstPostedAt: now - 86400000,
    postedTimes: [now - 86400000, now - HOUR], expiresAt: now + 59 * 86400000, lastActivity: now - HOUR, removed: false, closed: false });
  world.seed('jobs/j/applications/a', { jobId: 'j', applicantId: 'a', posterId: 'p', jobTitle: 'Original', status: 'accepted' });
  world.seed('wallets/p', { coins: 12 });
  world.seed('groups/g', { lastPostAt: now - HOUR, lastPostTitle: 'Original', postCount: 1 });
});
test('editing a repost updates content and labels in place without spending, publishing, notifications or resetting deadlines', async () => {
  const before = { ...world.get('jobs/j') };
  world.seed('users/a/jobChats/1_j_a', { jobId: 'j', lastMessageAt: 100, jobTitle: 'Original' });
  const result = await fns.editJobPost(asUser('p', { data: { jobId: 'j', changes: { title: 'AWS Devops', template: 'Updated information' } } }));
  assert.equal(result.job.title, 'AWS Devops');
  for (const key of ['createdAt', 'firstPostedAt', 'expiresAt', 'lastActivity']) assert.equal(world.get('jobs/j')[key], before[key]);
  assert.deepEqual(world.get('jobs/j').postedTimes, before.postedTimes);
  assert.equal(world.get('jobs/j/applications/a').jobTitle, 'AWS Devops');
  assert.equal(world.get('users/a/jobChats/1_j_a').lastMessageAt, 100);
  assert.equal(world.get('users/a/jobChats/1_j_a').jobTitle, 'AWS Devops');
  assert.equal(world.get('groups/g').postCount, 1);
  assert.equal(world.get('groups/g').lastPostAt, before.createdAt);
  assert.equal(world.get('wallets/p').coins, 12);
  assert.equal(world.listGroup('items').length, 0);
});
test('only the author can edit within two hours and edits cannot replace publication times or include invite links', async () => {
  const call = (uid, changes) => fns.editJobPost(asUser(uid, { data: { jobId: 'j', changes } }));
  await expectCode(call('a', { title: 'Other' }), 'permission-denied');
  await expectCode(call('p', { createdAt: Date.now() }), 'invalid-argument');
  await expectCode(call('p', { template: 'https://chat.whatsapp.com/abc' }), 'invalid-argument');
  world.get('jobs/j').createdAt = Date.now() - 2 * HOUR;
  await expectCode(call('p', { title: 'Late' }), 'failed-precondition', 'EDIT_EXPIRED');
});
test('DM edit preserves order, unread counts and deleted copies while changing the last-message preview', async () => {
  const sent = await fns.sendJobMessage(asUser('a', { data: { jobId: 'j', applicantId: 'a', text: 'Typo' } }));
  const before = { ...world.get('jobs/j/threads/a') }, notice = { ...world.list('notifications/p/items')[0].data };
  world.seed('users/a/jobChats/1_j_a', { ...world.get('users/a/jobChats/1_j_a'), lastMessageAt: sent.message.sentAt });
  const edit = await fns.editJobMessage(asUser('a', { data: { jobId: 'j', applicantId: 'a', messageId: sent.message.id, text: 'Corrected' } }));
  assert.equal(edit.message.sentAt, sent.message.sentAt);
  assert.equal(world.list('jobs/j/threads/a/messages').length, 1);
  assert.equal(world.get('jobs/j/threads/a').lastMessageAt, before.lastMessageAt);
  assert.equal(world.get('users/p/jobChats/1_j_a').preview, 'Corrected');
  assert.deepEqual(world.list('notifications/p/items')[0].data, notice);
  await fns.deleteJobChat(asUser('p', { data: { jobId: 'j', applicantId: 'a', confirm: true } }));
  world.get(`jobs/j/threads/a/messages/${sent.message.id}`).editedAt -= 5000;   // past the 3-second gap
  await fns.editJobMessage(asUser('a', { data: { jobId: 'j', applicantId: 'a', messageId: sent.message.id, text: 'Still corrected' } }));
  assert.equal(world.get('users/p/jobChats/1_j_a').visible, false);
  assert.equal(world.get('users/p/jobChats/1_j_a').preview, '');
});
test('DM edit refuses other senders, expired windows, generated cards and read-only chats', async () => {
  const path = 'jobs/j/threads/a/messages/m';
  world.seed(path, { senderId: 'a', sentAt: Date.now() - HOUR, text: 'Hello' });
  const call = uid => fns.editJobMessage(asUser(uid, { data: { jobId: 'j', applicantId: 'a', messageId: 'm', text: 'Edit' } }));
  await expectCode(call('p'), 'permission-denied');
  world.get(path).kind = 'interview_invitation';
  await expectCode(call('a'), 'failed-precondition');
  delete world.get(path).kind; world.get(path).sentAt = Date.now() - 2 * HOUR;
  await expectCode(call('a'), 'failed-precondition', 'EDIT_EXPIRED');
  world.get(path).sentAt = Date.now() - HOUR; world.get('jobs/j/applications/a').status = 'withdrawn';
  await expectCode(call('a'), 'failed-precondition');
});

test('polling delivers edits to older loaded messages beyond the latest 500 without moving them into the new-message page', async () => {
  const start = Date.now() - HOUR;
  for (let i = 0; i < 501; i++) world.seed(`jobs/j/threads/a/messages/m${i}`, { senderId: 'a', text: `Original ${i}`, sentAt: start + i });
  const first = await fns.getJobMessages(asUser('p', { data: { jobId: 'j', applicantId: 'a' } }));
  assert.equal(first.messages.length, 500);
  assert.ok(!first.messages.some(message => message.id === 'm0'));
  await fns.editJobMessage(asUser('a', { data: { jobId: 'j', applicantId: 'a', messageId: 'm0', text: 'Corrected older message' } }));
  const next = await fns.getJobMessages(asUser('p', { data: { jobId: 'j', applicantId: 'a', editsSince: first.editsCheckedAt } }));
  assert.equal(next.messages.length, 500);
  assert.equal(next.changedMessages[0].id, 'm0');
  assert.equal(next.changedMessages[0].text, 'Corrected older message');
  assert.equal(next.changedMessages[0].sentAt, start);
});

// Limits (1 Jan 2027): 10 edits per message or post, at least 3 seconds apart.
test('edits are limited: 3 seconds apart and 10 per message', async () => {
  const path = 'jobs/j/threads/a/messages/m';
  world.seed(path, { senderId: 'a', sentAt: Date.now() - HOUR, text: 'Hello' });
  const call = text => fns.editJobMessage(asUser('a', { data: { jobId: 'j', applicantId: 'a', messageId: 'm', text } }));
  await call('One');
  await expectCode(call('Two'), 'resource-exhausted');
  for (let i = 2; i <= 10; i++) { world.get(path).editedAt -= 5000; await call(`Edit ${i}`); }
  assert.equal(world.get(path).editCount, 10);
  world.get(path).editedAt -= 5000;
  await expectCode(call('Eleven'), 'resource-exhausted');
  assert.equal(world.get(path).text, 'Edit 10');
});
