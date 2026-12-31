const { getFirestore, FieldPath, FieldValue } = require('firebase-admin/firestore');
const { HttpsError } = require('firebase-functions/v2/https');
const { requireVerified, loadActiveProfile } = require('./guards');
const { jobExpired } = require('./retention');
const keyOf = (jobId, applicantId) => `${jobId.length}_${jobId}_${applicantId}`;
const inboxRef = (db, uid, jobId, applicantId) => db.collection('users').doc(uid).collection('jobChats').doc(keyOf(jobId, applicantId));

async function prepareInbox(tx, db, jobId, applicantId, posterId) {
  const ids = [...new Set([applicantId, posterId])];
  const copies = await Promise.all(ids.map(async uid => ({ uid, ref: inboxRef(db, uid, jobId, applicantId), snapshot: await tx.get(inboxRef(db, uid, jobId, applicantId)) })));
  return { copies, sentAt: Math.max(Date.now(), ...copies.map(copy => Number(copy.snapshot.data()?.deletedBefore || 0) + 1)) };
}
function writeInbox(tx, prepared, jobId, applicantId, job, application, text, at) {
  for (const copy of prepared.copies) {
    const previous = copy.snapshot.data() || {};
    if (Number(previous.lastMessageAt) > at) continue;
    const visible = at > Number(previous.deletedBefore || 0) && !application.chatDeletedAt;
    tx.set(copy.ref, { jobId, applicantId, posterId: job.posterId, jobTitle: job.title || application.jobTitle || 'Job posting',
      otherId: copy.uid === applicantId ? job.posterId : applicantId,
      otherName: copy.uid === applicantId ? job.posterName || 'Job poster' : application.applicantName || 'Applicant',
      lastMessageAt: at, preview: visible ? String(text || '').slice(0, 180) : '', visible,
      pinned: previous.pinned === true, muted: previous.muted === true }, { merge: true });
  }
}

module.exports = function dmFunctions({ onCall, cleanId, loadThread, publicApplication }) {
  const coordinates = request => ({ jobId: cleanId(request.data?.jobId, 'job'), applicantId: cleanId(request.data?.applicantId, 'applicant') });
  return {
    getMyJobChats: onCall(async request => {
      const uid = requireVerified(request), profile = await loadActiveProfile(uid), db = getFirestore();
      // Upgrade existing chats in bounded batches, including interview-only threads.
      const stateRef = db.collection('users').doc(uid).collection('dmState').doc('index');
      const progress = (await stateRef.get()).data() || { phase: 0, cursor: null };
      if (progress.phase < 2) {
        let query = db.collectionGroup('applications').where(progress.phase === 0 ? 'applicantId' : 'posterId', '==', uid).orderBy(FieldPath.documentId());
        if (progress.cursor) query = query.startAfter(progress.cursor);
        const page = await query.limit(100).get();
        for (let i = 0; i < page.docs.length; i += 10) await Promise.all(page.docs.slice(i, i + 10).map(async doc => {
          const app = doc.data(), jobId = app.jobId || doc.ref.parent.parent.id, applicantId = app.applicantId || doc.id;
          if (!app.posterId || !applicantId) return;
          await db.runTransaction(async tx => {
            const job = await tx.get(db.collection('jobs').doc(jobId));
            const thread = await tx.get(db.collection('jobs').doc(jobId).collection('threads').doc(applicantId));
            if (!job.exists || jobExpired(job.data()) || !thread.exists || !Number(thread.data().lastMessageAt)) return;
            const prepared = await prepareInbox(tx, db, jobId, applicantId, job.data().posterId);
            writeInbox(tx, prepared, jobId, applicantId, job.data(), app, thread.data().lastMessageText || 'Open conversation', thread.data().lastMessageAt);
          });
        }));
        if (page.docs.length === 100) progress.cursor = page.docs.at(-1).ref.path;
        else { progress.phase++; progress.cursor = null; }
        await stateRef.set({ ...progress, processingCreatedAt: progress.processingCreatedAt || Date.now(), ...(progress.phase === 2 ? { completedAt: Date.now() } : {}) });
      }
      let query = db.collection('users').doc(uid).collection('jobChats').where('visible', '==', true)
        .orderBy('pinned', 'desc').orderBy('lastMessageAt', 'desc').orderBy(FieldPath.documentId(), 'desc');
      const cursor = request.data?.cursor;
      if (cursor) {
        if (typeof cursor.pinned !== 'boolean' || !Number.isFinite(cursor.at) || typeof cursor.id !== 'string' || !/^[A-Za-z0-9_-]{1,600}$/.test(cursor.id)) throw new HttpsError('invalid-argument', 'Invalid chats cursor.');
        query = query.startAfter(cursor.pinned, cursor.at, cursor.id);
      }
      const page = await query.limit(51).get(), docs = page.docs.slice(0, 50), last = docs.at(-1), chats = [];
      for (const doc of docs) {
        const row = doc.data();
        const app = await db.collection('jobs').doc(row.jobId).collection('applications').doc(row.applicantId).get();
        const job = await db.collection('jobs').doc(row.jobId).get();
        if (!job.exists || job.data().removed || jobExpired(job.data()) || !app.exists || app.data().chatDeletedAt) { await doc.ref.set({ visible: false }, { merge: true }); continue; }
        chats.push({ id: doc.id, ...row, jobTitle: job.data().title || row.jobTitle, blocked: (profile.blocked || []).includes(row.otherId) });
      }
      return { success: true, indexing: progress.phase < 2, chats,
        nextCursor: page.docs.length > 50 ? { pinned: last.data().pinned, at: last.data().lastMessageAt, id: last.id } : null };
    }),
    getJobChat: onCall(async request => {
      const uid = requireVerified(request); await loadActiveProfile(uid);
      const { jobId, applicantId } = coordinates(request), db = getFirestore();
      const { job, application } = await loadThread({ get: ref => ref.get() }, db, uid, jobId, applicantId);
      return { success: true, job: { ...job, id: jobId }, application: publicApplication(applicantId, application) };
    }),
    setJobChatPreference: onCall(async request => {
      const uid = requireVerified(request), { jobId, applicantId } = coordinates(request), db = getFirestore();
      const fields = ['pinned', 'muted'].filter(key => request.data?.[key] !== undefined);
      if (!fields.length || fields.some(key => typeof request.data[key] !== 'boolean')) throw new HttpsError('invalid-argument', 'Invalid chat preference.');
      return db.runTransaction(async tx => {
        await loadActiveProfile(uid, tx);
        await loadThread(tx, db, uid, jobId, applicantId);
        const ref = inboxRef(db, uid, jobId, applicantId), copy = await tx.get(ref);
        const changes = Object.fromEntries(fields.map(key => [key, request.data[key]]));
        tx.set(ref, changes, { merge: true });
        return { success: true, pinned: changes.pinned ?? copy.data()?.pinned ?? false, muted: changes.muted ?? copy.data()?.muted ?? false };
      });
    }),
    deleteJobChat: onCall(async request => {
      const uid = requireVerified(request), { jobId, applicantId } = coordinates(request), db = getFirestore();
      if (request.data?.confirm !== true) throw new HttpsError('invalid-argument', 'Confirm permanent deletion of your chat history.');
      return db.runTransaction(async tx => {
        await loadActiveProfile(uid, tx);
        const { threadRef } = await loadThread(tx, db, uid, jobId, applicantId);
        const thread = await tx.get(threadRef), ref = inboxRef(db, uid, jobId, applicantId), copy = await tx.get(ref);
        const note = db.collection('notifications').doc(uid).collection('items').doc(`chat_${jobId}_${applicantId}`), notice = await tx.get(note);
        const deletedBefore = Math.max(Date.now(), Number(thread.data()?.lastMessageAt || 0), Number(copy.data()?.deletedBefore || 0));
        tx.set(ref, { deletedBefore, visible: false, pinned: false, preview: '' }, { merge: true });
        if (notice.exists && notice.data().read !== true) {
          tx.update(note, { read: true });
          tx.set(db.collection('notifications').doc(uid), { unread: FieldValue.increment(-1) }, { merge: true });
        }
        return { success: true, deletedBefore };
      });
    })
  };
};
module.exports.inboxRef = inboxRef;
module.exports.prepareInbox = prepareInbox;
module.exports.writeInbox = writeInbox;
