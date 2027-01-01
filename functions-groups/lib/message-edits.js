const { getFirestore } = require('firebase-admin/firestore');
const { HttpsError } = require('firebase-functions/v2/https');
const { requireVerified, loadActiveProfile } = require('./guards');
const { prepareInbox } = require('./dms');
const { assertJobLive, all } = require('./retention');
const WINDOW = 2 * 60 * 60 * 1000;
const MAX_EDITS = 10, EDIT_GAP_MS = 3000;
const editable = at => Number(at) > 0 && Date.now() >= Number(at) && Date.now() - Number(at) < WINDOW;
function checkWindow(at) {
  if (!editable(at)) throw new HttpsError('failed-precondition', 'Messages can only be edited within 2 hours of sending.', { reason: 'EDIT_EXPIRED' });
}
async function syncJobLabels(db, jobId) {
  const ref = db.collection('jobs').doc(jobId), job = await ref.get();
  if (!job.exists || !job.data().editSyncPending) return;
  const version = job.data().editedAt;
  const update = async (doc, fields) => db.runTransaction(async tx => {
    const current = await tx.get(ref), target = await tx.get(doc.ref);
    if (!current.exists || !target.exists || current.data().editedAt !== version) return;
    tx.update(doc.ref, fields(current.data()));
  });
  for await (const doc of all(ref.collection('applications'))) {
    if (!doc.data().expiredApplication) await update(doc, data => ({ jobTitle: data.title }));
  }
  for await (const doc of all(db.collectionGroup('jobChats').where('jobId', '==', jobId))) await update(doc, data => ({ jobTitle: data.title }));
  await db.runTransaction(async tx => {
    const current = await tx.get(ref);
    const groupRef = current.data()?.groupId ? db.collection('groups').doc(current.data().groupId) : null;
    const group = groupRef ? await tx.get(groupRef) : null;
    if (!current.exists || current.data().editedAt !== version) return;
    if (group?.exists && group.data().lastPostAt === current.data().createdAt) tx.update(groupRef, { lastPostTitle: current.data().title });
  });
  // Invalidate snapshots without creating a post or changing its publication time.
  await db.collection('feeds').doc('jobs').delete();
  await db.collection('feeds').doc('groups').delete();
  if (job.data().groupId) await db.collection('feeds').doc(`group_${job.data().groupId}`).delete();
  await db.runTransaction(async tx => {
    const current = await tx.get(ref);
    if (current.exists && current.data().editedAt === version) tx.update(ref, { editSyncPending: false });
  });
}
module.exports = ({ onCall, cleanId, assertNoInviteLinks, loadThread, chatState, blockBetween, cleanOnBehalf }) => ({
  editJobPost: onCall(async request => {
    const uid = requireVerified(request), jobId = cleanId(request.data?.jobId, 'job'), db = getFirestore();
    const input = request.data?.changes || {}, changes = {};
    const limits = { title: 120, template: 5000, location: 150, pay: 150, endDate: 50 };
    if (Object.keys(input).some(key => ![...Object.keys(limits), 'skills', 'spotsTotal', 'onBehalf'].includes(key))) throw new HttpsError('invalid-argument', 'Unsupported edit.');
    for (const [key, limit] of Object.entries(limits)) if (input[key] !== undefined) {
      if (typeof input[key] !== 'string' || input[key].trim().length > limit || (key === 'title' && !input[key].trim())) throw new HttpsError('invalid-argument', `Invalid ${key}.`);
      changes[key] = input[key].trim();
    }
    if (input.skills !== undefined) {
      if (!Array.isArray(input.skills) || input.skills.length > 30 || input.skills.some(s => typeof s !== 'string' || s.length > 40)) throw new HttpsError('invalid-argument', 'Invalid skills.');
      changes.skills = input.skills.map(s => s.trim()).filter(Boolean);
    }
    if (input.spotsTotal !== undefined) {
      if (!Number.isInteger(input.spotsTotal) || input.spotsTotal < 0 || input.spotsTotal > 10000) throw new HttpsError('invalid-argument', 'Invalid number of spots.');
      changes.spotsTotal = input.spotsTotal;
    }
    if (input.onBehalf !== undefined) changes.onBehalf = cleanOnBehalf(input.onBehalf);
    if (!Object.keys(changes).length) throw new HttpsError('invalid-argument', 'Enter a change.');
    assertNoInviteLinks(...Object.values(changes).filter(v => typeof v === 'string'), ...(changes.skills || []));
    const ref = db.collection('jobs').doc(jobId);
    const job = await db.runTransaction(async tx => {
      await loadActiveProfile(uid, tx);
      const current = await tx.get(ref);
      if (!current.exists) throw new HttpsError('not-found', 'Job not found.');
      const data = current.data();
      if (data.posterId !== uid) throw new HttpsError('permission-denied', 'Only the poster can edit this message.');
      assertJobLive(data); checkWindow(data.createdAt);
      if (changes.onBehalf !== undefined && Boolean(changes.onBehalf) !== Boolean(data.onBehalf)) throw new HttpsError('invalid-argument', 'The application method cannot be changed after publication.');
      if (changes.spotsTotal && changes.spotsTotal < (data.spotsFilled || 0)) throw new HttpsError('invalid-argument', 'Spots cannot be less than accepted applicants.');
      // Limits per publication: 10 edits, at least 3 seconds apart (each edit updates every copy).
      const edits = Number(data.editCountFor) === Number(data.createdAt) ? Number(data.editCount) || 0 : 0;
      if (edits >= MAX_EDITS) throw new HttpsError('resource-exhausted', 'This post has been edited the maximum number of times.');
      if (Date.now() - (Number(data.editedAt) || 0) < EDIT_GAP_MS) throw new HttpsError('resource-exhausted', 'You are editing too fast. Wait a moment.');
      const saved = { ...changes, editedAt: Date.now(), updatedAt: Date.now(), editSyncPending: true, editCount: edits + 1, editCountFor: Number(data.createdAt) || 0 };
      tx.update(ref, saved);
      return { ...data, ...saved, id: jobId };
    });
    await syncJobLabels(db, jobId);
    return { success: true, job };
  }),
  editJobMessage: onCall(async request => {
    const uid = requireVerified(request), jobId = cleanId(request.data?.jobId, 'job'), applicantId = cleanId(request.data?.applicantId, 'applicant');
    const messageId = cleanId(request.data?.messageId, 'message'), text = request.data?.text;
    if (typeof text !== 'string' || !text.trim() || text.trim().length > 2000) throw new HttpsError('invalid-argument', 'Enter a message of up to 2000 characters.');
    assertNoInviteLinks(text);
    const db = getFirestore();
    return db.runTransaction(async tx => {
      const profile = await loadActiveProfile(uid, tx);
      const { job, application, threadRef } = await loadThread(tx, db, uid, jobId, applicantId);
      assertJobLive(job);
      const ref = threadRef.collection('messages').doc(messageId), current = await tx.get(ref), thread = await tx.get(threadRef);
      const otherId = uid === applicantId ? job.posterId : applicantId;
      const other = await tx.get(db.collection('users').doc(otherId));
      const prepared = await prepareInbox(tx, db, jobId, applicantId, job.posterId);
      if (!current.exists) throw new HttpsError('not-found', 'Message not found.');
      const data = current.data();
      if (data.senderId !== uid) throw new HttpsError('permission-denied', 'Only your own messages can be edited.');
      if (data.kind) throw new HttpsError('failed-precondition', 'Interview cards cannot be edited.');
      const mine = prepared.copies.find(copy => copy.uid === uid)?.snapshot.data();
      if (Number(mine?.deletedBefore || 0) >= data.sentAt) throw new HttpsError('not-found', 'Message was deleted.');
      if (!chatState(job, application, blockBetween(profile, uid, other.data() || {}, otherId)).open || ['deleting', 'deletion_pending'].includes(other.data()?.status)) throw new HttpsError('failed-precondition', 'This chat is read-only.');
      checkWindow(data.sentAt);
      // Limits: 10 edits per message, at least 3 seconds apart (each edit updates the other
      // person's screen live).
      if ((Number(data.editCount) || 0) >= MAX_EDITS) throw new HttpsError('resource-exhausted', 'This message has been edited the maximum number of times.');
      if (Date.now() - (Number(data.editedAt) || 0) < EDIT_GAP_MS) throw new HttpsError('resource-exhausted', 'You are editing too fast. Wait a moment.');
      const editedAt = Date.now(), changes = { text: text.trim(), editedAt, editCount: (Number(data.editCount) || 0) + 1 };
      tx.update(ref, changes);
      if (thread.data()?.lastMessageAt === data.sentAt && thread.data()?.lastSenderId === uid) tx.update(threadRef, { lastMessageText: changes.text.slice(0, 180) });
      for (const copy of prepared.copies) {
        const row = copy.snapshot.data();
        if (row?.visible && row.lastMessageAt === data.sentAt && data.sentAt > Number(row.deletedBefore || 0)) tx.update(copy.ref, { preview: changes.text.slice(0, 180) });
      }
      return { success: true, message: { ...data, ...changes, id: messageId, jobTitle: job.title } };
    });
  })
});
module.exports.syncJobLabels = syncJobLabels;
