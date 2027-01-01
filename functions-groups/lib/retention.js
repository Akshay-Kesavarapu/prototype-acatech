const { FieldPath } = require('firebase-admin/firestore');
const { HttpsError } = require('firebase-functions/v2/https');
const DAY = 86400000;
const millis = value => {
  const number = Number(value?.toMillis?.() ?? value);
  return Number.isFinite(number) ? number : typeof value === 'string' ? Date.parse(value) || 0 : 0;
};
const cacheBirth = (data, doc) => {
  const dates = [millis(doc.createTime), millis(data.builtAt)].filter(n => n > 0);
  return millis(data.cacheCreatedAt) || (dates.length ? Math.min(...dates) : 0);
};
const firstPublication = job => {
  const dates = [job.firstPostedAt, ...(Array.isArray(job.postedTimes) ? job.postedTimes : []), job.createdAt].map(millis).filter(n => n > 0);
  return dates.length ? Math.min(...dates) : millis(job.lastActivity);
};
// Owner rule (1 Jan 2027): a job is removed after 60 days WITHOUT ACTIVITY. Activity = the
// job being posted or reposted, a new application, the poster accepting/rejecting an
// applicant, or the poster sending interview slots. Chat messages and free edits are NOT
// activity. Each activity stores lastActivity and expiresAt = lastActivity + 60 days
// (jobActivity below); the deadline is the latest of those, so older records migrate safely.
const JOB_QUIET_MS = 60 * DAY;
const lastJobActivity = job => {
  const dates = [job.lastActivity, job.firstPostedAt, job.createdAt, ...(Array.isArray(job.postedTimes) ? job.postedTimes : [])].map(millis).filter(n => n > 0);
  return dates.length ? Math.max(...dates) : 0;
};
const jobDeadline = job => {
  const last = lastJobActivity(job);
  return Math.max(last ? last + JOB_QUIET_MS : 0, millis(job.expiresAt));
};
const jobActivity = now => ({ lastActivity: now, expiresAt: now + JOB_QUIET_MS });
const jobExpired = (job, now = Date.now()) => !jobDeadline(job) || jobDeadline(job) <= now;
const assertJobLive = job => {
  if (job.removed || jobExpired(job)) throw new HttpsError('failed-precondition', 'This job has expired or was removed.', { reason: 'JOB_EXPIRED' });
};
// Time budget for the nightly clean-up: each step gets a share of the run. Scans stop early
// when the share is used up (every action is safe to repeat), and the rest waits for the next
// run, so a slow step can no longer starve the steps after it.
const budget = { until: Infinity, hit: false };
const setBudget = until => { budget.until = until; budget.hit = false; };
const outOfTime = () => {
  if (Date.now() < budget.until) return false;
  budget.hit = true;
  return true;
};
const budgetHit = () => budget.hit;
async function* documents(query) {
  let cursor;
  for (;;) {
    if (outOfTime()) return;
    const page = await (cursor ? query.startAfter(cursor) : query).limit(200).get();
    for (const doc of page.docs) {
      if (outOfTime()) return;
      yield doc;
    }
    if (page.docs.length < 200) return;
    cursor = page.docs.at(-1);
  }
}
const all = collection => documents(collection.orderBy(FieldPath.documentId()));
async function attempt(summary, path, expiry, action) {
  try { await action(); return true; }
  catch (error) {
    summary.failed ||= [];
    summary.failed.push(path);
    console.error(JSON.stringify({ severity: 'ERROR', event: 'overdue_purge', path, expiresAt: expiry || null,
      message: String(error.message || error) }));
    return false;
  }
}
module.exports = { DAY, JOB_QUIET_MS, millis, cacheBirth, firstPublication, lastJobActivity, jobActivity, jobDeadline, jobExpired, assertJobLive, documents, all, attempt, setBudget, outOfTime, budgetHit };
