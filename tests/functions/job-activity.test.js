// Owner rule (1 Jan 2027): a job is removed after 60 days WITHOUT ACTIVITY.
// Activity = posting, repost, a new application, accept/reject, sending interview slots.
// Chat messages and free edits are NOT activity.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { world, loadFolder, asUser, addUser } = require('./fakes');
const fns = loadFolder('functions-groups');
const DAY = 86400000, HOUR = 3600000;

beforeEach(() => world.reset());

let clock;
async function at(ms, fn) {
  const real = Date.now;
  Date.now = () => ms;
  try { return await fn(); } finally { Date.now = real; }
}
const expires = id => world.get(`jobs/${id}`).expiresAt;

async function postJob(t) {
  addUser('poster', { joinedGroups: ['g1'] });
  world.seed('groups/g1', { name: 'Java', createdAt: 1, memberCount: 1 });
  await at(t, () => fns.ensureMyWallet(asUser('poster')));
  const { job } = await at(t, () => fns.createJob(asUser('poster', { data: { title: 'Java trainer', groupId: 'g1' } })));
  return job.id;
}
function applicant(uid) {
  addUser(uid, { joinedGroups: ['g1'] });
  world.files[`drive/${uid}/f1`] = { size: '1000', contentType: 'application/pdf', metadata: { ownerUid: uid, fileId: 'f1' } };
  world.seed(`driveFiles/${uid}/files/f1`, { ownerId: uid, name: 'cv.pdf' });
}

test('posting sets the 60 days; each kind of activity starts them again', async () => {
  clock = Date.now();
  const id = await postJob(clock);
  assert.equal(expires(id), clock + 60 * DAY);

  // New application.
  applicant('a1');
  clock += 10 * DAY;
  await at(clock, () => fns.createJobApplication(asUser('a1', { data: { jobId: id, fileId: 'f1' } })));
  assert.equal(expires(id), clock + 60 * DAY);

  // Poster accepts.
  clock += 10 * DAY;
  await at(clock, () => fns.decideApplication(asUser('poster', { data: { jobId: id, applicantId: 'a1', decision: 'accepted' } })));
  assert.equal(expires(id), clock + 60 * DAY);

  // Poster sends interview slots.
  clock += 10 * DAY;
  const date = new Date(clock + 2 * DAY + 330 * 60000).toISOString().slice(0, 10);
  await at(clock, () => fns.createJobInterview(asUser('poster', { data: { jobId: id, requestId: 'r1', days: 1, dates: [date], startTime: '10:00', endTime: '11:00', link: 'https://meet.example.com/x' } })));
  assert.equal(expires(id), clock + 60 * DAY);

  // Repost.
  clock += 10 * DAY;
  await at(clock, () => fns.repostJob(asUser('poster', { data: { jobId: id } })));
  assert.equal(expires(id), clock + 60 * DAY);
});

test('chat messages and free edits do not count as activity', async () => {
  clock = Date.now();
  const id = await postJob(clock);
  applicant('a1');
  await at(clock + HOUR, () => fns.createJobApplication(asUser('a1', { data: { jobId: id, fileId: 'f1' } })));
  const before = expires(id);

  await at(clock + 2 * HOUR, () => fns.sendJobMessage(asUser('a1', { data: { jobId: id, applicantId: 'a1', text: 'Hello' } })));
  await at(clock + 2 * HOUR + 60000, () => fns.sendJobMessage(asUser('poster', { data: { jobId: id, applicantId: 'a1', text: 'Hi' } })));
  assert.equal(expires(id), before);

  await at(clock + 90 * 60000, () => fns.editJobPost(asUser('poster', { data: { jobId: id, changes: { title: 'Java trainer (remote)' } } })));
  assert.equal(expires(id), before);
});

test('a reported job is still removed after 60 quiet days, silently', async () => {
  clock = Date.now() - 70 * DAY;
  const id = await postJob(clock);
  applicant('a1');
  await at(clock + DAY, () => fns.submitReport(asUser('a1', { data: { targetType: 'job', jobId: id, category: 'Misleading job description' } })));
  const before = world.listGroup('items').length;
  const result = await fns.dailyCleanup({});
  assert.equal(result.jobsRemoved, 1);
  assert.equal(world.get(`jobs/${id}`), undefined);
  assert.equal(world.listGroup('items').length, before);   // no new notices
});
