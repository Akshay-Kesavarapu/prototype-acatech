// Read-only diagnostic. Uses the existing Firebase CLI login, not service-account keys.
// Writes only a local, aggregate report. Does not invoke application callables.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { getGlobalDefaultAccount } = require('firebase-tools/lib/auth');
const { requireAuth } = require('firebase-tools/lib/requireAuth');
const { Client } = require('firebase-tools/lib/apiv2');
const project = 'hiretrainers-acatechnologies';
const resource = `projects/${project}/databases/(default)`;
const root = `/v1/${resource}/documents`;
const db = new Client({ urlPrefix: 'https://firestore.googleapis.com' });
const reportPath = path.join(os.tmpdir(), 'hiretrainers-firestore-audit.json');
let auditReport;
const valueOf = value => {
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('booleanValue' in value) return value.booleanValue;
  if ('nullValue' in value) return null;
  if ('timestampValue' in value) return value.timestampValue;
  if ('arrayValue' in value) return (value.arrayValue.values || []).map(valueOf);
  if ('mapValue' in value) return fieldsOf(value.mapValue.fields || {});
  return value.stringValue || '';
};
const fieldsOf = fields => Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, valueOf(value)]));
const decode = doc => ({ path: doc.name.split('/documents/')[1], data: fieldsOf(doc.fields || {}), updatedAt: doc.updateTime });
const rowsOf = body => (Array.isArray(body) ? body : [body]);
const projectFields = fields => ({ fields: fields.map(fieldPath => ({ fieldPath })) });
const filter = (fieldPath, value, op = 'EQUAL') => ({ fieldFilter: { field: { fieldPath }, op, value: typeof value === 'boolean' ? { booleanValue: value } : { stringValue: value } } });
const order = (fieldPath, direction = 'ASCENDING') => ({ field: { fieldPath }, direction });
const hash = text => createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
async function query(collection, fields, parent = root, allDescendants = false) {
  const docs = [];
  let cursor;
  do {
    const q = { from: [{ collectionId: collection, allDescendants }], orderBy: [order('__name__')], limit: 200,
      ...(fields ? { select: projectFields(fields) } : {}), ...(cursor ? { startAt: { values: [{ referenceValue: cursor }], before: false } } : {}) };
    const body = rowsOf((await db.post(`${parent}:runQuery`, { structuredQuery: q })).body);
    const page = body.filter(row => row.document).map(row => row.document);
    docs.push(...page.map(decode));
    cursor = page.length === 200 ? page.at(-1).name : null;
    if (docs.length >= 10000 && cursor) throw new Error(`Audit limit reached for ${collection}; no partial result will be certified.`);
  } while (cursor);
  return docs;
}
async function count(collection, parent = root, allDescendants = false) {
  const body = rowsOf((await db.post(`${parent}:runAggregationQuery`, { structuredAggregationQuery: {
    structuredQuery: { from: [{ collectionId: collection, allDescendants }] }, aggregations: [{ alias: 'n', count: {} }]
  } })).body);
  return Number(body.find(row => row.result)?.result.aggregateFields.n.integerValue || 0);
}
async function explain(label, collection, filters, ordering, parent = root) {
  const q = { from: [{ collectionId: collection }], limit: 10,
    ...(ordering.length ? { orderBy: ordering.map(([field, direction]) => order(field, direction)) } : {}) };
  if (filters.length) q.where = filters.length === 1 ? filters[0] : { compositeFilter: { op: 'AND', filters } };
  const response = rowsOf((await db.post(`${parent}:runQuery`, { structuredQuery: q, explainOptions: { analyze: false } })).body);
  return { label, indexes: response.find(row => row.explainMetrics)?.explainMetrics.planSummary.indexesUsed || [] };
}
async function main() {
  await requireAuth({ project, nonInteractive: true, ...(getGlobalDefaultAccount() || {}) });
  const report = auditReport = { checkedAt: new Date().toISOString(), project, readOnly: true };
  const collections = (await db.post(`${root}:listCollectionIds`, { pageSize: 1000 })).body;
  report.collectionCounts = {};
  for (const name of collections.collectionIds || []) report.collectionCounts[name] = await count(name);
  report.descendantCounts = {};
  for (const name of ['files', 'items', 'ledger', 'applications', 'threads', 'messages', 'jobChats', 'dmState', 'learningHistory', 'interviewSlots', 'interviewBookings']) {
    report.descendantCounts[name] = await count(name, root, true);
  }
  const indexes = (await db.get(`/v1/${resource}/collectionGroups/-/indexes`)).body;
  report.indexes = (indexes.indexes || []).map(index => ({ collection: index.name.split('/collectionGroups/')[1].split('/')[0], id: index.name.split('/').at(-1), state: index.state, scope: index.queryScope, fields: index.fields }));
  report.fieldIndexes = {};
  for (const [collection, field] of [['jobChats', 'jobId'], ['jobs', 'removed']]) {
    report.fieldIndexes[`${collection}.${field}`] = (await db.get(`/v1/${resource}/collectionGroups/${collection}/fields/${field}`)).body.indexConfig;
  }
  const functions = (await new Client({ urlPrefix: 'https://cloudfunctions.googleapis.com' }).get(`/v2/projects/${project}/locations/-/functions`)).body;
  report.functions = (functions.functions || []).map(fn => ({ name: fn.name.split('/').at(-1), state: fn.state, updatedAt: fn.updateTime }));
  report.deployedArchives = [];
  for (const name of ['dailyCleanup', 'getMyJobApplications', 'syncMyAccount', 'createStaffAccount']) {
    const fn = (functions.functions || []).find(item => item.buildConfig?.entryPoint === name);
    const source = fn?.buildConfig?.source?.storageSource;
    if (!source) continue;
    try {
      const response = await new Client({ urlPrefix: 'https://storage.googleapis.com' }).get(`/storage/v1/b/${source.bucket}/o/${encodeURIComponent(source.object)}?alt=media&generation=${source.generation}`, { responseType: 'stream', resolveOnHTTPError: true });
      if (response.status >= 400) throw new Error(`Source archive request returned HTTP ${response.status}`);
      const file = path.join(os.tmpdir(), `hiretrainers-audit-${name}.zip`);
      const chunks = [];
      for await (const chunk of response.body) chunks.push(chunk);
      fs.writeFileSync(file, Buffer.concat(chunks));
      report.deployedArchives.push({ function: name, file });
    } catch (error) { report.deployedArchives.push({ function: name, error: error.message }); }
  }
  const profiles = await query('profiles');
  const profileSummary = { documents: profiles.length, matchingUsers: 0, missingUsers: 0, fields: new Set(), profileOnlyFields: new Set(), differentFields: new Set(), populatedProfileOnlyFields: {}, latestUpdate: '' };
  for (const doc of profiles) {
    const uid = doc.path.split('/')[1];
    let user;
    try { user = decode((await db.get(`${root}/users/${uid}`)).body); }
    catch (error) { if (error.status !== 404 && !/404|not found/i.test(error.message)) throw error; }
    user ? profileSummary.matchingUsers++ : profileSummary.missingUsers++;
    for (const [key, value] of Object.entries(doc.data)) {
      profileSummary.fields.add(key);
      if (user && !(key in user.data)) {
        profileSummary.profileOnlyFields.add(key);
        if (value !== null && value !== '' && (!Array.isArray(value) || value.length)) profileSummary.populatedProfileOnlyFields[key] = (profileSummary.populatedProfileOnlyFields[key] || 0) + 1;
      }
      else if (user && JSON.stringify(value) !== JSON.stringify(user.data[key])) profileSummary.differentFields.add(key);
    }
    if (doc.updatedAt > profileSummary.latestUpdate) profileSummary.latestUpdate = doc.updatedAt;
  }
  report.profiles = { ...profileSummary, fields: [...profileSummary.fields], profileOnlyFields: [...profileSummary.profileOnlyFields], differentFields: [...profileSummary.differentFields] };
  const userIds = new Set((await query('users', ['uid'])).map(doc => doc.path.split('/')[1]));
  const walletOwners = (await query('wallets', ['uid'])).map(doc => doc.path.split('/')[1]);
  const missingOwners = walletOwners.filter(uid => !userIds.has(uid));
  report.walletOwnership = { wallets: walletOwners.length, withoutUserProfile: missingOwners.length };
  if (missingOwners.length) {
    try {
      const lookup = await new Client({ urlPrefix: 'https://identitytoolkit.googleapis.com' }).post(`/v1/projects/${project}/accounts:lookup`, { localId: missingOwners });
      report.walletOwnership.withoutProfileButAuthExists = (lookup.body.users || []).length;
      report.walletOwnership.withoutProfileOrAuth = missingOwners.length - (lookup.body.users || []).length;
    } catch (error) { report.walletOwnership.authCheckError = error.message; }
  }
  const groups = await query('groups', ['name']);
  const groupNames = await query('groupNames', ['groupId']);
  const groupIds = new Set(groups.map(doc => doc.path.split('/')[1]));
  report.groupNameReservations = { documents: groupNames.length, orphaned: groupNames.filter(doc => !groupIds.has(doc.data.groupId)).length,
    groupsWithoutReservation: [...groupIds].filter(id => !groupNames.some(doc => doc.data.groupId === id)).length };
  const feeds = await query('feeds', ['builtAt', 'items']);
  report.feeds = feeds.map(doc => ({ id: doc.path.split('/')[1], itemCount: Array.isArray(doc.data.items) ? doc.data.items.length : 0, builtAt: doc.data.builtAt }));
  report.system = (await query('system')).map(doc => ({ id: doc.path.split('/')[1], fields: Object.keys(doc.data) }));
  const jobs = await query('jobs', ['title', 'posterId', 'removed', 'removedAt', 'closed', 'posterDeletionPending']);
  const jobMap = new Map(jobs.map(doc => [doc.path.split('/')[1], doc.data]));
  const apps = await query('applications', ['jobId', 'applicantId', 'posterId', 'status', 'appliedAt', 'decidedAt', 'withdrawnAt', 'chatReadOnlyAt', 'chatDeleteAfter', 'chatDeletedAt', 'openReports', 'posterDeletionPending'], root, true);
  const now = Date.now();
  const terminal = apps.filter(doc => ['rejected', 'withdrawn'].includes(doc.data.status));
  report.applications = { total: apps.length, terminal: terminal.length, statuses: {}, terminalDetails: [] };
  for (const app of apps) report.applications.statuses[app.data.status] = (report.applications.statuses[app.data.status] || 0) + 1;
  for (const doc of terminal) {
    const a = doc.data, parent = `${root}/jobs/${a.jobId}/threads/${a.applicantId || doc.path.split('/').at(-1)}`;
    const job = jobMap.get(a.jobId);
    report.applications.terminalDetails.push({ jobTitle: job?.title || '(job missing)', jobSuffix: a.jobId?.slice(-8), status: a.status,
      appliedAt: a.appliedAt, decidedAt: a.decidedAt || null, withdrawnAt: a.withdrawnAt || null, chatReadOnlyAt: a.chatReadOnlyAt || null,
      chatDeleteAfter: a.chatDeleteAfter || null, chatDeletedAt: a.chatDeletedAt || null, openReports: a.openReports || 0,
      overdue: Number(a.chatDeleteAfter) > 0 && Number(a.chatDeleteAfter) < now, jobExists: !!job, jobRemoved: !!job?.removed,
      posterDeletionPending: !!(a.posterDeletionPending || job?.posterDeletionPending), messageCount: await count('messages', parent) });
  }
  const inboxes = await query('jobChats', ['jobId', 'applicantId', 'visible', 'deletedBefore'], root, true);
  const appKeys = new Set(apps.map(doc => `${doc.data.jobId}/${doc.data.applicantId || doc.path.split('/').at(-1)}`));
  report.inboxes = { total: inboxes.length, missingJobId: inboxes.filter(doc => !doc.data.jobId).length,
    danglingWithJobId: inboxes.filter(doc => doc.data.jobId && (!jobMap.has(doc.data.jobId) || !appKeys.has(`${doc.data.jobId}/${doc.data.applicantId}`))).length };
  const requests = await query('trainingRequests', ['status', 'trainingId']);
  const trainings = await query('trainings', ['endAt']);
  const trainingIds = new Set(trainings.map(doc => doc.path.split('/')[1]));
  report.trainingHistory = { requests: requests.length, approved: requests.filter(doc => doc.data.status === 'approved').length,
    approvedWithoutTraining: requests.filter(doc => doc.data.status === 'approved' && !trainingIds.has(doc.data.trainingId)).length };
  const scheduler = await new Client({ urlPrefix: 'https://cloudscheduler.googleapis.com' }).get(`/v1/projects/${project}/locations/asia-south1/jobs`);
  report.schedules = (scheduler.body.jobs || []).filter(job => /cleanup/i.test(job.name)).map(job => ({ name: job.name.split('/').at(-1), schedule: job.schedule, timeZone: job.timeZone, state: job.state, lastAttemptTime: job.lastAttemptTime, lastStatus: job.status }));
  let logs = { body: { entries: [] } };
  if (process.argv.includes('--skip-logs')) report.cleanupLogsSkipped = true;
  else {
    try {
      logs = await new Client({ urlPrefix: 'https://logging.googleapis.com' }).post('/v2/entries:list', {
        resourceNames: [`projects/${project}`], filter: 'resource.type="cloud_run_revision" AND (resource.labels.service_name="dailycleanup" OR resource.labels.service_name="cleanupexpiredcontent") AND timestamp>="2026-12-20T00:00:00Z"', orderBy: 'timestamp desc', pageSize: 80
      });
    } catch (error) { report.cleanupLogsError = error.message; }
  }
  report.cleanupLogs = (logs.body.entries || []).filter(entry => entry.jsonPayload?.message || entry.textPayload).map(entry => ({ timestamp: entry.timestamp, service: entry.resource?.labels.service_name, severity: entry.severity,
    message: entry.jsonPayload?.message || entry.textPayload, details: entry.jsonPayload ? Object.fromEntries(Object.entries(entry.jsonPayload).filter(([key]) => !['message', 'logging.googleapis.com/diagnostic'].includes(key))) : undefined }));
  const gid = [...groupIds][0] || 'missing', uid = jobs[0]?.data.posterId || 'missing';
  report.queryPlans = [];
  const plans = [
    ['staff open jobs', 'jobs', [filter('removed', false), filter('closed', false)], [['createdAt', 'DESCENDING']]],
    ['posted jobs', 'jobs', [filter('posterId', uid)], [['createdAt', 'DESCENDING']]],
    ['group posts', 'jobs', [filter('groupId', gid), filter('removed', false)], [['createdAt', 'DESCENDING']]],
    ['group changes', 'jobs', [filter('groupId', gid), { fieldFilter: { field: { fieldPath: 'updatedAt' }, op: 'GREATER_THAN', value: { integerValue: '0' } } }], []],
    ['reports queue', 'reports', [filter('status', 'open')], [['createdAt', 'DESCENDING']]],
    ['training request queue', 'trainingRequests', [filter('status', 'pending')], [['createdAt', 'DESCENDING']]]
  ];
  for (const args of plans) {
    try { report.queryPlans.push(await explain(...args)); }
    catch (error) { report.queryPlans.push({ label: args[0], error: error.message }); }
  }
  if (inboxes.length) {
    report.queryPlans.push(await explain('DM inbox', 'jobChats', [filter('visible', true)], [['pinned', 'DESCENDING'], ['lastMessageAt', 'DESCENDING']], `${root}/${inboxes[0].path.split('/jobChats/')[0]}`));
  }
  report.frontend = [];
  for (const file of ['index.html', 'app.js', 'api.js', 'auth.js', 'dms.js', 'group-tools.js', 'interviews.js']) {
    const response = await fetch(`https://akshay-kesavarapu.github.io/prototype-acatech/${file}`);
    const source = await response.text();
    report.frontend.push({ file, status: response.status, matchesLocal: hash(source) === hash(fs.readFileSync(path.join(__dirname, '..', file), 'utf8')),
      profilesCollectionReference: /collection\s*\([^)]*['"]profiles['"]/.test(source) });
  }
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ checkedAt: report.checkedAt, reportPath, collectionCounts: report.collectionCounts, profiles: report.profiles,
    terminalApplications: report.applications.terminal, terminalChatDeleted: report.applications.terminalDetails.filter(a => a.chatDeletedAt).length,
    terminalOverdue: report.applications.terminalDetails.filter(a => a.overdue).length, queryPlans: report.queryPlans, schedules: report.schedules, frontend: report.frontend }, null, 2));
}
main().catch(error => {
  if (auditReport) fs.writeFileSync(reportPath, JSON.stringify({ ...auditReport, incomplete: true, error: error.message }, null, 2));
  console.error(JSON.stringify({ error: error.message, status: error.status || error.statusCode, reportPath })); process.exitCode = 1;
});
