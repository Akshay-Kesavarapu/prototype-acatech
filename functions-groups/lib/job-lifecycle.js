const { FieldPath } = require('firebase-admin/firestore');
const { HttpsError } = require('firebase-functions/v2/https');
const { loadActiveProfile, writeAudit } = require('./guards');
const active = app => ['applied', 'accepted'].includes(app.status);
const { inboxRef } = require('./dms');
const { jobExpired } = require('./retention');
const { purgeJobAttachment } = require('./file-cleanup');

module.exports = ({ notify, bucketName }) => {
  const eachPage = async (query, visit) => {
    let cursor;
    do {
      const page = await (cursor ? query.startAfter(cursor) : query).limit(100).get();
      for (const doc of page.docs) await visit(doc);
      cursor = page.docs.length === 100 ? page.docs.at(-1).ref : null;
    } while (cursor);
  };
  const drop = async (db, refs) => {
    for (let i = 0; i < refs.length; i += 400) { const batch = db.batch(); refs.slice(i, i + 400).forEach(ref => batch.delete(ref)); await batch.commit(); }
  };
  const runDeletion = async (db, jobId) => {
    const taskRef = db.collection('jobDeletions').doc(jobId), task = await taskRef.get();
    if (!task.exists) return;
    const data = task.data(), jobRef = db.collection('jobs').doc(jobId);
    const tell = async (uid, applicationRef = null) => db.runTransaction(async tx => {
      const marker = taskRef.collection('notified').doc(uid);
      const [liveTask, sent, application] = await Promise.all([tx.get(taskRef), tx.get(marker), applicationRef ? tx.get(applicationRef) : Promise.resolve(null)]);
      if (!liveTask.exists || liveTask.data().purged || sent.exists || (application && (!application.exists || !active(application.data())))) return;
      tx.create(marker, { sent: true });
      notify(tx, db, uid, { type: 'job_removed', forPoster: uid === data.posterId, title: uid === data.posterId ? 'Your job was removed' : 'Job removed',
        message: `${data.title || 'Job posting'} · Job ID: ${jobId} was permanently removed${data.reason ? `. ${data.reason}` : '.'}`, jobId, jobTitle: data.title || 'Job posting' });
    });
    if (data.notifyUsers && !data.notified && !data.purged) {
      await tell(data.posterId);
      await eachPage(jobRef.collection('applications').orderBy(FieldPath.documentId()), doc => tell(doc.data().applicantId || doc.id, doc.ref));
      await db.runTransaction(async tx => {
        if ((await tx.get(taskRef)).exists) tx.update(taskRef, { notified: true });
      });
    }
    // Owner rule (1 Jan 2027): a job's reports go with the job. When a person removed the job
    // (poster or staff), anyone whose report was still open is told the job was removed; the
    // 60-day clean-up removes them silently.
    await eachPage(db.collection('reports').where('jobId', '==', jobId).orderBy(FieldPath.documentId()), async report => {
      const r = report.data();
      if (data.notifyUsers && r.status === 'open' && r.reporterId) {
        await db.runTransaction(async tx => {
          const marker = taskRef.collection('notified').doc(`report_${report.id}`);
          const [liveTask, sent] = await Promise.all([tx.get(taskRef), tx.get(marker)]);
          if (!liveTask.exists || liveTask.data().purged || sent.exists) return;
          tx.create(marker, { sent: true });
          notify(tx, db, r.reporterId, { type: 'report_resolved', title: 'Your report was reviewed',
            message: `Thank you. We reviewed your report about ${data.title || 'a job'}: the job was removed.`, jobId });
        });
      }
      await report.ref.delete();
    });
    // The removal flag blocks new applications/messages while this retryable purge runs.
    if (data.attachmentPath) await purgeJobAttachment(db, bucketName, data.attachmentPath);
    // Older preference-only inbox documents do not have a jobId field.
    const removeCopies = doc => drop(db, [inboxRef(db, data.posterId, jobId, doc.id), inboxRef(db, doc.id, jobId, doc.id)]);
    await eachPage(jobRef.collection('applications').orderBy(FieldPath.documentId()), removeCopies);
    await eachPage(jobRef.collection('threads').orderBy(FieldPath.documentId()), removeCopies);
    await eachPage(db.collectionGroup('jobChats').where('jobId', '==', jobId).orderBy(FieldPath.documentId()), doc => doc.ref.delete());
    await db.recursiveDelete(jobRef);
    if (data.groupId) {
      const groupRef = db.collection('groups').doc(data.groupId);
      await db.runTransaction(async tx => {
        const group = await tx.get(groupRef);
        const latest = await tx.get(db.collection('jobs').where('groupId', '==', data.groupId).where('removed', '==', false).orderBy('createdAt', 'desc').limit(1));
        if (group.exists) tx.update(groupRef, { lastPostAt: latest.docs[0]?.data().createdAt || null, lastPostTitle: latest.docs[0]?.data().title || '', updatedAt: Date.now() });
      });
    }
    await drop(db, [db.collection('feeds').doc('jobs'), db.collection('feeds').doc('groups'), ...(data.groupId ? [db.collection('feeds').doc(`group_${data.groupId}`)] : [])]);
    // Stop concurrent retries from notifying again while their checkpoints are removed.
    await db.runTransaction(async tx => {
      if ((await tx.get(taskRef)).exists) tx.update(taskRef, { purged: true });
    });
    await db.recursiveDelete(taskRef);
  };
  const remove = async (db, options) => {
    const { jobId, uid, byStaff, auto, reason, actor } = options;
    const ref = db.collection('jobs').doc(jobId), taskRef = db.collection('jobDeletions').doc(jobId);
    const result = await db.runTransaction(async tx => {
      if (!auto) await loadActiveProfile(uid, tx);
      const job = await tx.get(ref), task = await tx.get(taskRef);
      if (!job.exists && !task.exists) return { id: jobId, removed: true, purged: true };
      const data = job.exists ? job.data() : task.data();
      const groupRef = data.groupId ? db.collection('groups').doc(data.groupId) : null;
      const group = groupRef ? await tx.get(groupRef) : null;
      const poster = auto?.quietSince ? await tx.get(db.collection('users').doc(data.posterId)) : null;
      if (!auto && !byStaff && data.posterId !== uid) throw new HttpsError('permission-denied', 'Only the poster or staff can remove this job.');
      if (auto?.quietSince && (data.posterDeletionPending || ['deletion_pending', 'deleting'].includes(poster?.data()?.status))) return null;
      if (auto?.quietSince && !data.removed && (Number(data.lastActivity) || 0) > auto.quietSince) return null;
      // 60-day clean-up: activity that happened after the scan keeps the job (checked atomically).
      if (auto?.recheckExpiry && !data.removed && !jobExpired(data)) return null;
      if (job.exists && !data.removed) {
        tx.update(ref, { removed: true, closed: true, removedAt: Date.now(), updatedAt: Date.now() });
        if (group?.exists) tx.update(groupRef, { postCount: Math.max(0, Number(group.data().postCount || 0) - 1), updatedAt: Date.now() });
      }
      if (!task.exists) {
        tx.create(taskRef, { posterId: data.posterId, title: data.title || '', groupId: data.groupId || null,
          reason: reason || (auto?.quietSince || auto?.recheckExpiry ? 'Removed after 60 days without activity.' : 'Removed by the poster.'), attachmentPath: data.attachment?.path || '', createdAt: Number(data.removedAt) || Date.now(), notifyUsers: !auto, notified: false });
        if (byStaff) await writeAudit(tx, { actor, action: 'removeJob', targetType: 'job', targetId: jobId, detail: { reason, posterId: data.posterId } });
      }
      return { id: jobId, removed: true, removedAt: Date.now(), purged: true, attachment: null };
    });
    if (!result) return null;
    await runDeletion(db, jobId);
    return result;
  };
  const posterWaiting = async (db, uid, pending) => {
    await eachPage(db.collection('jobs').where('posterId', '==', uid).orderBy(FieldPath.documentId()), async doc => {
      await db.runTransaction(async tx => {
        const user = await tx.get(db.collection('users').doc(uid)), current = await tx.get(doc.ref);
        if (!user.exists || !current.exists || current.data().removed || (pending ? user.data().status !== 'deletion_pending' : user.data().status !== 'active')) return;
        const job = current.data();
        if (pending) tx.update(doc.ref, { closed: true, posterDeletionPending: true, posterDeletionAfter: user.data().deleteAfter,
          closedBeforePosterDeletion: job.posterDeletionPending ? Boolean(job.closedBeforePosterDeletion) : Boolean(job.closed), updatedAt: Date.now() });
        else if (job.posterDeletionPending) tx.update(doc.ref, { closed: jobExpired(job) || Boolean(job.closedBeforePosterDeletion), posterDeletionPending: false, posterDeletionAfter: null, closedBeforePosterDeletion: null, updatedAt: Date.now() });
      });
      await eachPage(doc.ref.collection('applications').orderBy(FieldPath.documentId()), async app => db.runTransaction(async tx => {
        const user = await tx.get(db.collection('users').doc(uid)), job = await tx.get(doc.ref), current = await tx.get(app.ref);
        if (!user.exists || !job.exists || job.data().removed || !current.exists || (pending && !active(current.data())) || (pending ? user.data().status !== 'deletion_pending' : user.data().status !== 'active')) return;
        const noticeKey = user.data().deletionRequestedAt;
        if (pending && current.data().posterDeletionNoticeKey === noticeKey) return;
        if (!pending && !current.data().posterDeletionPending) return;
        tx.update(app.ref, { posterDeletionPending: pending, posterDeletionAfter: pending ? user.data().deleteAfter : null,
          ...(pending ? { posterDeletionNoticeKey: noticeKey } : {}) });
        if (active(current.data())) notify(tx, db, current.data().applicantId || app.id, { type: 'poster_account_deletion', title: pending ? 'Job closed temporarily' : 'Poster kept their account',
          message: `${job.data().title || 'Job posting'} · Job ID: ${doc.id}. ${pending ? 'The poster has requested account deletion. This job is closed during the 7-day waiting period.' : 'The poster kept their account. Check the job for its current status.'}`, jobId: doc.id });
      }));
    });
    await drop(db, [db.collection('feeds').doc('jobs')]);
    await db.runTransaction(async tx => {
      const ref = db.collection('users').doc(uid), user = await tx.get(ref);
      if (user.exists && user.data().status === (pending ? 'deletion_pending' : 'active')) tx.update(ref, { jobClosurePending: false });
    });
  };
  return { remove, runDeletion, posterWaiting };
};
