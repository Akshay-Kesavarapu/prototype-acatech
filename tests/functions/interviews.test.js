const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { world, loadFolder, asUser, addUser, expectCode } = require('./fakes');
const fns = loadFolder('functions-groups');
const date = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
const fields = extra => ({ jobId: 'job', requestId: 'invite1', days: 1, dates: [date(2)], startTime: '14:00', endTime: '15:30', link: 'https://meet.example.com/interview', ...extra });
beforeEach(() => {
  world.reset();
  for (const uid of ['poster', 'a1', 'a2', 'waiting', 'stranger']) addUser(uid);
  world.seed('jobs/job', { createdAt: Date.now(), posterId: 'poster', title: 'Trainer', removed: false, closed: false });
  for (const uid of ['a1', 'a2', 'waiting']) world.seed(`jobs/job/applications/${uid}`, { jobId: 'job', applicantId: uid, posterId: 'poster', status: uid === 'waiting' ? 'applied' : 'accepted' });
});
const invite = extra => fns.createJobInterview(asUser('poster', { data: fields(extra) }));
const book = (uid, slotId) => fns.bookJobInterview(asUser(uid, { data: { jobId: 'job', slotId } }));

test('withdrawal immediately releases the future slot atomically; five-day cleanup removes the booking and conversation', async () => {
  await invite();
  const slotId = Object.keys(world.get('jobs/job/interviewSlots/current').slots)[0];
  await book('a1', slotId);
  await fns.withdrawApplication(asUser('a1', { data: { jobId: 'job' } }));
  assert.equal(world.get('jobs/job/interviewSlots/current').slots[slotId].booked, false);
  assert.ok(world.get('jobs/job/interviewBookings/a1').releasedAt);
  await book('a2', slotId);
  assert.equal(world.get('jobs/job/interviewSlots/current').slots[slotId].booked, true);
  const now = Date.now, later = now() + 6 * 86400000;
  Date.now = () => later;
  try { await fns.dailyCleanup({}); } finally { Date.now = now; }
  assert.equal(world.get('jobs/job/applications/a1'), undefined);
  assert.equal(world.get('jobs/job/interviewBookings/a1'), undefined);
  assert.equal(world.list('jobs/job/threads/a1/messages').length, 0);
  // Purging the former applicant must not free the slot now owned by a2.
  assert.equal(world.get('jobs/job/interviewSlots/current').slots[slotId].booked, true);
});

// Owner rule (1 Jan 2027): sending interview slots is activity and restarts the job's 60 days.
test('sending interview slots restarts the 60 days; slots must fall within them', async () => {
  const old = Date.now() - 59 * 86400000;
  Object.assign(world.get('jobs/job'), { createdAt: old, firstPostedAt: old, lastActivity: old, expiresAt: old + 60 * 86400000 });
  await expectCode(invite({ dates: [date(61)] }), 'invalid-argument');
  await invite();
  assert.ok(world.get('jobs/job').expiresAt >= Date.now() + 59 * 86400000);
  assert.ok(world.get('jobs/job').lastActivity > old);
});

test('only accepted applicants receive one compact invitation; retries do not duplicate it', async () => {
  assert.equal((await invite()).invited, 2);
  assert.equal((await invite()).invited, 0);
  for (const uid of ['a1', 'a2']) {
    const messages = world.list(`jobs/job/threads/${uid}/messages`);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].data.kind, 'interview_invitation');
    assert.equal(JSON.stringify(messages).includes('meet.example.com'), false);
  }
  assert.equal(world.list('jobs/job/threads/waiting/messages').length, 0);
  assert.equal(Object.keys(world.get('jobs/job/interviewSlots/current').slots).length, 3);
  const state = await fns.getJobInterview(asUser('a1', { data: { jobId: 'job', applicantId: 'a1' } }));
  assert.equal(JSON.stringify(state).includes('meet.example.com'), false);
});

test('a shared dictionary transaction allows just one applicant to book the same slot', async () => {
  await invite();
  const slotId = Object.keys(world.get('jobs/job/interviewSlots/current').slots)[0];
  const results = await Promise.allSettled([book('a1', slotId), book('a2', slotId)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(world.list('jobs/job/interviewBookings').length, 1);
  assert.equal(world.get('jobs/job/interviewSlots/current').slots[slotId].booked, true);
  const winner = results[0].status === 'fulfilled' ? 'a1' : 'a2';
  const booked = results.find(r => r.status === 'fulfilled').value.booking;
  assert.equal(booked.link, 'https://meet.example.com/interview');
  assert.equal((await book(winner, slotId)).success, true);
  const confirmation = world.list(`jobs/job/threads/${winner}/messages`).filter(m => m.data.kind === 'interview_confirmation');
  assert.equal(confirmation.length, 1);
  assert.equal(confirmation[0].data.interview.link, booked.link);
  const other = winner === 'a1' ? 'a2' : 'a1';
  const state = await fns.getJobInterview(asUser(other, { data: { jobId: 'job', applicantId: other } }));
  assert.equal(state.plan.slots[slotId].booked, true);
  assert.equal(JSON.stringify(state).includes('meet.example.com'), false);
});

test('dates and day count must match; three full days contain 144 half-hour slots', async () => {
  for (const invalid of [{ days: 0 }, { days: 4 }, { days: '2' }, { days: 2 }, { days: 2, dates: [date(2), date(2)] }, { startTime: '14:15' }, { endTime: '14:00' }, { link: 'javascript:alert(1)' }, { dates: ['2099-02-31'] }, { dates: [date(-2)] }]) {
    await expectCode(invite(invalid), 'invalid-argument');
  }
  await invite({ days: 3, dates: [date(4), date(2), date(3)], startTime: '00:00', endTime: '24:00' });
  assert.equal(Object.keys(world.get('jobs/job/interviewSlots/current').slots).length, 144);
});

test('ownership, acceptance, removal and one-plan-per-job checks cannot be bypassed', async () => {
  await expectCode(fns.createJobInterview(asUser('stranger', { data: fields() })), 'permission-denied');
  world.get('jobs/job/applications/a1').status = 'applied';
  world.get('jobs/job/applications/a2').status = 'applied';
  await expectCode(invite(), 'failed-precondition');
  world.get('jobs/job/applications/a1').status = 'accepted';
  await invite();
  const slotId = Object.keys(world.get('jobs/job/interviewSlots/current').slots)[0];
  await expectCode(book('waiting', slotId), 'permission-denied');
  await expectCode(book('poster', slotId), 'permission-denied');
  await expectCode(fns.getJobInterview(asUser('stranger', { data: { jobId: 'job', applicantId: 'a1' } })), 'permission-denied');
  await expectCode(invite({ requestId: 'another' }), 'already-exists');
  world.get('jobs/job').removed = true;
  await expectCode(book('a1', slotId), 'permission-denied');
});

test('chat reads retain invitation and booked-link card fields', async () => {
  await invite();
  await book('a1', Object.keys(world.get('jobs/job/interviewSlots/current').slots)[0]);
  const chat = await fns.getJobMessages(asUser('a1', { data: { jobId: 'job', applicantId: 'a1' } }));
  assert.ok(chat.messages.some(m => m.kind === 'interview_invitation'));
  assert.ok(chat.messages.some(m => m.kind === 'interview_confirmation' && m.interview.link));
});

// Owner rule (1 Jan 2027): a booking is final. There is no reschedule.
test('a booking is final: a second slot is refused and the first stays reserved', async () => {
  await invite();
  const slots = Object.keys(world.get('jobs/job/interviewSlots/current').slots);
  await book('a1', slots[0]);
  await expectCode(book('a1', slots[2]), 'failed-precondition', 'ALREADY_BOOKED');
  assert.equal(world.get('jobs/job/interviewBookings/a1').slotId, slots[0]);
  const plan = world.get('jobs/job/interviewSlots/current').slots;
  assert.equal(plan[slots[0]].booked, true);
  assert.equal(plan[slots[2]].booked, false);
  assert.equal(world.list('jobs/job/threads/a1/messages').filter(m => m.data.kind === 'interview_confirmation').length, 1);
  assert.equal(world.get('jobs/job/interviewBookings/a1').rescheduled, undefined);
});

// Owner rule (1 Jan 2027): blocked users never get the interview card, link or a booking.
test('blocked either way: no invitation card or notice, no slots or link, no booking', async () => {
  world.get('users/a1').blocked = ['poster'];     // applicant blocked the poster
  world.get('users/poster').blocked = ['a2'];     // poster blocked the other applicant
  assert.equal((await invite()).invited, 0);
  for (const uid of ['a1', 'a2']) {
    assert.equal(world.list(`jobs/job/threads/${uid}/messages`).length, 0);
    assert.equal(world.get(`jobs/job/applications/${uid}`).interviewInvited, undefined);
    assert.equal(world.list(`notifications/${uid}/items`).length, 0);
  }
  // Even if an invitation was sent before the block, nothing more goes through.
  world.get('jobs/job/applications/a1').interviewInvited = true;
  const slotId = Object.keys(world.get('jobs/job/interviewSlots/current').slots)[0];
  await expectCode(fns.getJobInterview(asUser('a1', { data: { jobId: 'job', applicantId: 'a1' } })), 'failed-precondition');
  await expectCode(fns.getJobInterview(asUser('poster', { data: { jobId: 'job', applicantId: 'a1' } })), 'failed-precondition');
  await expectCode(book('a1', slotId), 'permission-denied');
  assert.equal(world.get('jobs/job/interviewSlots/current').slots[slotId].booked, false);
  // After unblocking, the poster can send the card with "Invite newly accepted applicants".
  world.get('users/a1').blocked = [];
  const res = await fns.createJobInterview(asUser('poster', { data: { jobId: 'job', requestId: 'again', reuseExisting: true } }));
  assert.equal(res.invited, 0);   // a1 was already marked invited above by this test
  world.get('jobs/job/applications/a1').interviewInvited = false;
  assert.equal((await fns.createJobInterview(asUser('poster', { data: { jobId: 'job', requestId: 'again2', reuseExisting: true } }))).invited, 1);
});

test('a chat closed by staff gets no interview card', async () => {
  world.get('jobs/job/applications/a1').chatClosedByStaff = true;
  assert.equal((await invite()).invited, 1);   // only a2
  assert.equal(world.list('jobs/job/threads/a1/messages').length, 0);
});

test('the booking notice respects the poster muting that applicant', async () => {
  world.get('users/poster').muted = ['a1'];
  await invite();
  await book('a1', Object.keys(world.get('jobs/job/interviewSlots/current').slots)[0]);
  assert.equal(world.list('notifications/poster/items').length, 0);
});

test('newly accepted applicants can receive the existing plan without affecting bookings', async () => {
  await invite();
  const slot = Object.keys(world.get('jobs/job/interviewSlots/current').slots)[0];
  await book('a1', slot);
  world.get('jobs/job/applications/waiting').status = 'accepted';
  const res = await fns.createJobInterview(asUser('poster', { data: { jobId: 'job', requestId: 'new', reuseExisting: true } }));
  assert.equal(res.invited, 1);
  assert.equal(world.get('jobs/job/interviewSlots/current').slots[slot].booked, true);
  const own = await fns.getJobInterview(asUser('poster', { data: { jobId: 'job' } }));
  assert.equal(own.hasAccepted, true);
  assert.equal(JSON.stringify(own).includes('meet.example.com'), false);
});
