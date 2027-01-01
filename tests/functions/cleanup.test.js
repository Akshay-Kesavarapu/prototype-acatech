const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { world, loadFolder, addUser, asUser } = require('./fakes');
const fns = loadFolder('functions-groups');
const DAY = 86400000;
const run = () => fns.dailyCleanup({});
beforeEach(() => { world.reset(); for (const uid of ['p1', 'a1', 'a2', 'l1']) addUser(uid); });
// Real jobs always store expiresAt = last activity + 60 days (the daily run looks it up).
const seedJob = (id, fields = {}) => {
  const data = { posterId: 'p1', title: id, createdAt: Date.now(), lastActivity: Date.now(), closed: false, removed: false, ...fields };
  if (data.expiresAt === undefined) data.expiresAt = Math.max(Number(data.lastActivity) || 0, Number(data.createdAt) || 0, Number(data.firstPostedAt) || 0) + 60 * DAY;
  world.seed(`jobs/${id}`, data);
};
const seedApp = (job, uid, fields = {}) => {
  world.seed(`jobs/${job}/applications/${uid}`, { jobId: job, applicantId: uid, posterId: 'p1', status: 'accepted', ...fields });
  world.seed(`jobs/${job}/threads/${uid}/messages/m`, { text: 'Private' });
};
// Owner rule (1 Jan 2027): removed after 60 days WITHOUT ACTIVITY; backend clean-up tells nobody.
test('jobs are removed after 60 days without activity, even with open reports or a poster waiting for deletion; silent', async () => {
  const old = Date.now() - 61 * DAY;
  seedJob('old', { createdAt: old, firstPostedAt: old, lastActivity: old, postedTimes: [old], posterDeletionPending: true });
  seedApp('old', 'a1');
  world.seed('jobs/old/interviewPrivate/config', { link: 'https://example.com/secret' });
  world.seed('reports/r', { jobId: 'old', status: 'open', createdAt: Date.now() });
  // First posted long ago but with activity 10 days ago: kept.
  seedJob('active', { createdAt: Date.now() - 100 * DAY, firstPostedAt: Date.now() - 100 * DAY, lastActivity: Date.now() - 10 * DAY });
  seedJob('young', { firstPostedAt: Date.now() - DAY, lastActivity: 1 });
  const result = await run();
  assert.equal(result.jobsRemoved, 1);
  assert.equal(world.get('jobs/old'), undefined);
  assert.equal(world.get('jobs/old/threads/a1/messages/m'), undefined);
  assert.equal(world.get('jobs/old/interviewPrivate/config'), undefined);
  assert.ok(world.get('jobs/active'));
  assert.ok(world.get('jobs/young'));
  assert.equal(world.listGroup('items').length, 0);   // nobody is notified
});
test('monthly check: older jobs get a deadline of last activity + 60 days, and new activity moves it', async () => {
  const first = Date.now() - 58 * DAY;
  seedJob('j', { firstPostedAt: first, createdAt: first, lastActivity: first });
  await fns.monthlyCleanup({});
  assert.equal(world.get('jobs/j').expiresAt, first + 60 * DAY);
  const later = Date.now();
  world.get('jobs/j').lastActivity = later;
  await fns.monthlyCleanup({});
  assert.equal(world.get('jobs/j').expiresAt, later + 60 * DAY);
  assert.equal(world.listGroup('items').length, 0);
});
test('rejected data is purged after five days, retaining only the separate report and bounded no-reapply receipt', async () => {
  seedJob('j');
  seedApp('j', 'a1', { status: 'rejected', decidedAt: Date.now() - 6 * DAY, openReports: 1 });
  seedApp('j', 'a2', { status: 'withdrawn', withdrawnAt: Date.now() - DAY });
  world.seed('reports/r', { jobId: 'j', targetType: 'chat', applicantId: 'a1', status: 'open', createdAt: Date.now() });
  const result = await run();
  assert.equal(result.chatsDeleted, 1);
  assert.equal(world.get('jobs/j/applications/a1'), undefined);
  assert.equal(world.get('jobs/j/threads/a1/messages/m'), undefined);
  assert.ok(world.get('jobs/j/applicationReceipts/a1'));
  assert.ok(world.get('jobs/j/threads/a2/messages/m'));
  assert.ok(world.get('reports/r'));
});
test('removed jobs and their attachments are purged the same daily run without a grace period', async () => {
  seedJob('j', { removed: true, removedAt: Date.now() - 1000, attachment: { path: 'jobFiles/p1/file' } });
  seedApp('j', 'a1'); world.files['jobFiles/p1/file'] = { size: 10 };
  assert.equal((await run()).jobsDeleted, 1);
  assert.equal(world.get('jobs/j'), undefined);
  assert.equal(world.files['jobFiles/p1/file'], undefined);
  assert.equal(world.listGroup('items').length, 0);
});
// Owner rule (1 Jan 2027): after the last session only title, short description, first/last date,
// enrolled users and payments stay.
test('ended courses keep only a summary, enrollments and payments; content and the link are deleted', async () => {
  const end = Date.now() - 1000;
  world.seed('trainings/t', { title: 'Course', trainer: { name: 'Trainer' }, endAt: end, status: 'published', startDate: '2026-12-01', endDate: '2026-12-31',
    content: 'x'.repeat(400), schedule: [{ date: '2026-12-01', description: 'Day 1', assignment: 'Homework' }], demoUrl: 'https://example.com/demo', linkedinUrl: 'https://linkedin.com/in/x', feeInr: 100, enrolledCount: 1 });
  world.seed('trainings/t/payments/p', { amount: 100, currency: 'INR', receipt: 'receipt-1' });
  world.seed('trainings/t/enrollments/l1', { uid: 'l1', status: 'paid' });
  world.seed('trainings/t/private/link', { link: 'https://example.com/private' });
  const result = await run();
  assert.equal(result.trainingsDeleted, 1);
  const kept = world.get('trainings/t');
  assert.equal(kept.status, 'completed');
  assert.equal(kept.title, 'Course');
  assert.equal(kept.shortDescription.length, 300);
  assert.equal(kept.startDate, '2026-12-01'); assert.equal(kept.endDate, '2026-12-31');
  for (const field of ['content', 'schedule', 'demoUrl', 'linkedinUrl', 'startTime', 'endTime']) assert.equal(kept[field], undefined, field);
  assert.equal(world.get('trainings/t/private/link'), undefined);
  assert.ok(world.get('trainings/t/enrollments/l1'));
  assert.equal(world.get('trainings/t/payments/p').receipt, 'receipt-1');
  assert.equal(world.get('paymentRecords/1_t_p').receipt, 'receipt-1');
  assert.equal(world.get('users/l1/learningHistory/t').completedAt, end);
  const learning = await fns.getMyLearning(asUser('l1'));
  assert.equal(learning.completed.length, 1);
  assert.equal(learning.items.length, 0);          // not shown again as a current training
  assert.equal((await fns.getTrainings(asUser('l1'))).trainings.length, 0);
  assert.equal((await run()).trainingsDeleted, 0);  // runs once
  assert.equal(world.listGroup('items').length, 0); // backend clean-up tells nobody
});

test('a training with no end date is never cleaned up by guess; one with only dates uses its last date', async () => {
  world.seed('trainings/nodate', { title: 'No dates', status: 'published' });
  world.seed('trainings/dated', { title: 'Dated', status: 'published', endDate: '2020-01-05', endTime: '18:00' });
  world.seed('trainings/scheduled', { title: 'Scheduled', status: 'published', schedule: [{ date: '2020-01-01', endTime: '10:00' }, { date: '2099-01-01', endTime: '10:00' }] });
  const result = await run();
  assert.equal(result.trainingsDeleted, 1);
  assert.equal(world.get('trainings/nodate').status, 'published');
  assert.equal(world.get('trainings/dated').status, 'completed');
  assert.equal(world.get('trainings/scheduled').status, 'published');   // last session is in the future
});
test('abandoned uploads are checked daily after 24 hours while registered personal Drive files have no age cap', async () => {
  world.files['jobFiles/p1/orphan'] = { timeCreated: new Date(Date.now() - 25 * 3600000).toISOString() };
  world.files['drive/a1/keep'] = { timeCreated: new Date(Date.now() - 1000 * DAY).toISOString() };
  world.seed('driveFiles/a1/files/keep', { ownerId: 'a1', name: 'cv.pdf', createdAt: Date.now() - 1000 * DAY });
  const result = await run();
  assert.equal(result.filesDeleted, 1);
  assert.equal(world.files['jobFiles/p1/orphan'], undefined);
  assert.ok(world.files['drive/a1/keep']); assert.ok(world.get('driveFiles/a1/files/keep'));
});
