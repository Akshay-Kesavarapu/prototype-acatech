const { all, attempt, millis } = require('./retention');
const { preserveTrainingRecords, compactRequest } = require('./training-deletion');
// Reconcile partial deletes independently of queues. Firestore permits children
// beneath a missing parent, including a missing thread document.
async function cleanup(db, now, summary) {
  const checkedJobs = new Set(), checkedTrainings = new Set();
  for (const name of ['applications', 'threads', 'messages', 'interviewSlots', 'interviewPrivate', 'interviewBookings', 'applicationReceipts', 'enrollments', 'private', 'payments']) {
    for await (const doc of all(db.collectionGroup(name))) {
      const match = doc.ref.path.match(/^(jobs|trainings)\/([^/]+)\//);
      if (!match) continue;
      const [, area, id] = match, checked = area === 'jobs' ? checkedJobs : checkedTrainings;
      if (checked.has(id)) continue;
      checked.add(id);
      const ref = db.collection(area).doc(id);
      await attempt(summary, ref.path, millis(doc.createTime), async () => {
        if ((await ref.get()).exists) return;
        if (area === 'trainings') {
          await preserveTrainingRecords(db, ref);
        }
        await db.recursiveDelete(ref);
      });
    }
  }
  for await (const doc of all(db.collectionGroup('jobChats'))) {
    await attempt(summary, doc.ref.path, now, async () => {
      const row = doc.data(), length = Number(doc.id.split('_')[0]), prefix = String(length).length + 1;
      const jobId = row.jobId || (length > 0 ? doc.id.slice(prefix, prefix + length) : '');
      if (!jobId) { await doc.ref.delete(); return; }
      const applicantId = row.applicantId || (length > 0 ? doc.id.slice(prefix + length + 1) : '');
      const job = await db.collection('jobs').doc(jobId).get();
      const app = applicantId ? await db.collection('jobs').doc(jobId).collection('applications').doc(applicantId).get() : null;
      const uid = doc.ref.path.split('/')[1], owner = await db.collection('users').doc(uid).get();
      if (!owner.exists || !job.exists || (app && !app.exists)) await doc.ref.delete();
    });
  }
  for await (const doc of all(db.collection('trainingRequests').where('status', '==', 'approved'))) {
    const data = doc.data();
    if (!data.trainingId || data.courseDeletedAt) continue;
    await attempt(summary, doc.ref.path, now, async () => {
      if (!(await db.collection('trainings').doc(data.trainingId).get()).exists) await compactRequest(db, doc.ref, data.trainingId);
    });
  }
  for await (const doc of all(db.collection('notifications'))) {
    await attempt(summary, doc.ref.path, now, async () => {
      if (!(await db.collection('users').doc(doc.id).get()).exists) await db.recursiveDelete(doc.ref);
    });
  }
  // Notification fanout can overlap account deletion. Do not leave a new root
  // behind after that account's normal deletion pass has already completed.
  const checkedOwners = new Set();
  for await (const doc of all(db.collectionGroup('items'))) {
    const match = doc.ref.path.match(/^notifications\/([^/]+)\/items\//);
    if (!match || checkedOwners.has(match[1])) continue;
    const uid = match[1]; checkedOwners.add(uid);
    await attempt(summary, `notifications/${uid}`, now, async () => {
      if (!(await db.collection('users').doc(uid).get()).exists) await db.recursiveDelete(db.collection('notifications').doc(uid));
    });
  }
}
module.exports = { cleanup };
