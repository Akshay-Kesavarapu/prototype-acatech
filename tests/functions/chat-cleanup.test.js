const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { world, loadFolder, asUser, addUser, expectCode } = require('./fakes');
const fns = loadFolder('functions-groups');
const DAY = 86400000;
const run = () => fns.cleanupExpiredContent({});
beforeEach(() => {
  world.reset(); addUser('poster'); addUser('a1'); addUser('a2');
  world.seed('jobs/j1', { posterId: 'poster', title: 'Trainer', removed: false, closed: false, lastActivity: Date.now() });
});
function seed(uid = 'a1', fields = {}) {
  const start = Date.now() - 6 * DAY;
  world.seed(`jobs/j1/applications/${uid}`, { jobId: 'j1', applicantId: uid, posterId: 'poster', status: 'rejected',
    jobTitle: 'Trainer', applicantName: 'Private name', fileId: 'resume', resumeName: 'cv.pdf', appliedAt: start - DAY,
    decidedAt: start, chatReadOnlyAt: start, chatDeleteAfter: start + 5 * DAY, ...fields });
  world.seed(`jobs/j1/threads/${uid}`, { jobId: 'j1' });
  world.seed(`jobs/j1/threads/${uid}/messages/m1`, { text: 'Private message' });
  for (const owner of [uid, 'poster']) world.seed(`users/${owner}/jobChats/2_j1_${uid}`, { jobId: 'j1', applicantId: uid, visible: true });
}

test('5-day rejected/withdrawn cleanup expires old entries, removes Applied rows and purges both inbox copies silently', async () => {
  seed(); seed('a2', { status: 'accepted', chatReadOnlyAt: null, chatDeleteAfter: null });
  world.seed('driveFiles/a1/files/resume', { name: 'cv.pdf' });
  const summary = await run();
  assert.deepEqual(summary.failed, []);
  assert.equal(summary.chatsDeleted, 1);
  const marker = world.get('jobs/j1/applications/a1');
  assert.equal(marker.expiredApplication, true);
  for (const field of ['fileId', 'resumeName', 'applicantName', 'jobTitle']) assert.equal(marker[field], undefined);
  assert.equal(world.get('jobs/j1/threads/a1'), undefined);
  assert.equal(world.get('jobs/j1/threads/a1/messages/m1'), undefined);
  assert.equal(world.get('users/a1/jobChats/2_j1_a1'), undefined);
  assert.equal(world.get('users/poster/jobChats/2_j1_a1'), undefined);
  assert.ok(world.get('jobs/j1/threads/a2/messages/m1'));
  assert.ok(world.get('jobs/j1'));
  assert.ok(world.get('driveFiles/a1/files/resume'));
  assert.equal((await fns.getMyJobApplications(asUser('a1'))).sent.length, 0);
  assert.equal((await fns.getMyJobApplications(asUser('poster'))).received.length, 1);
  await expectCode(fns.createJobApplication(asUser('a1', { data: { jobId: 'j1', fileId: 'resume' } })), 'already-exists');
  assert.equal(world.listGroup('items').length, 0);
});

test('the 5 days start at rejection or withdrawal, not the original application date', async () => {
  const yesterday = Date.now() - DAY;
  seed('a1', { appliedAt: Date.now() - 10 * DAY, decidedAt: yesterday, chatReadOnlyAt: yesterday, chatDeleteAfter: yesterday + 5 * DAY });
  assert.equal((await run()).chatsDeleted, 0);
  assert.ok(world.get('jobs/j1/threads/a1/messages/m1'));
  assert.equal(world.get('jobs/j1/applications/a1').chatDeleteAfter, yesterday + 5 * DAY);
  assert.equal((await fns.getMyJobApplications(asUser('a1'))).sent.length, 1);
});

test('a rejection after an earlier job closure gets a full new five-day retention period', async () => {
  world.get('jobs/j1').closed = true;
  seed('a1', { status: 'applied', chatReadOnlyAt: Date.now() - 10 * DAY, chatDeleteAfter: null });
  const before = Date.now();
  await fns.decideApplication(asUser('poster', { data: { jobId: 'j1', applicantId: 'a1', decision: 'rejected' } }));
  const app = world.get('jobs/j1/applications/a1');
  assert.ok(app.chatReadOnlyAt >= before);
  assert.equal(app.chatDeleteAfter - app.decidedAt, 5 * DAY);
  assert.equal((await run()).chatsDeleted, 0);
  assert.ok(world.get('jobs/j1/threads/a1/messages/m1'));
});

test('four-day-old rejected entries and messages remain until the five-day deadline', async () => {
  const started = Date.now() - 4 * DAY;
  seed('a1', { decidedAt: started, chatReadOnlyAt: started, chatDeleteAfter: started + 2 * DAY });
  assert.equal((await run()).chatsDeleted, 0);
  assert.equal(world.get('jobs/j1/applications/a1').chatDeleteAfter, started + 5 * DAY);
  assert.equal((await fns.getMyJobApplications(asUser('a1'))).sent.length, 1);
  assert.ok(world.get('jobs/j1/threads/a1/messages/m1'));
});

test('a new rejection is kept five days even if the old closed chat was already deleted', async () => {
  const originalNow = Date.now;
  let now = originalNow(); Date.now = () => now;
  try {
    world.get('jobs/j1').closed = true;
    seed('a1', { status: 'applied', chatDeletedAt: now - DAY, chatReadOnlyAt: now - 10 * DAY, chatDeleteAfter: null });
    await fns.decideApplication(asUser('poster', { data: { jobId: 'j1', applicantId: 'a1', decision: 'rejected' } }));
    assert.equal((await fns.getMyJobApplications(asUser('a1'))).sent.length, 1);
    assert.equal((await run()).chatsDeleted, 0);
    now += 6 * DAY;
    assert.equal((await run()).chatsDeleted, 1);
    assert.equal(world.get('jobs/j1/applications/a1').expiredApplication, true);
    assert.equal((await fns.getMyJobApplications(asUser('a1'))).sent.length, 0);
  } finally { Date.now = originalNow; }
});

test('old chat-deleted application rows are hidden immediately and compacted by the migration', async () => {
  seed('a1', { status: 'withdrawn', chatDeletedAt: Date.now() - DAY, chatDeleteAfter: null });
  assert.equal((await fns.getMyJobApplications(asUser('a1'))).sent.length, 0);
  await run();
  assert.equal(world.get('jobs/j1/applications/a1').expiredApplication, true);
  assert.equal(world.list('jobs/j1/threads/a1/messages').length, 0);
  assert.equal(world.get('jobs/j1/applications/a1').fileId, undefined);
});

test('open reports retain their chat data; daily cleanup no longer processes chat expiry', async () => {
  seed('a1', { openReports: 1 }); seed('a2');
  await fns.dailyCleanup({});
  assert.ok(world.get('jobs/j1/threads/a2/messages/m1'));
  await run();
  assert.ok(world.get('jobs/j1/threads/a1/messages/m1'));
  assert.equal(world.get('jobs/j1/applications/a1').chatDeletedAt, undefined);
  assert.equal(world.get('jobs/j1/threads/a2/messages/m1'), undefined);
});

test('a failed message purge remains retryable and cannot accept new messages or reports', async () => {
  seed(); world.failRecursiveDelete = true;
  const failed = await run();
  assert.ok(failed.failed.includes('chats'));
  assert.equal(world.get('jobs/j1/applications/a1').chatCleanupPending, true);
  await expectCode(fns.sendJobMessage(asUser('a1', { data: { jobId: 'j1', applicantId: 'a1', text: 'Too late' } })), 'failed-precondition', 'deleted');
  await expectCode(fns.submitReport(asUser('a1', { data: { targetType: 'chat', jobId: 'j1', applicantId: 'a1', category: 'Spam or unwanted advertising' } })), 'failed-precondition');
  world.failRecursiveDelete = false;
  assert.equal((await run()).chatsDeleted, 1);
  assert.equal(world.get('jobs/j1/applications/a1').expiredApplication, true);
  assert.equal((await run()).chatsDeleted, 0);
});

test('legacy records without a chat start timestamp are repaired from their decision time', async () => {
  seed('a1', { status: 'withdrawn', chatReadOnlyAt: null, chatDeleteAfter: null, withdrawnAt: Date.now() - 6 * DAY });
  assert.equal((await run()).chatsDeleted, 1);
  assert.equal(world.get('jobs/j1/applications/a1').expiredApplication, true);
});

test('merely closed or staff-closed active applications are outside rejected/withdrawn cleanup', async () => {
  world.get('jobs/j1').closed = true;
  seed('a1', { status: 'applied', chatCleanupPending: true });
  seed('a2', { status: 'accepted', chatClosedByStaff: true });
  assert.equal((await run()).chatsDeleted, 0);
  for (const uid of ['a1', 'a2']) {
    assert.ok(world.get(`jobs/j1/threads/${uid}/messages/m1`));
    assert.equal(world.get(`jobs/j1/applications/${uid}`).chatDeleteAfter, null);
  }
  assert.equal(world.get('jobs/j1/applications/a1').chatCleanupPending, false);
});

test('orphan applications under a missing job are removed without leaving a ghost marker', async () => {
  seed(); world.applyWrite('delete', 'jobs/j1');
  assert.equal((await run()).chatsDeleted, 1);
  assert.equal(world.get('jobs/j1/applications/a1'), undefined);
  assert.equal(world.get('jobs/j1/threads/a1/messages/m1'), undefined);
});
