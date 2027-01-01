const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { world, loadFolder, addUser, asUser, expectCode } = require('./fakes');
const fns = loadFolder('functions-groups');
const DAY = 86400000;
const run = () => fns.dailyCleanup({});
beforeEach(() => { world.reset(); for (const uid of ['p', 'a', 'b']) addUser(uid); });
// Real jobs always store expiresAt = last activity + 60 days (the daily run looks it up).
const job = (id, extra = {}) => {
  const data = { posterId: 'p', title: id, createdAt: Date.now(), removed: false, closed: false, ...extra };
  if (data.expiresAt === undefined) data.expiresAt = Math.max(Number(data.lastActivity) || 0, Number(data.createdAt) || 0, Number(data.firstPostedAt) || 0) + 60 * DAY;
  world.seed(`jobs/${id}`, data);
};

test('monthly check: an old record with no dates at all is judged by when it was created; recent activity keeps another', async () => {
  world.seed('jobs/legacy', { posterId: 'p', title: 'Legacy', removed: false });
  world.createdTimes.set('jobs/legacy', Date.now() - 61 * DAY);
  world.seed('jobs/busy', { posterId: 'p', title: 'Busy', removed: false, lastActivity: Date.now() });
  world.createdTimes.set('jobs/busy', Date.now() - 61 * DAY);
  await fns.monthlyCleanup({});
  assert.equal(world.get('jobs/legacy'), undefined);
  assert.ok(world.get('jobs/busy'));
});

test('monthly check: daily cleanup expires notifications for inactive users and keeps only the newest 50 with the correct unread count', async () => {
  world.get('users/a').status = 'disabled';
  for (let i = 0; i < 70; i++) world.seed(`notifications/a/items/n${i}`, { createdAt: Date.now() - i * 1000, read: i % 2 === 0 });
  world.seed('notifications/a/items/expired', { createdAt: Date.now() - 31 * DAY, read: false });
  world.seed('notifications/a', { unread: 999 });
  await fns.monthlyCleanup({});
  assert.equal(world.list('notifications/a/items').length, 50);
  assert.equal(world.get('notifications/a/items/expired'), undefined);
  assert.equal(world.get('notifications/a').unread, 25);
});
// Owner rule (1 Jan 2027): no age limit on reports; they go only with their job.
test('monthly check: reports have no age limit while their job exists, and are swept once the job is gone', async () => {
  job('j');
  const submitted = Date.now() - 181 * DAY;
  world.seed('reports/a_job_j', { id: 'a_job_j', targetType: 'job', jobId: 'j', reporterId: 'a', status: 'closed', createdAt: submitted, submittedAt: submitted });
  await fns.submitReport(asUser('a', { data: { targetType: 'job', jobId: 'j', category: 'Payment fraud or scam' } }));
  assert.equal(world.get('reports/a_job_j').createdAt, submitted);
  assert.equal(world.get('reports/a_job_j').submittedAt, submitted);
  assert.equal(world.get('reports/a_job_j').status, 'open');
  await fns.monthlyCleanup({});
  assert.equal(world.list('reports').length, 2);   // the reopened report + the archived closed one
  assert.ok(world.get('jobs/j'));
  world.seed('reports/orphan', { id: 'orphan', targetType: 'job', jobId: 'gone', status: 'open', createdAt: Date.now() });
  await fns.monthlyCleanup({});
  assert.equal(world.get('reports/orphan'), undefined);
  assert.ok(world.get('reports/a_job_j'));
});
test('completed training summaries are kept (no one-year limit)', async () => {
  world.seed('users/a/learningHistory/old', { completedAt: Date.now() - 800 * DAY, title: 'Old course' });
  await run();
  assert.ok(world.get('users/a/learningHistory/old'));
  assert.equal((await fns.getMyLearning(asUser('a'))).completed.length, 1);
});
test('training deletion removes duplicate course content from approved requests while preserving decision history', async () => {
  world.seed('trainings/t', { title: 'Course', status: 'published', requestId: 'r', endAt: Date.now() - 1000 });
  const createdAt = Date.now() - DAY;
  world.seed('trainingRequests/r', { id: 'r', title: 'Course', requesterId: 'a', trainingId: 't', status: 'approved', createdAt,
    content: 'Private course content', schedule: [{ assignment: 'Private assignment' }], demoUrl: 'https://example.com/demo', trainerPhone: '9876543210' });
  await run();
  const history = world.get('trainingRequests/r');
  assert.equal(history.title, 'Course'); assert.equal(history.createdAt, createdAt); assert.equal(history.status, 'approved');
  for (const field of ['content', 'schedule', 'demoUrl', 'trainerPhone']) assert.equal(history[field], undefined);
  assert.ok(history.courseDeletedAt);
  assert.equal(world.get('trainings/t').status, 'completed');
});
test('monthly check: notification cleanup discovers legacy documents without an indexed arrival timestamp', async () => {
  world.seed('notifications/a/items/old', { read: false });
  world.createdTimes.set('notifications/a/items/old', Date.now() - 31 * DAY);
  world.seed('notifications/a/items/current', { read: false });
  await fns.monthlyCleanup({});
  assert.equal(world.get('notifications/a/items/old'), undefined);
  assert.ok(world.get('notifications/a/items/current').createdAt);
  assert.equal(world.get('notifications/a').unread, 1);
});
test('monthly check: frequent cache rebuilds and processing updates do not extend their original retention', async () => {
  world.seed('feeds/old', { cacheCreatedAt: Date.now() - 2 * DAY, builtAt: Date.now(), items: [] });
  world.seed('feeds/current', { cacheCreatedAt: Date.now(), builtAt: Date.now(), items: [] });
  world.seed('system/unfinished', { processingCreatedAt: Date.now() - 31 * DAY, updatedAt: Date.now() });
  world.seed('users/a/dmState/index', { processingCreatedAt: Date.now() - 12 * DAY, completedAt: Date.now() - 8 * DAY, phase: 2 });
  world.seed('system/current', { processingCreatedAt: Date.now() - DAY });
  await fns.monthlyCleanup({});
  assert.equal(world.get('feeds/old'), undefined);
  assert.ok(world.get('feeds/current'));
  assert.equal(world.get('system/unfinished'), undefined);
  assert.ok(world.get('users/a/dmState/index'));   // permanent "inbox indexed" marker (1 Jan 2027)
  assert.ok(world.get('system/current'));
});
test('expired security markers are removed only after Auth is gone; stale tokens still cannot recreate profiles', async () => {
  world.seed('accountDeletions/deleted', { status: 'deleted', deletedAt: Date.now() - 31 * DAY });
  world.seed('accountDeletions/a', { status: 'deleted', deletedAt: Date.now() - 31 * DAY });
  world.seed('accountDeletions/inProgress', { status: 'deleting', updatedAt: Date.now() - 100 * DAY });
  const result = await run();
  assert.equal(world.get('accountDeletions/deleted'), undefined);
  assert.ok(world.get('accountDeletions/a'));
  assert.ok(world.get('accountDeletions/inProgress'));
  assert.ok(result.failed.includes('accountDeletions/a'));
  const accounts = loadFolder('functions-accounts');
  await expectCode(accounts.syncMyAccount(asUser('deleted', { data: { displayName: 'Stale session' } })), 'unauthenticated');
  assert.equal(world.get('users/deleted'), undefined);
});
test('one failed job purge does not delay another and original expiry survives retries; staff receive an alert', async () => {
  addUser('admin', { role: 'admin' });
  const expiry = Date.now() - DAY;
  job('failed', { createdAt: expiry - 60 * DAY, firstPostedAt: expiry - 60 * DAY, expiresAt: expiry });
  job('good', { createdAt: expiry - 60 * DAY, firstPostedAt: expiry - 60 * DAY, expiresAt: expiry });
  world.failRecursiveDeletePaths = new Set(['jobs/failed']);
  const result = await run();
  assert.ok(result.failed.includes('jobs/failed'));
  assert.equal(world.get('jobs/failed').expiresAt, expiry);
  assert.equal(world.get('jobs/good'), undefined);
  assert.ok(world.list('notifications/admin/items').some(doc => doc.data.type === 'cleanup_failure'));
  world.failRecursiveDeletePaths.clear();
  await run();
  assert.equal(world.get('jobs/failed'), undefined);
});
test('monthly check: missing source parents are reconciled even without queue records or thread parents', async () => {
  world.seed('jobs/missing/threads/a/messages/m', { text: 'Orphan' });
  world.seed('jobs/missing/interviewPrivate/config', { link: 'https://example.com/private' });
  world.seed('users/a/jobChats/7_missing_a', { jobId: 'missing', applicantId: 'a' });
  world.seed('trainings/missing/payments/p', { receipt: 'keep', amount: 100 });
  world.seed('trainings/missing/private/link', { link: 'https://example.com/private' });
  await fns.monthlyCleanup({});
  for (const path of ['jobs/missing/threads/a/messages/m', 'jobs/missing/interviewPrivate/config', 'users/a/jobChats/7_missing_a', 'trainings/missing/payments/p', 'trainings/missing/private/link']) assert.equal(world.get(path), undefined);
  assert.equal(world.get('paymentRecords/7_missing_p').receipt, 'keep');
});
test('restoring an account is not activity: an expired job stays expired', async () => {
  const expiry = Date.now() - DAY;
  job('j', { createdAt: expiry - 60 * DAY, firstPostedAt: expiry - 60 * DAY, expiresAt: expiry, posterDeletionPending: true, closed: true, closedBeforePosterDeletion: false });
  Object.assign(world.get('users/p'), { status: 'deletion_pending', deleteAfter: Date.now() + DAY });
  await fns.cancelAccountDeletion(asUser('p'));
  assert.equal(world.get('jobs/j').closed, true);
  assert.equal(world.get('jobs/j').expiresAt, expiry);
  await expectCode(fns.repostJob(asUser('p', { data: { jobId: 'j' } })), 'failed-precondition', 'JOB_EXPIRED');
  await run();
  assert.equal(world.get('jobs/j'), undefined);
});
test('linking an attachment to a newer job cannot keep it after the old job is removed; personal Drive stays separate', async () => {
  job('old', { createdAt: Date.now() - 61 * DAY, firstPostedAt: Date.now() - 61 * DAY, attachment: { path: 'jobFiles/p/shared' } });
  job('new', { attachment: { path: 'jobFiles/p/shared' } });
  world.files['jobFiles/p/shared'] = { timeCreated: new Date(Date.now() - 61 * DAY).toISOString() };
  world.files['drive/a/resume'] = { timeCreated: new Date(Date.now() - 61 * DAY).toISOString() };
  world.seed('driveFiles/a/files/resume', { createdAt: Date.now() - 61 * DAY, ownerId: 'a' });
  world.seed('jobs/old/applications/a', { applicantId: 'a', jobId: 'old', posterId: 'p', fileId: 'resume', status: 'accepted' });
  await run();
  assert.equal(world.get('jobs/old'), undefined);
  assert.equal(world.files['jobFiles/p/shared'], undefined);
  assert.equal(world.get('jobs/new').attachment, null);
  assert.ok(world.files['drive/a/resume']);
  assert.ok(world.get('driveFiles/a/files/resume'));
});
test('only account job-state reconciliation retains a 15-minute schedule and upload cleanup has no separate scheduler', () => {
  const source = fs.readFileSync('functions-groups/index.js', 'utf8');
  assert.equal((source.match(/schedule: ['"]\*\/15/g) || []).length, 1);
  assert.match(source, /schedule: "0 3 \* \* \*"/);
  assert.doesNotMatch(source, /exports\.cleanupOrphanUploads/);
  const fast = source.slice(source.indexOf('exports.cleanupExpiredContent'), source.indexOf('// ── Staff screens'));
  assert.match(fast, /reconcilePosterJobs/);
  assert.doesNotMatch(fast, /deleteRemovedJobs|chatCleanup|deleteEndedTrainings|deleteOrphan/);
});
