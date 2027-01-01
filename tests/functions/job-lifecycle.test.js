const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { world, loadFolder, asUser, addUser, expectCode } = require('./fakes');
const fns = loadFolder('functions-groups');
const DAY = 86400000;
const notes = uid => world.list(`notifications/${uid}/items`).map(doc => doc.data);
const remove = () => fns.removeJob(asUser('poster', { data: { jobId: 'j1' } }));
const ask = () => fns.requestAccountDeletion(asUser('poster', { data: { confirm: 'DELETE' } }));
const keep = () => fns.cancelAccountDeletion(asUser('poster'));
const seedJob = (id = 'j1', fields = {}) => world.seed(`jobs/${id}`, {
  posterId: 'poster', title: 'AWS Devops', groupId: 'g1', removed: false, closed: false,
  createdAt: Date.now(), lastActivity: Date.now(), ...fields
});
const seedApp = (uid, status = 'applied', jobId = 'j1') => world.seed(`jobs/${jobId}/applications/${uid}`, {
  applicantId: uid, posterId: 'poster', jobId, jobTitle: 'AWS Devops', status, appliedAt: Date.now()
});
beforeEach(() => {
  world.reset();
  ['poster', 'a1', 'a2', 'a3', 'a4'].forEach(uid => addUser(uid));
  world.seed('groups/g1', { postCount: 1 });
  seedJob();
});

test('UI deletion purges the whole job tree, DM copies and its reports, keeping shared resumes', async () => {
  for (const [uid, status] of [['a1', 'applied'], ['a2', 'accepted'], ['a3', 'rejected'], ['a4', 'withdrawn']]) {
    seedApp(uid, status);
    world.seed(`jobs/j1/threads/${uid}/messages/m1`, { text: 'Hello' });
    // Canonical preference-only rows from older versions have no jobId.
    world.seed(`users/${uid}/jobChats/2_j1_${uid}`, { pinned: true });
    world.seed(`users/poster/jobChats/2_j1_${uid}`, { muted: true });
  }
  world.seed('users/old/jobChats/orphan', { jobId: 'j1', visible: true });
  world.seed('jobs/j1/threads/orphan/messages/m1', { text: 'Orphan thread' });
  for (const path of ['interviewSlots/current', 'interviewPrivate/config', 'interviewBookings/a1', 'futureCollection/doc/nested/child']) world.seed(`jobs/j1/${path}`, { retained: false });
  world.seed('reports/r1', { jobId: 'j1', status: 'open' });
  world.seed('driveFiles/a1/files/resume', { name: 'cv.pdf' });
  world.seed('feeds/jobs', { items: [{ id: 'j1' }] });
  world.seed('feeds/group_g1', { items: [{ id: 'j1' }] });
  seedJob('older', { createdAt: Date.now() - DAY, title: 'Previous job' });
  world.get('jobs/j1').attachment = { path: 'jobFiles/poster/file' };
  world.files['jobFiles/poster/file'] = { size: 100 };
  const result = await remove();
  assert.equal(result.success, true);
  assert.ok(![...world.docs.keys()].some(path => path === 'jobs/j1' || path.startsWith('jobs/j1/')));
  assert.equal(world.listGroup('jobChats').length, 0);
  assert.equal(world.files['jobFiles/poster/file'], undefined);
  assert.equal(world.get('feeds/jobs'), undefined);
  assert.equal(world.get('feeds/group_g1'), undefined);
  assert.equal(world.get('reports/r1'), undefined);   // reports go with the job (owner rule, 1 Jan 2027)
  assert.ok(world.get('driveFiles/a1/files/resume'));
  assert.equal(world.get('groups/g1').postCount, 0);
  assert.equal(world.get('groups/g1').lastPostTitle, 'Previous job');
  for (const uid of ['poster', 'a1', 'a2']) {
    assert.equal(notes(uid).length, 1);
    assert.match(notes(uid)[0].message, /AWS Devops.*Job ID: j1.*permanently removed/);
    assert.doesNotMatch(notes(uid)[0].message, /5 days/);
  }
  for (const uid of ['a3', 'a4']) assert.equal(notes(uid).length, 0);
});

test('a partial UI deletion is retried by cleanup without duplicate notices or counter decrements', async () => {
  seedApp('a1');
  world.failRecursiveDelete = true;
  await assert.rejects(remove(), /Temporary recursive deletion failure/);
  assert.equal(world.get('jobs/j1').removed, true);
  assert.ok(world.get('jobDeletions/j1'));
  assert.equal(notes('a1').length, 1);
  world.failRecursiveDelete = false;
  const summary = await fns.dailyCleanup({});
  assert.deepEqual(summary.failed, []);
  assert.equal(world.get('jobs/j1'), undefined);
  assert.equal(world.get('jobDeletions/j1'), undefined);
  assert.equal(world.get('groups/g1').postCount, 0);
  assert.equal(notes('a1').length, 1);
  assert.equal(notes('poster').length, 1);
});

test('daily cleanup trims just-ended trainings and removes removed jobs silently, leaving read-only chat waits intact', async () => {
  Object.assign(world.get('jobs/j1'), { removed: true, removedAt: Date.now() - 1000 });
  seedApp('a1');
  seedJob('live');
  seedApp('a2', 'rejected', 'live');
  Object.assign(world.get('jobs/live/applications/a2'), { chatDeleteAfter: Date.now() + 4 * DAY });
  world.seed('jobs/live/threads/a2/messages/m1', { text: 'Keep me' });
  world.seed('trainings/t1', { title: 'Ended now', status: 'published', endAt: Date.now() - 1000 });
  world.seed('trainings/future', { title: 'Still running', status: 'published', endAt: Date.now() + DAY });
  world.seed('trainings/t1/enrollments/a1', { uid: 'a1', status: 'joined' });
  const summary = await fns.dailyCleanup({});
  assert.deepEqual(summary.failed, []);
  assert.equal(summary.jobsDeleted, 1);
  assert.equal(summary.trainingsDeleted, 1);
  assert.equal(world.get('jobs/j1'), undefined);
  assert.equal(world.get('trainings/t1').status, 'completed');
  assert.ok(world.get('users/a1/learningHistory/t1'));
  assert.ok(world.get('trainings/future'));
  assert.ok(world.get('jobs/live/threads/a2/messages/m1'));
  assert.equal(notes('poster').length + notes('a1').length, 0);
});

test('account deletion immediately closes jobs and shows active applicants the 7-day waiting notice', async () => {
  seedApp('a1'); seedApp('a2', 'accepted'); seedApp('a3', 'rejected'); seedApp('a4', 'withdrawn');
  const result = await ask();
  assert.ok(Math.abs(result.deleteAfter - Date.now() - 7 * DAY) < 5000);
  assert.equal(world.get('jobs/j1').closed, true);
  assert.equal(world.get('jobs/j1').posterDeletionPending, true);
  for (const uid of ['a1', 'a2']) {
    assert.equal(world.get(`jobs/j1/applications/${uid}`).posterDeletionPending, true);
    assert.match(notes(uid)[0].message, /7-day waiting period/);
    const { sent } = await fns.getMyJobApplications(asUser(uid));
    assert.equal(sent[0].posterDeletionPending, true);
    await expectCode(fns.sendJobMessage(asUser(uid, { data: { jobId: 'j1', applicantId: uid, text: 'Hello' } })), 'failed-precondition', 'poster_deletion_pending');
  }
  for (const uid of ['a3', 'a4']) assert.equal(notes(uid).length, 0);
  const again = await ask();
  assert.equal(again.deleteAfter, result.deleteAfter);
  assert.equal(notes('a1').length, 1);
});

test('cancelling account deletion reopens only jobs closed for that request', async () => {
  seedApp('a1');
  seedJob('alreadyClosed', { closed: true });
  await ask(); await keep();
  assert.equal(world.get('jobs/j1').closed, false);
  assert.equal(world.get('jobs/alreadyClosed').closed, true);
  assert.equal(world.get('jobs/j1/applications/a1').posterDeletionPending, false);
  assert.equal(world.get('users/poster').jobClosurePending, false);
  await fns.sendJobMessage(asUser('a1', { data: { jobId: 'j1', applicantId: 'a1', text: 'Back again' } }));
  assert.equal(notes('a1').filter(n => n.type === 'poster_account_deletion').length, 2);
});

test('the server blocks new applications and messages before the pending-job fanout finishes', async () => {
  seedApp('a1', 'accepted');
  world.get('users/poster').status = 'deletion_pending';
  world.seed('driveFiles/a2/files/resume', { name: 'cv.pdf' });
  await expectCode(fns.createJobApplication(asUser('a2', { data: { jobId: 'j1', fileId: 'resume' } })), 'failed-precondition', 'POSTER_DELETION_PENDING');
  await expectCode(fns.sendJobMessage(asUser('a1', { data: { jobId: 'j1', applicantId: 'a1', text: 'Hello' } })), 'failed-precondition', 'poster_deletion_pending');
});

test('concurrent UI removals send one notice per recipient and decrement the group once', async () => {
  seedApp('a1');
  await Promise.all([remove(), remove()]);
  assert.equal(notes('poster').length, 1);
  assert.equal(notes('a1').length, 1);
  assert.equal(world.get('groups/g1').postCount, 0);
  assert.equal(world.list('jobDeletions').length, 0);
});

test('deletion reaches applicants beyond the first page and retains learning history for large classes', async () => {
  for (let i = 0; i < 120; i++) seedApp(`candidate_${String(i).padStart(3, '0')}`);
  await remove();
  assert.equal(notes('candidate_119').length, 1);
  assert.equal(world.listGroup('applications').length, 0);
  world.seed('trainings/large', { title: 'Large class', status: 'published', endAt: Date.now() - 1000 });
  for (let i = 0; i < 505; i++) { addUser(`learner_${i}`); world.seed(`trainings/large/enrollments/learner_${i}`, { status: 'joined' }); }
  await fns.dailyCleanup({});
  assert.equal(world.listGroup('learningHistory').length, 505);
  assert.equal(world.get('trainings/large').status, 'completed');
});

test('cancellation clears waiting notices for withdrawn applicants without notifying them again', async () => {
  seedApp('a1');
  await ask();
  await fns.withdrawApplication(asUser('a1', { data: { jobId: 'j1' } }));
  const before = notes('a1').length;
  await keep();
  assert.equal(world.get('jobs/j1/applications/a1').posterDeletionPending, false);
  assert.equal(notes('a1').length, before);
});

test('an existing chat countdown does not cut short the poster account deletion waiting period', async () => {
  seedApp('a1');
  Object.assign(world.get('jobs/j1'), { lastActivity: Date.now() - 100 * DAY, quietWarnedAt: Date.now() - 4 * DAY });
  Object.assign(world.get('jobs/j1/applications/a1'), { chatDeleteAfter: Date.now() - 1000 });
  world.seed('jobs/j1/threads/a1/messages/m1', { text: 'Keep during account wait' });
  await ask();
  await fns.cleanupExpiredContent({});
  assert.ok(world.get('jobs/j1/threads/a1/messages/m1'));
  assert.equal(world.get('jobs/j1/applications/a1').chatDeletedAt, undefined);
});
