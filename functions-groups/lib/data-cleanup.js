const { getAuth } = require('firebase-admin/auth');
const { FieldValue } = require('firebase-admin/firestore');
const { DAY, millis, cacheBirth, all, attempt } = require('./retention');

async function trimNotifications(db, uid, now) {
  const root = db.collection('notifications').doc(uid);
  // Transaction query also detects concurrent inserts and updates of consolidated notices.
  return db.runTransaction(async tx => {
    const items = await tx.get(root.collection('items'));
    const created = doc => millis(doc.data().createdAt) || millis(doc.createTime);
    const keep = items.docs.filter(doc => created(doc) > now - 30 * DAY)
      .sort((a, b) => created(b) - created(a) || b.id.localeCompare(a.id)).slice(0, 50);
    const ids = new Set(keep.map(doc => doc.id));
    // Normal callers leave at most 50 items. Large legacy collections are pruned in
    // bounded transactions by the caller, with the counter computed on retained items.
    const remove = items.docs.filter(doc => !ids.has(doc.id)).slice(0, 400);
    remove.forEach(doc => tx.delete(doc.ref));
    keep.filter(doc => !millis(doc.data().createdAt)).forEach(doc => tx.update(doc.ref, { createdAt: created(doc) }));
    tx.set(root, { unread: keep.filter(doc => doc.data().read !== true).length }, { merge: true });
    return { more: remove.length === 400, removed: remove.length };
  });
}

module.exports = function dataCleanup() {
  async function cleanup(db, now, summary) {
    const steps = [
      ['notifications', async () => {
        const owners = new Set();
        for await (const item of all(db.collectionGroup('items'))) {
          const match = item.ref.path.match(/^notifications\/([^/]+)\/items\/[^/]+$/);
          if (match) owners.add(match[1]);
        }
        for (const uid of owners) await attempt(summary, `notifications/${uid}`, now - 30 * DAY, async () => {
          let result;
          do { result = await trimNotifications(db, uid, now); } while (result.more);
        });
      }],
      ['reports', async () => {
        for await (const doc of all(db.collection('reports'))) {
          const data = doc.data(), submitted = millis(data.submittedAt) || millis(data.createdAt) || millis(doc.createTime);
          const expiry = submitted + 180 * DAY;
          if (expiry > now) continue;
          await attempt(summary, doc.ref.path, expiry, async () => db.runTransaction(async tx => {
            const current = await tx.get(doc.ref);
            if (!current.exists) return;
            const report = current.data();
            if ((millis(report.submittedAt) || millis(report.createdAt) || millis(doc.createTime)) + 180 * DAY > now) return;
            const appRef = report.targetType === 'chat' && report.jobId && report.applicantId
              ? db.collection('jobs').doc(report.jobId).collection('applications').doc(report.applicantId) : null;
            const app = appRef ? await tx.get(appRef) : null;
            if (app?.exists && report.status === 'open') tx.update(appRef, { openReports: Math.max(0, (Number(app.data().openReports) || 0) - 1) });
            tx.delete(doc.ref);
          }));
        }
      }],
      ['learningHistory', async () => {
        for await (const doc of all(db.collectionGroup('learningHistory'))) {
          const expiry = (millis(doc.data().completedAt) || millis(doc.createTime)) + 365 * DAY;
          if (expiry <= now) await attempt(summary, doc.ref.path, expiry, () => doc.ref.delete());
        }
      }],
      ['feeds', async () => {
        for await (const doc of all(db.collection('feeds'))) {
          const expiry = cacheBirth(doc.data(), doc) + DAY;
          if (expiry <= now) await attempt(summary, doc.ref.path, expiry, () => doc.ref.delete());
        }
      }],
      ['processing', async () => {
        // These records contain progress, not financial receipts, wallet state or
        // authorization. Losing them safely restarts a source-driven scan.
        for (const query of [db.collection('pendingIntents'), db.collection('system'), db.collectionGroup('dmState'), db.collectionGroup('groupActivity'), db.collectionGroup('intents')]) {
          for await (const doc of all(query)) {
            const data = doc.data();
            if (doc.ref.path.startsWith('system/') && !['orphanFilesCleanup', 'orphanFileDocumentsCleanup', 'rejectedWithdrawnCleanupV1'].includes(doc.id) && !data.processingCreatedAt) continue;
            const start = millis(data.processingCreatedAt) || millis(data.createdAt) || (doc.ref.path.includes('/groupActivity/') ? Number(String(data.key || '').split('_')[0]) : 0) || millis(doc.createTime);
            const completed = millis(data.completedAt) || (data.complete === true ? millis(data.updatedAt) || start : 0);
            const expiry = Math.min(start + 30 * DAY, completed ? completed + 7 * DAY : Infinity);
            if (expiry <= now) await attempt(summary, doc.ref.path, expiry, () => doc.ref.path.startsWith('pendingIntents/') && doc.ref.path.split('/').length === 2 ? doc.ref.delete() : db.recursiveDelete(doc.ref));
            else if (!data.processingCreatedAt) await attempt(summary, doc.ref.path, expiry, () => doc.ref.set({ processingCreatedAt: start }, { merge: true }));
          }
        }
      }],
      ['securityMarkers', async () => {
        for await (const doc of all(db.collection('accountDeletions'))) {
          const data = doc.data(), deletedAt = millis(data.deletedAt) || millis(data.updatedAt);
          if (data.status !== 'deleted' || deletedAt + 30 * DAY > now) continue;
          await attempt(summary, doc.ref.path, deletedAt + 30 * DAY, async () => {
            try {
              await getAuth().getUser(doc.id);
              throw new Error('Auth account still exists; security marker requires investigation.');
            } catch (error) { if (error.code !== 'auth/user-not-found') throw error; }
            await db.runTransaction(async tx => {
              const current = await tx.get(doc.ref);
              if (current.exists && current.data().status === 'deleted' && (millis(current.data().deletedAt) || millis(current.data().updatedAt)) + 30 * DAY <= now) tx.delete(doc.ref);
            });
          });
        }
      }],
      ['jobDeletionTasks', async () => {
        // This is only retry bookkeeping. Removed jobs remain discoverable by their
        // own removed flag, missing-parent children by reconciliation, and uploads by
        // the bucket sweep, even after these checkpoints expire.
        for await (const doc of all(db.collection('jobDeletions'))) {
          const expiry = (millis(doc.data().createdAt) || millis(doc.createTime)) + 30 * DAY;
          if (expiry <= now) await attempt(summary, doc.ref.path, expiry, () => db.recursiveDelete(doc.ref));
        }
      }]
    ];
    for (const [name, step] of steps) await attempt(summary, `retention/${name}`, null, step);
  }
  async function alertFailures(db, now, summary) {
    if (!summary.failed.length) return;
    const staff = await db.collection('users').where('role', 'in', ['admin', 'super-admin']).get();
    for (const doc of staff.docs) {
      if (doc.data().status !== 'active') continue;
      const ref = db.collection('notifications').doc(doc.id).collection('items').doc(`cleanup_${Math.floor(now / DAY)}`);
      await db.runTransaction(async tx => {
        const previous = await tx.get(ref);
        tx.set(ref, { id: ref.id, userId: doc.id, type: 'cleanup_failure', title: 'Data cleanup needs attention',
          message: `${summary.failed.length} cleanup item(s) failed. Check overdue_purge errors in Cloud Logging.`, read: false, createdAt: now });
        if (!previous.exists || previous.data().read) tx.set(db.collection('notifications').doc(doc.id), { unread: FieldValue.increment(1) }, { merge: true });
      });
    }
  }
  return { cleanup, alertFailures };
};
module.exports.trimNotifications = trimNotifications;
