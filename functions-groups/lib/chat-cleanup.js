const { FieldPath } = require('firebase-admin/firestore');
const { inboxRef } = require('./dms');
const DAY = 86400000;
const CHAT_RETENTION_DAYS = 5;
const terminal = app => ['rejected', 'withdrawn'].includes(app.status);

function createChatCleanup() {
  // One bounded pass over old records. This also repairs applications whose messages
  // were already deleted by the old cleaner but which still appear in Applied.
  async function migrateLegacy(db) {
    const stateRef = db.collection('system').doc('rejectedWithdrawnCleanupV1');
    const state = (await stateRef.get()).data() || {};
    if (state.complete) return;
    let query = db.collectionGroup('applications').orderBy(FieldPath.documentId()).limit(200);
    if (state.cursor) query = query.startAfter(db.doc(state.cursor));
    const page = await query.get();
    for (const doc of page.docs) {
      await db.runTransaction(async tx => {
        const current = await tx.get(doc.ref);
        if (!current.exists || current.data().expiredApplication) return;
        const app = current.data();
        if (!terminal(app)) {
          if (app.chatDeleteAfter || app.chatCleanupPending) tx.update(doc.ref, { chatDeleteAfter: null, chatCleanupPending: false });
          return;
        }
        // Rejection/withdrawal starts its own full retention period, even if the
        // job had already closed the conversation at an earlier date.
        let started = Number(app.status === 'withdrawn' ? app.withdrawnAt : app.decidedAt) || Number(app.chatReadOnlyAt) || 0;
        if (!started && app.chatDeleteAfter) {
          started = Number(app.status === 'withdrawn' ? app.withdrawnAt : app.decidedAt) || Number(app.chatDeleteAfter) - 5 * DAY;
        }
        if (!started && app.chatDeletedAt && terminal(app)) started = Number(app.chatDeletedAt) - CHAT_RETENTION_DAYS * DAY;
        if (started > 0) tx.update(doc.ref, {
          chatReadOnlyAt: started,
          chatDeleteAfter: started + CHAT_RETENTION_DAYS * DAY,
          ...(app.chatDeletedAt && terminal(app) ? { chatCleanupPending: true } : {})
        });
      });
    }
    await stateRef.set({ complete: page.docs.length < 200, cursor: page.docs.at(-1)?.ref.path || null, updatedAt: Date.now() });
  }

  async function cleanup(db, now, summary) {
    const query = db.collectionGroup('applications')
      .where('chatDeleteAfter', '<', now).orderBy('chatDeleteAfter');
    let cursor, completed = 0;
    for (let page = 0; page < 10 && completed < 200; page++) {
      const snapshot = await (cursor ? query.startAfter(cursor) : query).limit(200).get();
      for (const doc of snapshot.docs) {
        if (completed >= 200) break;
        const claimed = await db.runTransaction(async tx => {
          const current = await tx.get(doc.ref);
          if (!current.exists) return null;
          const app = current.data();
          if (!terminal(app)) return null;
          if (app.expiredApplication) return null;
          const started = Number(app.status === 'withdrawn' ? app.withdrawnAt : app.decidedAt) || Number(app.chatReadOnlyAt) || 0;
          if ((Number(app.openReports) || 0) > 0 || !started || started + CHAT_RETENTION_DAYS * DAY >= now) return null;
          const jobId = app.jobId || doc.ref.path.split('/')[1];
          const applicantId = app.applicantId || doc.id;
          const jobRef = db.collection('jobs').doc(jobId), job = await tx.get(jobRef);
          // Claim before deleting messages, so reopening/sending cannot race the purge.
          tx.update(doc.ref, { chatDeletedAt: Number(app.chatDeletedAt) || now, chatDeleteAfter: started + CHAT_RETENTION_DAYS * DAY, chatCleanupPending: true });
          return { jobId, applicantId, posterId: app.posterId || job.data()?.posterId, jobRef };
        });
        if (!claimed) continue;
        const { jobId, applicantId, posterId, jobRef } = claimed;
        await db.recursiveDelete(jobRef.collection('threads').doc(applicantId));
        const batch = db.batch();
        batch.delete(inboxRef(db, applicantId, jobId, applicantId));
        if (posterId) batch.delete(inboxRef(db, posterId, jobId, applicantId));
        await batch.commit();
        await db.runTransaction(async tx => {
          const current = await tx.get(doc.ref), job = await tx.get(jobRef);
          if (!current.exists) return;
          const app = current.data();
          if (!job.exists) tx.delete(doc.ref);
          else if (terminal(app)) {
            // Minimal deduplication marker: no resume, name, messages or job snapshot.
            tx.set(doc.ref, { jobId, applicantId, posterId: posterId || '', status: app.status,
              chatDeletedAt: app.chatDeletedAt, chatDeleteAfter: null, expiredApplication: true });
          } else tx.update(doc.ref, { chatCleanupPending: false, chatReadOnlyAt: null });
        });
        completed++;
      }
      if (snapshot.docs.length < 200) break;
      cursor = snapshot.docs.at(-1);
    }
    summary.chatsDeleted = (summary.chatsDeleted || 0) + completed;
  }
  return { migrateLegacy, cleanup };
}
module.exports = { CHAT_RETENTION_DAYS, createChatCleanup };
