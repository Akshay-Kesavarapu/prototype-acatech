const { inboxRef } = require('./dms');
const { DAY, millis, all, attempt, jobDeadline } = require('./retention');
const { prepareRelease } = require('./interview-release');
const CHAT_RETENTION_DAYS = 5;
const terminal = app => ['rejected', 'withdrawn'].includes(app.status);
function createChatCleanup() {
  async function cleanup(db, now, summary, { deep = true } = {}) {
    // Daily: only rejected/withdrawn applications (a collection-group lookup). Monthly: every
    // application, which also clears stale timers left on active ones by older versions.
    const source = deep ? db.collectionGroup('applications') : db.collectionGroup('applications').where('status', 'in', ['rejected', 'withdrawn']);
    for await (const doc of all(source)) {
      const match = doc.ref.path.match(/^jobs\/([^/]+)\/applications\/([^/]+)$/);
      if (!match) continue;
      const [, jobId, applicantId] = match;
      const app = doc.data(), jobRef = db.collection('jobs').doc(jobId);
      const started = millis(app.status === 'withdrawn' ? app.withdrawnAt : app.decidedAt) || millis(app.chatReadOnlyAt) || millis(app.appliedAt) || millis(doc.createTime);
      const expiry = started + CHAT_RETENTION_DAYS * DAY;
      if (!terminal(app)) {
        if (app.chatDeleteAfter || app.chatCleanupPending) await attempt(summary, doc.ref.path, null, () => doc.ref.update({ chatDeleteAfter: null, chatCleanupPending: false }));
        continue;
      }
      if (!app.expiredApplication && expiry > now) {
        await attempt(summary, doc.ref.path, expiry, () => db.runTransaction(async tx => {
          const current = await tx.get(doc.ref);
          const release = await prepareRelease(tx, jobRef, applicantId, now);
          if (!current.exists || !terminal(current.data())) return;
          release();
          if (current.data().chatDeleteAfter !== expiry) tx.update(doc.ref, { chatDeleteAfter: expiry });
        }));
        continue;
      }
      await attempt(summary, doc.ref.path, expiry, async () => {
        const claimed = await db.runTransaction(async tx => {
          const current = await tx.get(doc.ref), job = await tx.get(jobRef);
          if (!current.exists || !terminal(current.data())) return null;
          const release = await prepareRelease(tx, jobRef, applicantId, now);
          const data = current.data();
          const start = millis(data.status === 'withdrawn' ? data.withdrawnAt : data.decidedAt) || millis(data.chatReadOnlyAt) || millis(data.appliedAt) || millis(doc.createTime);
          if (!data.expiredApplication && start + CHAT_RETENTION_DAYS * DAY > now) return null;
          release();
          tx.update(doc.ref, { chatDeletedAt: millis(data.chatDeletedAt) || now, chatCleanupPending: true, chatDeleteAfter: start + CHAT_RETENTION_DAYS * DAY });
          return { posterId: data.posterId || job.data()?.posterId, status: data.status };
        });
        if (!claimed) return;
        await db.recursiveDelete(jobRef.collection('threads').doc(applicantId));
        await jobRef.collection('interviewBookings').doc(applicantId).delete();
        await inboxRef(db, applicantId, jobId, applicantId).delete();
        if (claimed.posterId) await inboxRef(db, claimed.posterId, jobId, applicantId).delete();
        await db.runTransaction(async tx => {
          const current = await tx.get(doc.ref), job = await tx.get(jobRef);
          if (!current.exists || !terminal(current.data())) return;
          // An identifier-only receipt prevents reapplying after a final decision.
          // It contains no application, resume, name, message or booking, and is
          // deleted with the job at its fixed deadline.
          if (job.exists) tx.set(jobRef.collection('applicationReceipts').doc(applicantId), { status: current.data().status, expiresAt: jobDeadline(job.data()) });
          tx.delete(doc.ref);
        });
        summary.chatsDeleted = (summary.chatsDeleted || 0) + 1;
      });
    }
  }
  return { cleanup };
}
module.exports = { CHAT_RETENTION_DAYS, createChatCleanup };
