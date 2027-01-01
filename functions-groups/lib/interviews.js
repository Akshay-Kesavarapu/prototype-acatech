const { HttpsError } = require('firebase-functions/v2/https');
const { getFirestore } = require('firebase-admin/firestore');
const { requireVerified, loadActiveProfile } = require('./guards');
const { prepareInbox, writeInbox } = require('./dms');
const { assertJobLive, jobDeadline, jobActivity } = require('./retention');

const HALF_HOUR = 30 * 60000;
const id = (value, max = 257) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length > max) throw new HttpsError('invalid-argument', 'Invalid interview identifier.');
  return value;
};
const minutes = value => {
  if (value === '24:00') return 1440;
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return NaN;
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
};
const clock = value => `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
const midnight = date => Date.parse(`${date}T00:00:00+05:30`);

function cleanPlan(data, now) {
  if (!Number.isInteger(data.days) || data.days < 1 || data.days > 3 || !Array.isArray(data.dates) || data.dates.length !== data.days) {
    throw new HttpsError('invalid-argument', 'Select exactly the requested number of dates (1 to 3).');
  }
  const dates = [...data.dates].sort();
  const today = new Date(now + 330 * 60000).toISOString().slice(0, 10);
  if (new Set(dates).size !== dates.length || dates.some(date => typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(midnight(date)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date || date < today)) {
    throw new HttpsError('invalid-argument', 'Choose unique valid dates today or later.');
  }
  const start = minutes(data.startTime), end = minutes(data.endTime);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start >= 1440 || end <= start || (end - start) % 30 !== 0 || start % 30 !== 0) {
    throw new HttpsError('invalid-argument', 'Choose a time range in 30-minute steps.');
  }
  let url;
  try { url = new URL(data.link); } catch { /* validated below */ }
  if (!url || url.protocol !== 'https:' || url.username || url.password || data.link.length > 2000) {
    throw new HttpsError('invalid-argument', 'Enter a valid HTTPS interview link.');
  }
  const slots = {};
  for (const date of dates) for (let at = start; at < end; at += 30) {
    const slotId = `${date}_${at}`;
    slots[slotId] = { id: slotId, date, startTime: clock(at), endTime: clock(at + 30), startAt: midnight(date) + at * 60000, endAt: midnight(date) + at * 60000 + HALF_HOUR, booked: false };
  }
  if (!Object.values(slots).some(slot => slot.startAt > now)) throw new HttpsError('invalid-argument', 'Choose at least one future interview slot.');
  return { dates, startTime: clock(start), endTime: clock(end), slots, link: url.href };
}

// Owner rules (1 Jan 2027): a blocked pair (either direction) never gets interview cards,
// the meeting link or a booking; a booking is final (no reschedule).
module.exports = function interviewFunctions({ onCall, notify, chatState, blockBetween }) {
  const profileOf = async (db, uid) => {
    const snapshot = await db.collection('users').doc(uid).get();
    return snapshot.exists ? snapshot.data() : {};
  };
  const refs = (db, jobId) => {
    const job = db.collection('jobs').doc(jobId);
    return { job, plan: job.collection('interviewSlots').doc('current'), config: job.collection('interviewPrivate').doc('config') };
  };
  const message = (transaction, jobRef, applicantId, fields, now, prepared, job, application) => {
    const thread = jobRef.collection('threads').doc(applicantId);
    const ref = thread.collection('messages').doc();
    transaction.create(ref, { id: ref.id, jobId: jobRef.id, sentAt: now, ...fields });
    transaction.set(thread, { jobId: jobRef.id, applicantId, posterId: job.posterId, lastMessageAt: now, lastMessageText: fields.text, lastSenderId: fields.senderId }, { merge: true });
    writeInbox(transaction, prepared, jobRef.id, applicantId, job, application, fields.text, now);
  };

  const createJobInterview = onCall(async request => {
    const uid = requireVerified(request);
    const jobId = id(request.data?.jobId);
    const requestId = id(request.data?.requestId, 128);
    const reuse = request.data?.reuseExisting === true;
    const cleaned = reuse ? null : cleanPlan(request.data || {}, Date.now());
    const db = getFirestore();
    const r = refs(db, jobId);
    await db.runTransaction(async transaction => {
      await loadActiveProfile(uid, transaction);
      const job = await transaction.get(r.job);
      const existing = await transaction.get(r.plan);
      const applications = await transaction.get(r.job.collection('applications').where('status', '==', 'accepted'));
      if (!job.exists || job.data().posterId !== uid) throw new HttpsError('permission-denied', 'Only this job’s poster can invite applicants.');
      assertJobLive(job.data());
      if (!applications.docs.length) throw new HttpsError('failed-precondition', 'Accept at least one applicant before sending interview slots.');
      const now = Date.now();
      if (existing.exists) {
        if (!reuse && existing.data().requestId !== requestId) throw new HttpsError('already-exists', 'Interview slots already exist for this job. Open an applicant chat to view them.');
        // Sending the slots to newly accepted applicants is activity too (owner rule).
        if (reuse) transaction.update(r.job, { ...jobActivity(now), updatedAt: now });
        return;
      }
      if (reuse) throw new HttpsError('failed-precondition', 'Set up interview dates first.');
      // Sending interview slots is activity: the job's 60 days start again from now.
      const renewed = { ...job.data(), ...jobActivity(now) };
      if (Object.values(cleaned.slots).some(slot => slot.endAt > jobDeadline(renewed))) throw new HttpsError('invalid-argument', 'Interview slots must finish within 60 days.');
      transaction.update(r.job, { ...jobActivity(now), updatedAt: now });
      transaction.create(r.plan, { requestId, posterId: uid, dates: cleaned.dates, startTime: cleaned.startTime, endTime: cleaned.endTime, slots: cleaned.slots, createdAt: Date.now() });
      transaction.create(r.config, { link: cleaned.link });
    });
    // Idempotent per-applicant fanout: retrying after a partial failure sends only missing cards.
    const applications = await r.job.collection('applications').where('status', '==', 'accepted').get();
    let invited = 0;
    for (let i = 0; i < applications.docs.length; i += 10) {
      const results = await Promise.all(applications.docs.slice(i, i + 10).map(doc => db.runTransaction(async transaction => {
        const posterProfile = await loadActiveProfile(uid, transaction);
        const job = await transaction.get(r.job);
        const application = await transaction.get(doc.ref);
        const applicantProfile = await transaction.get(db.collection('users').doc(doc.id));
        if (!job.exists || job.data().removed || job.data().posterId !== uid) throw new HttpsError('failed-precondition', 'The job is no longer available.');
        assertJobLive(job.data());
        if (!application.exists || application.data().status !== 'accepted' || application.data().interviewInvited === true) return false;
        // Blocked (either way), closed by staff or otherwise read-only: no card, no notice.
        // Not marked invited, so "Invite newly accepted applicants" can reach them if the chat reopens.
        const block = blockBetween(posterProfile || {}, uid, applicantProfile.data() || {}, doc.id);
        if (!chatState(job.data(), application.data(), block).open) return false;
        const prepared = await prepareInbox(transaction, db, jobId, doc.id, uid);
        const now = prepared.sentAt;
        transaction.update(doc.ref, { interviewInvited: true });
        message(transaction, r.job, doc.id, { senderId: uid, jobTitle: job.data().title || 'Job posting', kind: 'interview_invitation', text: 'Choose a 30-minute interview slot.' }, now, prepared, job.data(), application.data());
        if (!prepared.copies.find(copy => copy.uid === doc.id)?.snapshot.data()?.muted) notify(transaction, db, doc.id, { type: 'chat_message', title: 'Interview invitation', message: `Choose an interview time for ${job.data().title || 'your accepted application'}.`, jobId, applicantId: doc.id, fromUid: uid }, applicantProfile.data() || {});
        return true;
      })));
      invited += results.filter(Boolean).length;
    }
    return { success: true, invited };
  });

  const getJobInterview = onCall(async request => {
    const uid = requireVerified(request);
    await loadActiveProfile(uid);
    const jobId = id(request.data?.jobId);
    const applicantId = request.data?.applicantId ? id(request.data.applicantId, 128) : null;
    const db = getFirestore(), r = refs(db, jobId);
    if (!applicantId) {
      const [job, plan, accepted] = await Promise.all([r.job.get(), r.plan.get(), r.job.collection('applications').where('status', '==', 'accepted').limit(1).get()]);
      if (!job.exists || job.data().posterId !== uid) throw new HttpsError('permission-denied', 'Only the poster can set up interviews.');
      assertJobLive(job.data());
      return { success: true, hasAccepted: accepted.docs.length > 0, plan: plan.exists ? { dates: plan.data().dates, slots: plan.data().slots } : null, booking: null };
    }
    const [job, app, plan, booking] = await Promise.all([r.job.get(), r.job.collection('applications').doc(applicantId).get(), r.plan.get(), r.job.collection('interviewBookings').doc(applicantId).get()]);
    if (!job.exists || !app.exists || (uid !== job.data().posterId && uid !== applicantId)) throw new HttpsError('permission-denied', 'You are not part of this interview.');
    assertJobLive(job.data());
    if (!plan.exists || (!app.data().interviewInvited && uid !== job.data().posterId)) return { success: true, plan: null, booking: null };
    const otherId = uid === applicantId ? job.data().posterId : applicantId;
    const [viewerProfile, otherProfile] = await Promise.all([profileOf(db, uid), profileOf(db, otherId)]);
    const block = blockBetween(viewerProfile, uid, otherProfile, otherId);
    if (app.data().status !== 'accepted' || !chatState(job.data(), app.data(), block).open) throw new HttpsError('failed-precondition', 'This interview is no longer available.');
    const p = plan.data();
    const config = booking.exists ? await r.config.get() : null;
    return { success: true, plan: { dates: p.dates, slots: p.slots }, booking: booking.exists ? { ...booking.data(), link: config?.data()?.link || '' } : null };
  });

  const bookJobInterview = onCall(async request => {
    const uid = requireVerified(request);
    const jobId = id(request.data?.jobId), slotId = id(request.data?.slotId, 128);
    const db = getFirestore(), r = refs(db, jobId);
    const bookingRef = r.job.collection('interviewBookings').doc(uid);
    return db.runTransaction(async transaction => {
      const applicantProfile = await loadActiveProfile(uid, transaction);
      const job = await transaction.get(r.job);
      const application = await transaction.get(r.job.collection('applications').doc(uid));
      const plan = await transaction.get(r.plan);
      const booking = await transaction.get(bookingRef);
      const config = await transaction.get(r.config);
      const poster = job.exists ? await transaction.get(db.collection('users').doc(job.data().posterId)) : null;
      if (['deletion_pending', 'deleting'].includes(poster?.data()?.status)) {
        throw new HttpsError('failed-precondition', 'The poster has requested account deletion. This job is closed.', { reason: 'POSTER_DELETION_PENDING' });
      }
      const block = job.exists ? blockBetween(applicantProfile || {}, uid, poster?.data() || {}, job.data().posterId) : null;
      if (!job.exists || !application.exists || !application.data().interviewInvited || application.data().status !== 'accepted' || !chatState(job.data(), application.data(), block).open) {
        throw new HttpsError('permission-denied', 'Only invited, accepted applicants can book this interview.');
      }
      assertJobLive(job.data());
      if (booking.exists && !booking.data().releasedAt) {
        // One booking each, and it is final (owner rule: no reschedule).
        if (booking.data().slotId === slotId) return { success: true, booking: { ...booking.data(), link: config.data()?.link || '' } };
        throw new HttpsError('failed-precondition', 'You have already booked an interview slot.', { reason: 'ALREADY_BOOKED' });
      }
      const slot = plan.data()?.slots?.[slotId];
      if (!slot || slot.booked || slot.startAt <= Date.now() || slot.endAt > jobDeadline(job.data())) throw new HttpsError('failed-precondition', 'This slot is no longer available. Choose another time.', { reason: 'SLOT_UNAVAILABLE' });
      if (!config.exists) throw new HttpsError('failed-precondition', 'The interview link is unavailable.');
      const prepared = await prepareInbox(transaction, db, jobId, uid, job.data().posterId);
      const bookedAt = prepared.sentAt;
      const reserved = { slotId, date: slot.date, startTime: slot.startTime, endTime: slot.endTime, startAt: slot.startAt, endAt: slot.endAt, bookedAt };
      // Shared dictionary + one booking document per applicant; both commit atomically.
      const slots = { ...plan.data().slots, [slotId]: { ...slot, booked: true } };
      transaction.update(r.plan, { slots, updatedAt: bookedAt });
      transaction.set(bookingRef, reserved);
      message(transaction, r.job, uid, { senderId: job.data().posterId, jobTitle: job.data().title || 'Job posting', kind: 'interview_confirmation', text: 'Interview booked', interview: { ...reserved, link: config.data().link } }, bookedAt, prepared, job.data(), application.data());
      if (!prepared.copies.find(copy => copy.uid === job.data().posterId)?.snapshot.data()?.muted) notify(transaction, db, job.data().posterId, { type: 'chat_message', title: 'Interview booked', message: `${application.data().applicantName || 'An applicant'} booked ${slot.date}, ${slot.startTime} IST.`, jobId, applicantId: uid, fromUid: uid }, poster?.data() || {});
      return { success: true, booking: { ...reserved, link: config.data().link } };
    });
  });
  return { createJobInterview, getJobInterview, bookJobInterview };
};
