// Clear legacy saved keys at startup so an old browser does not keep ghost users
['ht_state', 'ht_current_user', 'ht_view'].forEach(k => { try { localStorage.removeItem(k); } catch(e) {} });

/* ── HireTrainers Application ───────────────────────────────────────────────── */
'use strict';

// ── List cache (owner decision on freshness) ─────────────────────────────────
// Other people's changes show within: job posts 2 min (1 min server + 1 min here),
// groups list 5 min (2 min server + 3 min here). Your own actions show immediately.
// Kept in sessionStorage so a page reload does not fetch everything again; it is
// cleared when the tab closes or you sign out.
// Personal lists stay fresh for 10 minutes: the "lists changed" marker makes them stale at once
// when something actually happens to this person (smart refresh, 1 Jan 2027).
const LIST_CACHE_MS = { jobs: 60 * 1000, groups: 3 * 60 * 1000, personal: 10 * 60 * 1000 };
let listCache = { uid: null, jobsPage: null, groupsAt: 0, myJobsAt: 0, groupFeeds: {} };

function listCacheKey(uid) { return `ht_lists_v1_${uid}`; }

function rememberJobs(list) {
  if (!Array.isArray(list) || !list.length) return;
  const byId = new Map((STATE.jobs || []).map(j => [j.id, j]));
  list.forEach(j => byId.set(j.id, { ...(byId.get(j.id) || {}), ...j }));
  STATE.jobs = [...byId.values()];
}

function saveListCache() {
  if (!listCache.uid) return;
  try {
    sessionStorage.setItem(listCacheKey(listCache.uid), JSON.stringify({
      listCache, jobs: STATE.jobs || [], groups: STATE.groups || []
    }));
  } catch (e) { /* storage full or blocked: the cache is optional */ }
}

function restoreListCache(uid) {
  if (listCache.uid === uid) return;
  listCache = { uid, jobsPage: null, groupsAt: 0, myJobsAt: 0, groupFeeds: {} };
  try {
    const saved = JSON.parse(sessionStorage.getItem(listCacheKey(uid)) || 'null');
    if (saved && saved.listCache && saved.listCache.uid === uid) {
      listCache = saved.listCache;
      if (Array.isArray(saved.jobs)) rememberJobs(saved.jobs);
      if (Array.isArray(saved.groups) && saved.groups.length) STATE.groups = saved.groups;
    }
  } catch (e) { /* ignore a damaged cache */ }
}

function clearListCache() {
  try {
    Object.keys(sessionStorage).filter(k => k.startsWith('ht_lists_v1_')).forEach(k => sessionStorage.removeItem(k));
  } catch (e) { /* ignore */ }
  listCache = { uid: null, jobsPage: null, groupsAt: 0, myJobsAt: 0, groupFeeds: {} };
}

const isFresh = (at, ms) => at && Date.now() - at < ms;

let jobsPageError = '';
let jobsRefreshing = false;
// The newest 10 jobs; older pages already loaded with "Load next 10" are kept.
// Returns true when the list changed.
async function ensureJobsPage({ force = false } = {}) {
  const session = STATE;
  const old = listCache.jobsPage;
  if (!force && old && isFresh(old.at, LIST_CACHE_MS.jobs)) return false;
  const res = await API.getJobsPage();
  if (STATE !== session) return false;
  if (!res.ok) { jobsPageError = res.error || 'Could not load jobs.'; return !old; }
  jobsPageError = '';
  const previousJobs = JSON.stringify((STATE.jobs || []).filter(j => res.jobs.some(n => n.id === j.id)));
  rememberJobs(res.jobs);
  const updatedJobs = JSON.stringify((STATE.jobs || []).filter(j => res.jobs.some(n => n.id === j.id)));
  const ids = res.jobs.map(j => j.id);
  // Older pages are kept only below the newest page (a job closed or removed in the newest
  // part is dropped because the server no longer sends it).
  const oldest = res.jobs.length ? Math.min(...res.jobs.map(j => Number(j.createdAt) || 0)) : Infinity;
  const byId = new Map((STATE.jobs || []).map(j => [j.id, j]));
  const lastId = res.jobs.at(-1)?.id || '';
  const keepOlder = old && res.nextCursor ? old.ids.filter(id => {
    const at = Number(byId.get(id)?.createdAt) || 0;
    return !ids.includes(id) && (at < oldest || (at === oldest && id < lastId));
  }) : [];
  const before = old ? old.ids.join(',') : '';
  listCache.jobsPage = { ids: [...ids, ...keepOlder], nextCursor: keepOlder.length ? old.nextCursor : res.nextCursor, at: Date.now(), displayPage: old?.displayPage || 0, filterKey: old?.filterKey };
  saveListCache();
  return listCache.jobsPage.ids.join(',') !== before || !old || previousJobs !== updatedJobs;
}

// My sent and received applications, refreshed when older than a minute.
let applicationsAt = 0;
async function ensureApplications({ force = false } = {}) {
  const session = STATE;
  if (!force && isFresh(applicationsAt, LIST_CACHE_MS.personal)) return false;
  const applications = await API.getApplications();
  if (STATE !== session) return false;
  if (!Array.isArray(applications)) return false;
  const before = JSON.stringify(STATE.applications || []);
  STATE.applications = applications;
  applicationsAt = Date.now();
  return JSON.stringify(applications) !== before;
}

// "Load next 10" on the Jobs page.
async function loadMoreJobs() {
  const session = STATE;
  const page = listCache.jobsPage;
  if (!page || !page.nextCursor || page.loading) return;
  page.loading = true;
  const res = await API.getJobsPage(page.nextCursor);
  if (STATE !== session) return;
  page.loading = false;
  if (!res.ok) { toast(res.error, 'error'); return; }
  rememberJobs(res.jobs);
  page.ids = [...page.ids, ...res.jobs.map(j => j.id).filter(id => !page.ids.includes(id))];
  page.nextCursor = res.nextCursor;
  saveListCache();
}

let groupsRefreshing = false;
async function ensureGroups({ force = false } = {}) {
  const session = STATE;
  if (!force && isFresh(listCache.groupsAt, LIST_CACHE_MS.groups) && (STATE.groups || []).length) return;
  const groups = await API.getGroups();
  if (STATE !== session) return false;
  if (!Array.isArray(groups)) return false;
  const changed = JSON.stringify(STATE.groups || []) !== JSON.stringify(groups);
  STATE.groups = groups;
  listCache.groupsAt = Date.now();
  saveListCache();
  return changed;
}

async function ensureMyJobs({ force = false } = {}) {
  const session = STATE;
  if (!force && isFresh(listCache.myJobsAt, LIST_CACHE_MS.personal)) return;
  const jobs = await API.getMyJobs();
  if (STATE !== session) return false;
  if (!Array.isArray(jobs)) return null;
  const previousIds = JSON.stringify(listCache.myJobIds || []);
  const before = JSON.stringify((STATE.jobs || []).filter(j => jobs.some(n => n.id === j.id)));
  rememberJobs(jobs);
  listCache.myJobIds = jobs.map(j => j.id);
  if (selectedPostingId && !listCache.myJobIds.includes(selectedPostingId)) selectedPostingId = null;
  const after = JSON.stringify((STATE.jobs || []).filter(j => jobs.some(n => n.id === j.id)));
  listCache.myJobsAt = Date.now();
  saveListCache();
  return before !== after || previousIds !== JSON.stringify(listCache.myJobIds);
}

// What the feed shows, to tell whether a refresh changed anything.
function groupFeedSignature(gid) {
  const feed = listCache.groupFeeds[gid];
  if (!feed) return '';
  const byId = new Map((STATE.jobs || []).map(j => [j.id, j]));
  return feed.ids.map(id => `${id}:${byId.get(id)?.updatedAt || 0}:${byId.get(id)?.removed ? 1 : 0}`).join(',');
}
const groupFeedErrors = {};

async function ensureGroupFeed(gid, { force = false } = {}) {
  const session = STATE;
  const feed = listCache.groupFeeds[gid];
  if (!force && feed && isFresh(feed.at, LIST_CACHE_MS.jobs)) return false;
  const before = groupFeedSignature(gid);
  const res = await API.getGroupJobs(gid);
  if (STATE !== session) return false;
  if (!res.ok) {
    if (res.joinRequired) {
      const group = (STATE.groups || []).find(g => g.id === gid);
      if (group && group.joined !== false) { group.joined = false; saveListCache(); return true; }
      return false;
    }
    // Shown in the group with a "Try again" button (only when nothing is loaded yet).
    if (!feed) { groupFeedErrors[gid] = res.error || 'Could not load posts.'; return true; }
    return false;
  }
  delete groupFeedErrors[gid];
  rememberJobs(res.jobs);
  const ids = res.jobs.map(j => j.id);
  // Keep older posts already loaded by scrolling up; refresh only the newest part.
  // Only posts older than the newest part are kept (a removed newer post must disappear).
  const oldestNew = res.jobs.length ? Math.min(...res.jobs.map(j => Number(j.createdAt) || 0)) : Infinity;
  const knownJobs = new Map((STATE.jobs || []).map(j => [j.id, j]));
  const lastId = res.jobs.at(-1)?.id || '';
  const keepOlder = feed && feed.ids && res.nextCursor
    ? feed.ids.filter(id => {
      const at = Number(knownJobs.get(id)?.createdAt) || 0;
      return !ids.includes(id) && (at < oldestNew || (at === oldestNew && id < lastId));
    }) : [];
  listCache.groupFeeds[gid] = {
    ids: [...ids, ...keepOlder],
    nextCursor: keepOlder.length ? feed.nextCursor : res.nextCursor,
    at: Date.now()
  };
  saveListCache();
  return groupFeedSignature(gid) !== before;
}

// Scrolling up in a group: 10 older posts.
async function loadOlderGroupPosts(gid) {
  const session = STATE;
  const feed = listCache.groupFeeds[gid];
  if (!feed || !feed.nextCursor || feed.loading) return false;
  feed.loading = true;
  const res = await API.getGroupJobs(gid, feed.nextCursor);
  if (STATE !== session) return false;
  feed.loading = false;
  if (!res.ok) { toast(res.error, 'error'); return false; }
  rememberJobs(res.jobs);
  feed.ids = [...feed.ids, ...res.jobs.map(j => j.id).filter(id => !feed.ids.includes(id))];
  feed.nextCursor = res.nextCursor;
  saveListCache();
  return true;
}

// A job I just posted shows at once in the Jobs list and its group (no waiting for caches).
// After a repost: the same job moves to the newest place in the cached lists.
function showMyRepostedJob(job) {
  rememberJobs([job]);
  if (Array.isArray(listCache.myJobIds) && !listCache.myJobIds.includes(job.id)) listCache.myJobIds.unshift(job.id);
  if (listCache.jobsPage) listCache.jobsPage.ids = [job.id, ...listCache.jobsPage.ids.filter(id => id !== job.id)];
  const feed = job.groupId && listCache.groupFeeds[job.groupId];
  if (feed) feed.ids = [job.id, ...feed.ids.filter(id => id !== job.id)];
  const group = (STATE.groups || []).find(g => g.id === job.groupId);
  if (group) {
    group.lastPostTitle = job.title;
    group.lastPostAt = job.createdAt;
  }
  saveListCache();
}

// Free, once every 2 hours (owner decision).
const REPOST_GAP_MS = 2 * 60 * 60 * 1000;

// Every time a job was posted (first post, then reposts). Old jobs have only createdAt.
// Jobs this person applied to earlier whose application was later cleaned up (5 days after a
// rejection or withdrawal). The server keeps a no-reapply receipt, so the Apply link is
// replaced by "You applied earlier". Remembered per account on this device.
function appliedEarlierKey() { return `ht_applied_earlier_${me()?.id || ''}`; }
function appliedEarlier(jobId) {
  try { return JSON.parse(localStorage.getItem(appliedEarlierKey()) || '[]').includes(jobId); } catch { return false; }
}
function rememberAppliedEarlier(jobId) {
  try {
    const ids = JSON.parse(localStorage.getItem(appliedEarlierKey()) || '[]').filter(id => id !== jobId);
    localStorage.setItem(appliedEarlierKey(), JSON.stringify([...ids, jobId].slice(-500)));
  } catch { /* storage full or blocked: the server still refuses a second application */ }
}

function postedTimesOf(job) {
  const times = Array.isArray(job.postedTimes) ? job.postedTimes.map(Number).filter(Number.isFinite) : [];
  return times.length ? times : [Number(job.createdAt) || 0];
}

function waitText(ms) {
  const minutes = Math.ceil(ms / 60000);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

// The Repost button above the group's send button: pick one of your own jobs in this group.
async function openRepostPicker(gid) {
  const user = me();
  if ((await ensureMyJobs({ force: true })) === null) {
    toast('Could not load your jobs. Check your connection and try again.', 'error');
    return;
  }
  const mine = (STATE.jobs || [])
    .filter(j => j.posterId === user.id && j.groupId === gid && !j.removed && (!listCache.myJobIds || listCache.myJobIds.includes(j.id)))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  const rows = mine.map(j => {
    const wait = (Number(j.createdAt) || 0) + REPOST_GAP_MS - Date.now();
    return `
      <div class="repost-pick-row">
        <div style="min-width:0;flex:1;">
          <div class="repost-pick-title">${jobLabelHtml(j)}</div>
          <div class="text-xs text-muted">Last posted ${timeAgo(j.createdAt)}${j.closed ? ' · closed (reposting reopens it)' : ''}</div>
        </div>
        ${wait > 0
          ? `<span class="text-xs text-muted" style="white-space:nowrap;">In ${waitText(wait)}</span>`
          : `<button class="btn btn-sm btn-primary repost-pick-btn" data-jid="${j.id}">Repost</button>`}
      </div>`;
  }).join('');

  showModal({
    title: 'Repost a job',
    body: mine.length
      ? `<div class="text-sm text-muted" style="margin-bottom:10px;">The same job is posted again at the bottom of this group. Applicants and chats stay. Free, once every 2 hours.</div>${rows}`
      : '<div class="text-sm text-muted">You have no jobs in this group yet.</div>',
    actions: [{ id: 'close', label: 'Close', cls: 'btn-ghost' }]
  });

  document.querySelectorAll('.repost-pick-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      document.querySelectorAll('.repost-pick-btn').forEach(b => { b.disabled = true; });
      const res = await API.repostJob(btn.dataset.jid);
      if (!res.ok) {
        toast(res.error, 'error');
        document.querySelectorAll('.repost-pick-btn').forEach(b => { b.disabled = false; });
        return;
      }
      btn.closest('.modal-overlay')?.remove();
      showMyRepostedJob(res.job);
      saveState();
      toast(res.reopened ? 'Job reposted and open for applications again' : 'Job reposted', 'success');
      render();
    });
  });
}

// Long text shows its start with "Read more", like WhatsApp. Nothing is cut on the server:
// the character limits stay the same.
const READ_MORE_CHARS = 350;
const READ_MORE_LINES = 7;
function readMoreHtml(text) {
  const value = String(text || '');
  let cut = value.length > READ_MORE_CHARS ? READ_MORE_CHARS : -1;
  let lineBreaks = 0;
  for (let i = 0; i < value.length && (cut < 0 || i < cut); i++) {
    if (value[i] === '\n' && ++lineBreaks >= READ_MORE_LINES) { cut = i; break; }
  }
  if (cut < 0) return escHtml(value);
  return `<span class="rm-short">${escHtml(value.slice(0, cut).trimEnd())}… </span><span class="rm-full" hidden>${escHtml(value)}</span><button type="button" class="read-more-btn">Read more</button>`;
}
document.addEventListener('click', e => {
  const btn = e.target && e.target.closest ? e.target.closest('.read-more-btn') : null;
  if (!btn) return;
  e.preventDefault();
  e.stopPropagation();
  const box = btn.parentElement;
  box.querySelector('.rm-short')?.remove();
  const full = box.querySelector('.rm-full');
  if (full) full.hidden = false;
  btn.remove();
});

function showMyNewJob(job) {
  rememberJobs([job]);
  if (Array.isArray(listCache.myJobIds) && !listCache.myJobIds.includes(job.id)) listCache.myJobIds.unshift(job.id);
  if (listCache.jobsPage) listCache.jobsPage.ids = [job.id, ...listCache.jobsPage.ids.filter(id => id !== job.id)];
  const feed = job.groupId && listCache.groupFeeds[job.groupId];
  if (feed) feed.ids = [job.id, ...feed.ids.filter(id => id !== job.id)];
  const group = (STATE.groups || []).find(g => g.id === job.groupId);
  if (group) {
    group.lastPostTitle = job.title;
    group.lastPostAt = job.createdAt;
    group.postCount = (Number(group.postCount) || 0) + 1;
  }
  saveListCache();
}

// ── Server State Synchronizer ────────────────────────────────────────────────
// Only one load runs at a time: callers during a load share its result.
let syncInFlight = null;
function syncStateFromApi() {
  if (!syncInFlight) {
    const pending = runSyncStateFromApi().finally(() => { if (syncInFlight === pending) syncInFlight = null; });
    syncInFlight = pending;
  }
  return syncInFlight;
}

async function runSyncStateFromApi() {
  const session = STATE;
  if (!window.API) return;
  const user = await API.getCurrentUser();
  if (STATE !== session) return;
  // Nothing to load before sign-in (this used to cause "Please sign in first" errors).
  if (!user) return;
  restoreListCache(user.id);
  if (user) {
    currentUserId = user.id;
    if (!STATE.users) STATE.users = [];
    const uIdx = STATE.users.findIndex(u => u.id === user.id);
    if (uIdx !== -1) STATE.users[uIdx] = user;
    else STATE.users.push(user);

    
    // Sync wallet from Firebase
    const wRes = await API.getWallet(user.id);
    if (STATE !== session) return;

    if (wRes && wRes.ok) {
      user.coins = wRes.coins;

      const stateUser = STATE.users.find(u => u.id === user.id);
      if (stateUser) stateUser.coins = wRes.coins;

      STATE.ledger = wRes.ledger || [];
      API.setCurrentUser(user);
    }


    // Enrolments are loaded by loadMyLearning() below.
  }

      // Sync private Resume Drive from Firebase
    try {
      const driveFiles = await API.getDriveFiles();
      if (STATE !== session) return;

      if (Array.isArray(driveFiles)) {
        STATE.driveFiles = [
          ...(STATE.driveFiles || []).filter(
            file => file.ownerId !== user.id
          ),
          ...driveFiles
        ];
      }
    } catch (error) {
      console.error("Drive synchronization failed:", error);
    }

  const [trainings] = await Promise.all([
    API.getTrainings(),
    isStaff(me()) ? ensureJobsPage() : false,
    ensureGroups(),
    ensureMyJobs()
  ]);
  if (STATE !== session) return;
  if (Array.isArray(trainings)) STATE.trainings = trainings;
  await loadMyLearning();
  if (STATE !== session) return;

  // Applications I sent and applications to my jobs (server is the only source).
  const applications = await API.getApplications();
  if (STATE !== session) return;
  if (Array.isArray(applications)) { STATE.applications = applications; applicationsAt = Date.now(); }
}


// ═══════════════════════════════════════════════════════════════════════════════
// DATA MODEL SPECIFICATION (for reference and future Flutter implementation)
// ═══════════════════════════════════════════════════════════════════════════════
// trainings[]: {
//   id: string,
//   title: string,
//   summary: string,
//   description: string,
//   outcomes: string[],
//   audience: string,
//   prerequisites: string,
//   demoUrl: string,
//   trainer: {
//     name: string,
//     role: string,
//     company: string,
//     years: number | string,
//     bio: string,
//     skills: string[],
//     linkedinUrl: string,
//     photoUrl: string
//   },
//   sessions: [{
//     title: string,
//     date: string,      // YYYY-MM-DD
//     startAt: number,   // timestamp in ms (IST)
//     endAt: number,     // timestamp in ms (IST)
//     startStr: string,  // HH:MM
//     endStr: string,    // HH:MM
//     topics: string[]
//   }],
//   priceInr: number,    // 0 = Free
//   seats: number | null,// null = unlimited
//   enrolledCount: number,
//   enrolBy: string | number,
//   refundPolicy: string,
//   status: 'published' | 'draft' | 'hidden',
//   createdBy: string
// }
//
// privateLinks: { [trainingId: string]: string }
//   // Read ONLY when enrolments[trainingId + '_' + userId].status === "paid"
//
// enrollments: { [trainingId_userId: string]: { status: "pending" | "paid" | "failed" | "refunded", paidAt: number } }
//
// users: { [id: string]: { kycVerified: boolean } }
// ═══════════════════════════════════════════════════════════════════════════════

// ── Constants ────────────────────────────────────────────────────────────────
const REJECTED_LABEL    = 'Rejected';
const COIN_NEW_USER     = 0;
const COIN_POST_COST    = 1;
const POST_MAX_CHARS    = 2000;
const PHOTO_MAX_BYTES   = 300 * 1024;        // 300 KB
const UPLOAD_MAX_BYTES  = 10 * 1024 * 1024;  // 10 MB
// A job is removed after 60 days without activity (owner rule, 1 Jan 2027). Activity = posting,
// repost, a new application, accept/reject, sending interview slots. Chat and edits do not count.
const JOB_LIFETIME_DAYS = 60;
const WARN_DAYS         = 5;




function makeTrainerAvatarSvg(initials, bg = '#1e293b', fg = '#94a3b8') {
  return `data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500" viewBox="0 0 400 500"><rect width="100%" height="100%" fill="${encodeURIComponent(bg)}"/><circle cx="200" cy="180" r="70" fill="none" stroke="${encodeURIComponent(fg)}" stroke-width="6" opacity="0.4"/><path d="M120 380 C120 290 280 290 280 380" fill="none" stroke="${encodeURIComponent(fg)}" stroke-width="6" opacity="0.4"/><text x="50%" y="270" font-family="system-ui,-apple-system,sans-serif" font-size="72" font-weight="700" fill="${encodeURIComponent(fg)}" text-anchor="middle" dominant-baseline="middle">${initials}</text></svg>`;
}



// ── Initial empty state ──────────────────────────────────────────────────────
const SEED = {
  users: [],
  groups: [],
  jobs: [],
  applications: [],
  driveFiles: [],
  messages: [],
  ledger: [],
  trainings: [],
  privateLinks: {},
  enrollments: {}
};
// ── Application State ─────────────────────────────────────────────────────────
let STATE = {};
let currentUserId = null;
let currentView   = 'groups'; // for user/admin: groups | jobs | postings | applications | drive | staff | profile
let staffSubTab   = 'overview'; // for staff / super-admin: overview | groups | jobs | audit | users | roles | coins | profile
let selectedGroupId   = null;
let selectedJobId     = null;
let selectedPostingId = null;
let selectedAppId     = null;
let chatContext       = null;
let currentTheme      = 'light';

// Staff Drill-down & Filter states
let staffSelectedGroupId = null;
let staffJobSearch = '';
let staffJobGroupFilter = 'all';
let staffJobModeFilter  = 'all';

// Training & Segment State Variables
let selectedTrainingId = null;
let trainingsFilter = 'all'; // all | upcoming | free | enrolled
let trainingsSearch = '';
let trainingsLoading = false;
let jobsSegment = 'dms'; // dms | applied | posted
let learningFilter = 'upcoming'; // upcoming | completed
let editingTrainingId = null;
let approvingTrainingRequest = null; // the request staff are approving in the New training form


// ── Storage Helpers (Memory-only, no localStorage persistence for users/sessions) ──
function loadState() {
  ['ht_state', 'ht_current_user', 'ht_view'].forEach(k => { try { localStorage.removeItem(k); } catch(e) {} });
  resetToSeed();
  currentUserId = null;
}

function ensureSeedAccounts() {
  if (!STATE.users) STATE.users = [];
  if (!STATE.groups) STATE.groups = [];
  if (!STATE.jobs) STATE.jobs = [];
  if (!STATE.trainings) STATE.trainings = [];
  if (!STATE.privateLinks) STATE.privateLinks = {};
  if (!STATE.enrollments) STATE.enrollments = {};
  if (!STATE.messages) STATE.messages = [];
  if (!STATE.ledger) STATE.ledger = [];
}

function resetToSeed() {
  STATE = JSON.parse(JSON.stringify(SEED));
}

// After sign-out: forget the previous person's data and screens, so the next account that
// signs in on this tab starts clean.
function resetSessionState() {
  if (typeof stopDmInbox === 'function') stopDmInbox();
  resetToSeed();
  if (typeof clearInterviewDrafts === 'function') clearInterviewDrafts();
  syncInFlight = null;
  learningLoad = null;
  currentView = 'groups'; staffSubTab = 'overview'; superAdminInApp = false;
  selectedGroupId = null; selectedJobId = null; selectedPostingId = null; selectedAppId = null;
  if (typeof groupSearch !== 'undefined') groupSearch = null;
  editingTrainingId = null; approvingTrainingRequest = null;   // staff forms never carry over to the next person
  chatContext = null; selectedTrainingId = null; staffSelectedGroupId = null; staffSelectedJobId = null;
  staffJobSearch = ''; trainingsSearch = ''; jobsSegment = 'dms';
  notifState.items = []; notifState.unread = 0; slideoverOpen = false;
  Object.keys(composerDrafts).forEach(key => delete composerDrafts[key]);
  Object.keys(chatDrafts).forEach(key => delete chatDrafts[key]);
  composerAttachment = null; composerRequestId = null;
  learningLoadedAt = 0; learningLoadError = ''; trainingLinkRefreshAt.clear();
  applicationsAt = 0; jobsPageError = '';
}

function saveState() {
  // Code saving registered users, passwords or sessions in localStorage deleted
}

function saveSelf() {
  // Code saving sessions in localStorage deleted
}

function saveView() {
  // Code saving view in localStorage deleted
}

function resetDemo() {
  ['ht_state', 'ht_current_user', 'ht_view'].forEach(k => { try { localStorage.removeItem(k); } catch(e) {} });
  currentUserId = null;
  currentView = 'groups';
  staffSubTab = 'overview';
  resetToSeed();
  render();
  toast('Demo reset to initial state', 'primary');
}

function me() {
  if (!currentUserId) return null;
  return (STATE.users || []).find(u => u.id === currentUserId) || null;
}

function getUser(id) {
  return (STATE.users || []).find(u => u.id === id) || null;
}

// The name shown on a post (owner decision, 20 Dec 2026: the poster's real name). The server
// stores it on the job; for my own posts my current name is used.
function posterNameOf(job) {
  if (!job) return 'HireTrainers user';
  const mine = me();
  if (mine && job.posterId === mine.id && mine.displayName) return mine.displayName;
  return job.posterName || getUser(job.posterId)?.displayName || 'HireTrainers user';
}
function nameInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] || 'U') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

function getUserByEmail(email) {
  if (!email) return null;
  const n = email.trim().toLowerCase();
  return (STATE.users || []).find(u => u.email.toLowerCase() === n) || null;
}

function getUserByHandle(handle) {
  if (!handle) return null;
  const h = handle.trim().toLowerCase();
  return (STATE.users || []).find(u => u.handle.toLowerCase() === h) || null;
}

function isSuperAdmin(user = me()) {
  return user && (user.role === 'superadmin' || user.role === 'super-admin');
}

function isAdmin(user = me()) {
  return user && (user.role === 'admin');
}

function isStaff(user = me()) {
  return isAdmin(user) || isSuperAdmin(user);
}

// Message boxes grow with what is typed or pasted, from one line up to about a third of
// the screen; past that they scroll (owner decision).
function fitTextBox(el) {
  if (!el || !el.isConnected) return;
  const max = Math.max(96, Math.round(window.innerHeight * 0.35));
  el.style.height = 'auto';
  const border = el.offsetHeight - el.clientHeight;
  const wanted = el.scrollHeight + border;
  el.style.height = Math.min(wanted, max) + 'px';
  el.style.overflowY = wanted > max ? 'auto' : 'hidden';
}
document.addEventListener('input', e => {
  if (e.target && e.target.matches && e.target.matches('textarea.auto-grow')) fitTextBox(e.target);
});
window.addEventListener('resize', () => {
  document.querySelectorAll('textarea.auto-grow').forEach(fitTextBox);
});

// Owner decision: super-admins also post jobs and chat from the normal app, alongside their
// console. This flag says which of the two a super-admin is looking at.
let superAdminInApp = false;

// spotsTotal 0 means unlimited spots (owner decision); the server uses the same rule.
// An application to my job that is still waiting and that I have not opened yet.
function isNewApplication(a, user = me()) {
  return a.posterId === user?.id && a.seenByPoster === false && a.status === 'Under review';
}

function isJobFull(job) {
  const total = Number(job.spotsTotal) || 0;
  return total > 0 && (Number(job.spotsFilled) || 0) >= total;
}

function spotsText(job) {
  const filled = Number(job.spotsFilled) || 0;
  const total = Number(job.spotsTotal) || 0;
  return total > 0 ? `${filled} of ${total} spots filled` : `${filled} accepted · unlimited spots`;
}

function hasAvailableSlot(job) {
  return !job.closed && !job.removed && !isJobFull(job);
}

function applicationKeepsFile(fileId) {
  return (STATE.applications || []).some(a =>
    a.fileId === fileId && (a.status === 'Under review' || a.status === 'Accepted')
  );
}

function finalizeHiddenFiles() {
  const before = (STATE.driveFiles || []).length;
  STATE.driveFiles = (STATE.driveFiles || []).filter(file =>
    !file.hidden || applicationKeepsFile(file.id)
  );
  return STATE.driveFiles.length !== before;
}

// Resume files hidden in the drive stay while a live application still uses them.
function runLifecycleTriggers() {
  if (finalizeHiddenFiles()) saveState();
}

// ── Theme Management ──────────────────────────────────────────────────────────
function initTheme() {
  try {
    const saved = localStorage.getItem('ht_theme');
    if (saved) {
      currentTheme = saved;
    } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      currentTheme = 'dark';
    } else {
      currentTheme = 'light';
    }
  } catch(e) {
    currentTheme = 'light';
  }
  document.documentElement.setAttribute('data-theme', currentTheme);
}

function toggleTheme() {
  currentTheme = currentTheme === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', currentTheme);
  try {
    localStorage.setItem('ht_theme', currentTheme);
  } catch(e) {}
  const btn = document.getElementById('topbar-theme-toggle');
  if (btn) btn.innerHTML = currentTheme === 'dark' ? ICONS.sun : ICONS.moon;
  ['profile-sa-theme-btn', 'profile-theme-toggle-btn', 'sa-theme-toggle'].forEach(id => {
    const control = document.getElementById(id);
    if (!control) return;
    const icon = currentTheme === 'dark' ? ICONS.sun : ICONS.moon;
    if (id === 'sa-theme-toggle') {
      const label = control.querySelector('.me-nav-item-left');
      if (label) label.innerHTML = `${icon}<span>Toggle Theme (${currentTheme})</span>`;
    } else {
      control.innerHTML = `${icon}<span>Switch Theme (${currentTheme === 'dark' ? 'Light mode' : 'Dark mode'})</span>`;
    }
  });
}

// ── ID & Time Helpers ─────────────────────────────────────────────────────────
function uid() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

function fakeDelay(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// A phone or computer clock a little behind the server's would show "-1m": treat the
// future as now.
function timeAgo(ts) {
  const d = Math.max(0, Date.now() - ts);
  const m = Math.floor(d / 60000);
  if (m < 1)  return 'just now';
  if (m < 60) return m + 'm ago';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h ago';
  const days = Math.floor(h / 24);
  if (days === 1) return '1 day ago';
  if (days < 7)  return days + ' days ago';
  if (days < 14) return '1 week ago';
  return Math.floor(days / 7) + ' weeks ago';
}

function timeAgoShort(ts) {
  const d = Math.max(0, Date.now() - ts);
  const m = Math.floor(d / 60000);
  if (m < 1) return 'now';
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h';
  const days = Math.floor(h / 24);
  return days + 'd';
}

// Same as jobDeadline on the server: the latest activity + 60 days (or the stored expiresAt).
function jobDaysRemaining(job) {
  const times = [job.lastActivity, job.firstPostedAt, ...(Array.isArray(job.postedTimes) ? job.postedTimes : []), job.createdAt].map(Number).filter(n => n > 0);
  const last = times.length ? Math.max(...times) : 0;
  const deadline = Math.max(last ? last + JOB_LIFETIME_DAYS * 86400000 : 0, Number(job.expiresAt) || 0);
  return Math.max(0, (deadline - Date.now()) / 86400000);
}

function fmtFileSize(bytes) {
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' kb';
  return (bytes / (1024 * 1024)).toFixed(1) + ' mb';
}

// Redraws a screen without losing the text box the person is typing in (search boxes):
// the box with the same id gets the focus and the cursor back.
function redrawKeepingFocus(redraw) {
  const el = document.activeElement;
  const id = el && el.id;
  const start = el && typeof el.selectionStart === 'number' ? el.selectionStart : null;
  const end = el && typeof el.selectionEnd === 'number' ? el.selectionEnd : null;
  redraw();
  if (!id) return;
  const again = document.getElementById(id);
  if (!again || again === el) return;
  again.focus();
  if (start !== null) { try { again.setSelectionRange(start, end); } catch { /* not a text box */ } }
}

// True when every word typed appears somewhere in the given texts (case ignored).
function matchesSearch(query, texts) {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = texts.filter(Boolean).join(' \n ').toLowerCase();
  return words.every(w => hay.includes(w));
}

function jobLabelHtml(job, fallbackId = '') {
  const title = job?.title || job?.jobTitle || 'Job posting';
  const id = job?.jobId || fallbackId || (job?.jobTitle ? '' : job?.id) || '';
  return `${escHtml(title)}${id ? ` <span class="job-id">Job ID: ${escHtml(id)}</span>` : ''}`;
}

function escHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const kStorageEnabled = false;

// ── SVG Icons (Lucide Style 1.75px) ───────────────────────────────────────────
const ICONS = {
  users: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  briefcase: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2"/><line x1="12" y1="12" x2="12" y2="12"/><path d="M2 12h20"/></svg>`,
  message: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
  send: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>`,
  folder: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`,
  user: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>`,
  bell: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>`,
  repost: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>`,
  paperclip: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>`,
  search: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`,
  plus: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`,
  code: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`,
  presentation: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" style="width:16px;height:16px;flex-shrink:0;"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21l4-4 4 4"/><path d="M12 17v4"/></svg>`,
  eye: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`,
  eyeOff: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`,
  back: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>`,
  check: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
  x: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
  coin: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8"/><path d="M12 8v8"/><path d="M9.5 10.5a2.5 2.5 0 0 1 5 0v0a2.5 2.5 0 0 1-5 0"/></svg>`,
  shield: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>`,
  sun: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="12" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>`,
  moon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`,
  lock: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`,
  log: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>`,
  overview: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>`,
  trash: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`,
  google: `<svg width="20" height="20" viewBox="0 0 24 24" style="flex-shrink:0"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/></svg>`,

  book: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>`,
  linkedin: `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M19 0h-14c-2.761 0-5 2.239-5 5v14c0 2.761 2.239 5 5 5h14c2.762 0 5-2.239 5-5v-14c0-2.761-2.238-5-5-5zm-11 19h-3v-11h3v11zm-1.5-12.268c-.966 0-1.75-.79-1.75-1.764s.784-1.764 1.75-1.764 1.75.79 1.75 1.764-.783 1.764-1.75 1.764zm13.5 12.268h-3v-5.604c0-3.368-4-3.113-4 0v5.604h-3v-11h3v1.765c1.396-2.586 7-2.777 7 2.476v6.759z"/></svg>`,
  copy: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  externalLink: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`,
  more: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>`,
  play: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"/></svg>`,
  filter: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>`,
  chevronDown: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`,
  mail: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg>`,
};

// ── Toast System ──────────────────────────────────────────────────────────────
function toast(msg, type = 'accent', duration = 3500) {
  let c = document.getElementById('toast-container');
  if (!c) {
    c = document.createElement('div');
    c.id = 'toast-container';
    c.className = 'toast-container';
    document.body.appendChild(c);
  }
  const d = document.createElement('div');
  d.className = 'toast ' + type;
  d.textContent = msg;
  c.appendChild(d);
  setTimeout(() => d.remove(), duration);
}

// ── Modal System ──────────────────────────────────────────────────────────────
function showModal(opts = {}) {
  // dismissible: false = tapping outside does not close it (the person must pick a button).
  const { title = '', body, message, actions, buttons, dismissible = true } = opts;
  const modalBody = body !== undefined ? body : (message !== undefined ? message : '');
  const rawActions = Array.isArray(actions) ? actions : (Array.isArray(buttons) ? buttons : []);
  const safeActions = rawActions.length > 0 ? rawActions.map(a => ({
    id: a.id || 'btn_' + Math.random().toString(36).slice(2, 7),
    label: a.label || 'OK',
    cls: a.cls || 'btn-ghost',
    disabled: Boolean(a.disabled),
    fn: a.fn || a.onClick || null
  })) : [
    { id: 'close', label: 'Close', cls: 'btn-ghost', disabled: false, fn: null }
  ];

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const btns = safeActions.map(a =>
    `<button class="btn ${a.cls || 'btn-ghost'}" data-action="${a.id}" ${a.disabled ? 'disabled' : ''}>${a.label}</button>`
  ).join('');
  overlay.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
    <div class="modal-title">${title}</div>
    <div class="modal-body">${modalBody}</div>
    <div class="modal-actions">${btns}</div>
  </div>`;
  document.body.appendChild(overlay);

  overlay.querySelectorAll('button[data-action]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const act = safeActions.find(a => a.id === btn.dataset.action);
      if (overlay.dataset.busy === '1') return;          // a save is already running
      if (act && act.fn) {
        // While the action runs, every button in this window is off, so it cannot be sent twice.
        const buttons = [...overlay.querySelectorAll('button[data-action]')];
        const wasDisabled = buttons.map(b => b.disabled);
        overlay.dataset.busy = '1';
        buttons.forEach(b => { b.disabled = true; });
        const release = () => { overlay.dataset.busy = ''; buttons.forEach((b, i) => { b.disabled = wasDisabled[i]; }); };
        try {
          const res = await act.fn();
          if (res === false) { release(); return; } // Validation failed, keep modal open
        } catch (err) {
          console.error('Modal action error:', err);
          toast('Something went wrong. Please try again.', 'error');
          release();
          return;
        }
      }
      overlay.remove();
    });
  });
  if (dismissible) overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
  setTimeout(() => overlay.querySelector('button')?.focus(), 50);
}

// ── Coin Display & Float Animation ────────────────────────────────────────────
function updateCoinDisplay(animateSpend = false) {
  const user = me();
  if (!user || isStaff(user)) return;
  const chip = document.getElementById('topbar-coin-chip');
  const bal = document.getElementById('topbar-coin-amount');
  if (bal) bal.textContent = user.coins;

  if (chip) {
    chip.className = 'coin-chip' + (user.coins === 0 ? ' zero' : user.coins <= 5 ? ' low' : '');
    chip.setAttribute('aria-label', `${user.coins} coins. Open wallet`);

    if (animateSpend) {
      const badge = document.createElement('span');
      badge.className = 'coin-float-badge';
      badge.textContent = '-1';
      chip.appendChild(badge);
      setTimeout(() => badge.remove(), 1400);
    }
  }
}

// ── Wallet Sheet Modal ────────────────────────────────────────────────────────
// Reloads the balance and history from the server (after coins were granted, for example).
async function refreshMyWallet() {
  const user = me();
  if (!user || isStaff(user)) return false;
  const wallet = await API.getWallet(user.id);
  if (!wallet || !wallet.ok) return false;
  user.coins = wallet.coins;
  STATE.ledger = wallet.ledger || [];
  API.setCurrentUser(user);
  updateCoinDisplay();
  saveState();
  return true;
}

const COINS_COMING_SOON = 'Buying coins is coming soon. Until then, coins come from the welcome bonus, referrals and HireTrainers staff.';

async function showWalletSheet({ refresh = false } = {}) {
  const user = me();
  if (!user || isStaff(user)) return;
  if (refresh) await refreshMyWallet();

  const userLedger = (STATE.ledger || [])
    .filter(l => l.userId === user.id)
    .sort((a, b) => b.at - a.at)
    .slice(0, 5);

  const ledgerHtml = userLedger.length === 0
    ? '<div class="text-xs text-muted" style="padding:10px 0">No coin transactions yet.</div>'
    : userLedger.map(l => `
      <div class="ledger-row">
        <div>
          <div style="font-weight:600;font-size:13px">${escHtml(l.note)}</div>
          <div class="text-xs text-muted">${formatISTDate(l.at)}</div>
        </div>
        <div class="ledger-amount ${l.amount > 0 ? 'credit' : 'debit'}">
          ${l.amount > 0 ? '+' : ''}${l.amount}
        </div>
      </div>`).join('');

  showModal({
    title: 'Wallet',
    body: `
      <div class="wallet-balance-box">
        <div>
          <div class="wallet-balance-lbl">Available balance</div>
          <div class="wallet-balance-val">${user.coins} coins</div>
        </div>
      </div>
      <div class="text-xs text-muted" style="margin:-4px 0 12px">${COINS_COMING_SOON}</div>
      <div class="section-title">Recent transactions (last 5)</div>
      <div style="margin-bottom:12px">${ledgerHtml}</div>
      <div style="text-align:right">
        <a href="#" id="wallet-full-ledger-link" style="font-size:12px;font-weight:600">See recent transactions on Me &rarr;</a>
      </div>`,
    actions: [
      { id: 'close', label: 'Close', cls: 'btn-ghost' }
    ]
  });

  document.getElementById('wallet-full-ledger-link')?.addEventListener('click', (e) => {
    e.preventDefault();
    document.querySelector('.modal-overlay')?.remove();
    navigateTo('#/me');
  });
}

function showOutOfCoinsModal() {
  showModal({
    title: 'You are out of coins',
    body: `Posting a job needs 1 coin and your balance is 0. ${COINS_COMING_SOON}`,
    actions: [
      { id: 'close', label: 'Close', cls: 'btn-ghost' }
    ]
  });
}

function showBuyCoinsModal() {
  showModal({
    title: 'Buy coins',
    body: COINS_COMING_SOON,
    actions: [
      { id: 'close', label: 'Close', cls: 'btn-ghost' }
    ]
  });

}

// ── Render Entrypoint ─────────────────────────────────────────────────────────

// ── Training Helpers & IST Formatting ─────────────────────────────────────────
function isEnrolled(trainingId, userId) {
  if (!trainingId || !userId) return false;
  const key = trainingId + '_' + userId;
  // "joined" = a free training, "paid" = paid with PhonePe (step 2).
  return Boolean(STATE.enrollments && STATE.enrollments[key] && ['joined', 'paid'].includes(STATE.enrollments[key].status));
}

function getTrainingPrivateLink(trainingId, userId) {
  const trainer = (STATE.trainings || []).find(t => t.id === trainingId)?.trainerId === userId;
  if (!isEnrolled(trainingId, userId) && !trainer) return null;
  return (STATE.privateLinks && STATE.privateLinks[trainingId]) || null;
}

const trainingLinkRefreshAt = new Map();
async function refreshTrainingDetailLink(training, user, main) {
  if (!user || (!isEnrolled(training.id, user.id) && training.trainerId !== user.id)) return;
  const key = `${user.id}:${training.id}`;
  if (Date.now() - (trainingLinkRefreshAt.get(key) || 0) < 60000) return;
  trainingLinkRefreshAt.set(key, Date.now());
  const result = await API.getTrainingLink(training.id);
  if (me()?.id !== user.id) return;
  if (!result.ok) return;
  STATE.privateLinks = STATE.privateLinks || {};
  const changed = STATE.privateLinks[training.id] !== result.link;
  STATE.privateLinks[training.id] = result.link;
  if (changed && main.isConnected && currentView === 'trainings' && selectedTrainingId === training.id &&
      !document.querySelector('.modal-overlay')) renderTrainingDescriptionView(main, training.id);
}

function formatISTDate(timestamp) {
  if (!timestamp) return '';
  const d = new Date(timestamp);
  // Options in Indian Standard Time (Asia/Kolkata)
  return d.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  });
}

function formatISTTime(timestamp) {
  if (!timestamp) return '';
  const d = new Date(timestamp);
  return d.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  });
}

function getNextUpcomingSession(training) {
  if (!training || !training.sessions || training.sessions.length === 0) return null;
  const now = Date.now();
  // Find first session ending in future
  const sorted = [...training.sessions].sort((a, b) => a.startAt - b.startAt);
  const next = sorted.find(s => (s.endAt || (s.startAt + 2 * 3600000)) > now);
  return next || null;
}

function isSessionLiveOrUpcoming15m(training) {
  if (!training || !training.sessions) return false;
  const now = Date.now();
  return training.sessions.some(s => {
    const start = s.startAt;
    const end = s.endAt || (start + 2 * 3600000);
    // Active if within 15 minutes before start to end of session
    return now >= (start - 15 * 60000) && now <= end;
  });
}

function sessionLength(session) {
  return session && session.endAt > session.startAt ? session.endAt - session.startAt : 2 * 3600000;
}

function formatSessionCountdown(targetTimestamp, durationMs = 2 * 3600000) {
  const now = Date.now();
  const end = targetTimestamp + durationMs;
  if (now >= targetTimestamp && now <= end) {
    return 'Live now';
  }
  if (now > end) {
    return 'Completed';
  }
  const diff = targetTimestamp - now;
  const days = Math.floor(diff / 86400000);
  const hours = Math.floor((diff % 86400000) / 3600000);
  const mins = Math.floor((diff % 3600000) / 60000);

  if (days > 0) return `in ${days}d ${hours}h`;
  if (hours > 0) return `in ${hours}h ${mins}m`;
  return `in ${Math.max(1, mins)}m`;
}


// ── Safe Defensive Screen Renderer ──────────────────────────────────────────
function renderScreenSafely(mount, screenName, renderFn) {
  try {
    if (!mount) {
      console.warn(`[SafeRender] Mount target missing for screen: ${screenName}`);
      return;
    }
    renderFn();
  } catch (err) {
    console.error(`[SafeRender] Screen "${screenName}" failed to load:`, err);
    if (mount) {
      mount.innerHTML = `
        <div class="error-card" style="padding:28px 24px; max-width:520px; margin:40px auto; background:var(--surface2); border:1px solid #EF4444; border-radius:14px; text-align:center; box-shadow:var(--shadow);">
          <div style="width:48px; height:48px; margin:0 auto 14px; border-radius:50%; background:rgba(239,68,68,0.12); display:flex; align-items:center; justify-content:center; color:#EF4444; font-size:22px; font-weight:800;">!</div>
          <div style="color:var(--text); font-size:17px; font-weight:700; margin-bottom:8px;">This screen failed to load</div>
          <div style="color:var(--muted); font-size:13px; line-height:1.5; margin-bottom:18px; word-break:break-word;">${escHtml(err.message || String(err))}</div>
          <div style="display:flex; justify-content:center; gap:10px;">
            <button class="btn btn-sm btn-primary" onclick="render()">Retry screen</button>
            <button class="btn btn-sm btn-ghost" onclick="window.location.hash='#/groups'; location.reload();">Return home</button>
          </div>
        </div>
      `;
    }
  }
}

// ── Hash Routing Helpers ──────────────────────────────────────────────────────
function handleHashRoute() {
  const hash = window.location.hash || '';
  const clean = hash.replace(/^#\/?/, '');
  const parts = clean.split('/');
  const route = parts[0] || '';
  const param = parts[1] || null;

  const user = me();

  // A super-admin in the normal app who opens a console address goes back to the console.
  if (user && isSuperAdmin(user) && superAdminInApp &&
      ['overview', 'audit', 'users', 'roles', 'coins', 'reports', 'post_training', 'staff'].includes(route)) {
    superAdminInApp = false;
  }

  if (user && isSuperAdmin(user) && !superAdminInApp) {
    const validViews = ['overview', 'groups', 'jobs', 'trainings', 'reports', 'audit', 'users', 'roles', 'coins', 'me', 'profile', 'post_training'];
    if (route === 'staff' && param && validViews.includes(param)) {
      staffSubTab = param;
    } else if ((route === 'me' && param === 'profile') || route === 'profile') {
      staffSubTab = 'profile';
    } else if (validViews.includes(route)) {
      staffSubTab = route;
      if (route === 'trainings') {
        selectedTrainingId = param || null;
      } else {
        selectedTrainingId = null;
      }
      if (route === 'jobs') staffSelectedJobId = null;
      if (route === 'groups') staffSelectedGroupId = null;
    } else {
      staffSubTab = 'overview';
      selectedTrainingId = null;
      staffSelectedJobId = null;
      staffSelectedGroupId = null;
    }
    currentView = staffSubTab;
  } else {
    // Normal user or Admin
    if (route === 'trainings') {
      currentView = 'trainings';
      selectedTrainingId = param || null;
    } else if (route === 'learning' && !isStaff(user)) {
      currentView = 'learning';
      selectedTrainingId = null;
    } else if (route === 'jobs') {
      currentView = 'jobs';
      selectedTrainingId = null;
      selectedJobId = null;
      selectedAppId = null;
      selectedPostingId = null;
      if (param && ['dms', 'applied', 'posted'].includes(param)) {
        jobsSegment = param;
      }
    } else if ((route === 'me' && param === 'profile') || route === 'profile') {
      currentView = 'profile';
      selectedTrainingId = null;
    } else if (route === 'me') {
      currentView = 'me';
      selectedTrainingId = null;
    } else if (route === 'groups') {
      currentView = 'groups';
      selectedTrainingId = null;
      selectedGroupId = null;
      staffSelectedGroupId = null;
    } else if (route === 'postings') {
      currentView = 'postings';
      selectedTrainingId = null;
      selectedJobId = null;
      selectedAppId = null;
    } else if (route === 'drive' && !isStaff(user)) {
      currentView = 'drive';
      selectedTrainingId = null;
    } else if (route === 'staff') {
      currentView = 'staff';
      selectedTrainingId = null;
      staffSelectedGroupId = null;
      staffSelectedJobId = null;
      if (param) staffSubTab = param;
    } else if (['overview', 'audit', 'users', 'roles', 'coins'].includes(route)) {
      if (isAdmin(user)) {
        currentView = 'staff';
        staffSubTab = route;
      } else {
        currentView = 'groups';
      }
    } else if (!route) {
      currentView = 'groups';
    }
  }

  saveView();
  render();
}

// Changing the address fires "hashchange", which draws the screen; only an unchanged address
// is drawn here. (Drawing in both places loaded every staff screen twice.)
function navigateTo(hash) {
  if (window.location.hash !== hash) {
    window.location.hash = hash;
    return;
  }
  handleHashRoute();
}
window.addEventListener('hashchange', handleHashRoute);



function updateImmersiveMode() {
  const isImmersiveFeed = (currentView === 'groups' && Boolean(selectedGroupId)) || 
                          (currentView === 'groups' && Boolean(staffSelectedGroupId)) ||
                          (currentView === 'chat' && Boolean(chatContext)) ||
                          (currentView === 'jobs' && jobsSegment === 'dms' && Boolean(chatContext?.embeddedDM));

  const isDetailScreen = !isImmersiveFeed && (
    (Boolean(selectedJobId) && (currentView === 'jobs' || currentView === 'postings' || currentView === 'applications')) ||
    (Boolean(selectedPostingId) && currentView === 'postings') ||
    (Boolean(selectedAppId) && currentView === 'applications') ||
    (Boolean(selectedTrainingId) && (currentView === 'trainings' || staffSubTab === 'trainings')) ||
    (Boolean(staffSelectedJobId) && staffSubTab === 'jobs')
  );

  document.body.classList.toggle('in-immersive-feed', isImmersiveFeed);
  document.body.classList.toggle('in-detail-screen', isDetailScreen);
}

// True from page load until Firebase says whether someone is still signed in. Meanwhile a
// loading ring shows instead of the login page (auth.js clears it).
let authRestoring = true;
function finishAuthRestore() {
  if (!authRestoring) return;
  authRestoring = false;
  render();
}
// Never leave the ring up for ever (for example if Firebase cannot be reached).
setTimeout(finishAuthRestore, 10000);

function render() {
  const appEl = document.getElementById('app');
  if (!appEl) return;
  updateImmersiveMode();

  try {
    runLifecycleTriggers();

    const user = me();
    if (!user && authRestoring) {
      appEl.innerHTML = '<div class="app-loading" role="status" aria-label="Loading"><span class="app-loading-ring"></span></div>';
      return;
    }
    if (!user) {
      renderAuth(appEl);
      return;
    }
    if (accountDecisionPending) {
      appEl.innerHTML = '<div class="app-loading" role="status" aria-label="Waiting for account decision"><span class="app-loading-ring"></span></div>';
      return;
    }

    if (isSuperAdmin(user) && !superAdminInApp) {
      renderSuperAdminApp(appEl);
    } else {
      renderUserApp(appEl);
    }
  } catch (err) {
    console.error('[Render Root Error]', err);
    appEl.innerHTML = `
      <div class="error-card" style="padding:28px 24px; max-width:520px; margin:40px auto; background:var(--surface2); border:1px solid #EF4444; border-radius:14px; text-align:center;">
        <div style="color:#EF4444; font-size:18px; font-weight:800; margin-bottom:8px;">Application error</div>
        <div style="color:var(--muted); font-size:13px; line-height:1.5; margin-bottom:16px;">${escHtml(err.message || String(err))}</div>
        <button class="btn btn-sm btn-primary" onclick="location.reload()">Reload Application</button>
      </div>
    `;
  }
}

function showMsg(containerId, text, type = 'error') {
  const el = document.getElementById(containerId);
  if (!el) return;
  const cls = type === 'error' ? 'auth-error' : type === 'success' ? 'auth-success' : 'auth-info';
  el.innerHTML = `<div class="${cls}">${text}</div>`;
}

function setLoading(btn, loading, defaultText) {
  if (!btn) return;
  btn.disabled = loading;
  btn.innerHTML = loading ? `<span class="spinner"></span> Loading…` : defaultText;
}

// ═══════════════════════════════════════════════════════════════════════════════
// USER & ADMIN APPLICATION SHELL
// (Admin gets FULL user app + ONE extra 'Staff' item before Profile)
// ═══════════════════════════════════════════════════════════════════════════════

function renderUserApp(app) {
  const user = me();
  if (!user) { renderAuth(app); return; }

  startNotificationWatch();
  const unreadCount = notifState.unread;
  const unreadMsgCount = (STATE.applications || [])
    .filter(a => {
      const job = (STATE.jobs || []).find(j => j.id === a.jobId);
      return job && job.posterId === user.id && isNewApplication(a, user);
    }).length;

  const userIsAdmin = isAdmin(user);
  const userIsStaff = isStaff(user);

  app.innerHTML = `
  <!-- Top Bar (Coin chip for users only; staff post for free) -->
  <header class="topbar" role="banner">
    <div class="topbar-brand">
      <div class="topbar-logo">H</div>
      <span class="topbar-title">HireTrainers</span>
    </div>
    <div class="topbar-actions">
      ${!userIsStaff ? `
      <!-- Live Coin Chip (not for staff: they post for free) -->
      <button class="coin-chip ${user.coins === 0 ? 'zero' : user.coins <= 5 ? 'low' : ''}" id="topbar-coin-chip" aria-label="${user.coins} coins. Open wallet">
        ${ICONS.coin}
        <span id="topbar-coin-amount">${user.coins}</span>
      </button>` : ''}

      <!-- Notifications Bell -->
      <button class="topbar-btn" id="topbar-bell-btn" aria-label="Notifications">
        ${ICONS.bell}
        <span class="topbar-badge" id="topbar-bell-badge" ${unreadCount > 0 ? '' : 'hidden'}>${unreadCount > 99 ? '99+' : unreadCount}</span>
      </button>

      <!-- Theme Toggle -->
      <button class="topbar-btn" id="topbar-theme-toggle" aria-label="Toggle theme">
        ${currentTheme === 'dark' ? ICONS.sun : ICONS.moon}
      </button>
    </div>
  </header>

  <!-- App Body Layout -->
  <div class="app-shell">
    <nav class="rail" aria-label="Main Navigation">
      <!-- Tab 1: Groups (Mobile & Desktop) -->
      <button class="rail-btn ${currentView === 'groups' ? 'active' : ''}" data-view="groups" aria-label="Groups">
        ${ICONS.users}
        <span class="rail-label">Groups</span>
      </button>

      <!-- Tab 2: Jobs (Mobile & Desktop) -->
      <button class="rail-btn ${currentView === 'jobs' || currentView === 'postings' || currentView === 'applications' ? 'active' : ''}" data-view="jobs" aria-label="Jobs">
        ${ICONS.briefcase}
        <span class="rail-label">Jobs</span>
      </button>

      <!-- Tab 3: Trainings (Mobile & Desktop) -->
      <button class="rail-btn ${currentView === 'trainings' ? 'active' : ''}" data-view="trainings" aria-label="Trainings">
        ${ICONS.presentation}
        <span class="rail-label">Trainings</span>
      </button>

      ${!userIsStaff ? `
      <!-- Tab 4: My Learning (Mobile & Desktop). Not for staff: they never enrol. -->
      <button class="rail-btn ${currentView === 'learning' ? 'active' : ''}" data-view="learning" aria-label="My Learning">
        ${ICONS.book}
        <span class="rail-label">My Learning</span>
      </button>

      <!-- Desktop-only flat navigation items. No drive for staff: they never apply. -->
      <button class="rail-btn rail-desktop-only ${currentView === 'drive' ? 'active' : ''}" data-view="drive" aria-label="Drive">
        ${ICONS.folder}
        <span class="rail-label">Drive</span>
      </button>` : ''}

      ${userIsAdmin ? `
      <button class="rail-btn rail-desktop-only ${currentView === 'staff' ? 'active' : ''}" data-view="staff" aria-label="Staff tools">
        ${ICONS.shield}
        <span class="rail-label">Staff</span>
      </button>` : ''}
      ${isSuperAdmin(user) ? `
      <button class="rail-btn" id="rail-back-to-console" aria-label="Back to the super-admin console">
        ${ICONS.shield}
        <span class="rail-label">Console</span>
      </button>` : ''}

      <div class="rail-spacer"></div>

      <!-- Tab 5: Me (Mobile bottom bar has Me, Desktop has Profile/Me) -->
      <button class="rail-btn ${currentView === 'me' || currentView === 'profile' ? 'active' : ''}" data-view="me" aria-label="Me">
        ${user.photo ? `<img src="${escHtml(user.photo)}" alt="Me" class="rail-avatar-img">` : ICONS.user}
        <span class="rail-label">Me</span>
      </button>
    </nav>

    <!-- Main Content Area -->
    <main class="main-content" id="main-content"></main>
  </div>

  <div id="notifications-slideover-mount"></div>`;

  // Attach Top Bar Events
  document.getElementById('topbar-coin-chip')?.addEventListener('click', showWalletSheet);
  document.getElementById('rail-back-to-console')?.addEventListener('click', () => {
    superAdminInApp = false;
    staffSubTab = 'overview';
    navigateTo('#/overview');
  });
  document.getElementById('topbar-bell-btn')?.addEventListener('click', toggleNotificationsSlideover);
  document.getElementById('topbar-theme-toggle')?.addEventListener('click', toggleTheme);

  // Attach Rail Nav Events
  app.querySelectorAll('.rail-btn[data-view]').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetView = btn.dataset.view;
      if (targetView === 'trainings') {
        selectedTrainingId = null;
      }
      if (targetView === 'jobs') {
        selectedJobId = null;
        selectedAppId = null;
        selectedPostingId = null;
      }
      if (targetView === 'groups') {
        selectedGroupId = null;
      }
      navigateTo('#/' + targetView);
    });
  });

  renderUserAppView();
}

function renderUserAppView() {
  const main = document.getElementById('main-content');
  if (!main) return;

  // Leaving the chat screen stops its live connection and polling.
  if (currentView !== 'chat') stopChatLive();

  renderScreenSafely(main, currentView, () => {
    if (currentView === 'groups')            renderGroupsView(main);
    else if (currentView === 'jobs')         renderJobsContainerView(main);
    else if (currentView === 'postings')     { jobsSegment = 'posted'; renderJobsContainerView(main); }
    else if (currentView === 'applications') { jobsSegment = 'applied'; renderJobsContainerView(main); }
    else if (currentView === 'trainings')    renderTrainingsOrDetailView(main);
    else if (currentView === 'learning' && isStaff())     { currentView = 'groups'; renderGroupsView(main); }
    else if (currentView === 'drive' && isStaff())        { currentView = 'groups'; renderGroupsView(main); }
    else if (currentView === 'learning')     renderMyLearningView(main);
    else if (currentView === 'profile')      renderProfileView(main);
    else if (currentView === 'me' && isStaff()) renderProfileView(main);
    else if (currentView === 'me')           renderMeView(main);
    else if (currentView === 'drive')        renderDriveView(main);
    else if (currentView === 'staff')        renderAdminStaffView(main);
    else if (currentView === 'chat')         renderChatView(main);
    else if (currentView === 'kyc')          renderKycView(main);
    else if (currentView === 'post_training') renderPostTrainingView(main);
    else renderGroupsView(main);
  });
}


// ═══════════════════════════════════════════════════════════════════════════════
// SUPER-ADMIN'S STAFF APP ONLY (SECTION 3)
// No user features at all: no wallet, no coin chip, no "buy coins", no Apply,
// no My postings, no My applications, no Drive, no KYC, no bell, no profile photo.
// ═══════════════════════════════════════════════════════════════════════════════

function renderSuperAdminApp(app) {
  const user = me();
  if (!user) { renderAuth(app); return; }

  // Valid views for super-admin: overview | groups | jobs | trainings | audit | users | roles | coins | me | profile | post_training
  if (!['overview', 'groups', 'jobs', 'trainings', 'audit', 'reports', 'users', 'roles', 'coins', 'me', 'profile', 'post_training'].includes(staffSubTab)) {
    staffSubTab = 'overview';
  }

  app.innerHTML = `
  <!-- Top Bar: Logo & Name on left; Theme toggle, Super-admin pill, and Sign out on right -->
  <header class="topbar" role="banner">
    <div class="topbar-brand">
      <div class="topbar-logo">H</div>
      <span class="topbar-title">HireTrainers Staff</span>
    </div>
    <div class="topbar-actions">
      <!-- Theme Toggle -->
      <button class="topbar-btn" id="topbar-theme-toggle" aria-label="Toggle theme">
        ${currentTheme === 'dark' ? ICONS.sun : ICONS.moon}
      </button>

      <span class="role-pill superadmin" style="font-size:clamp(10px, 1.8vw, 11px); padding:clamp(2px, 0.6vw, 3px) clamp(6px, 1.5vw, 8px);">Super-admin</span>

      <button class="btn btn-primary" id="superadmin-open-app" title="Post jobs and chat as a poster" style="font-size:clamp(11.5px, 2vw, 12px); padding:clamp(4px, 1vw, 5px) clamp(8px, 2vw, 12px);">Post &amp; chat</button>

      <button class="btn btn-ghost" id="superadmin-topbar-signout" style="font-size:clamp(11.5px, 2vw, 12px); padding:clamp(4px, 1vw, 5px) clamp(8px, 2vw, 12px);">Sign out</button>
    </div>
  </header>

  <!-- Super-Admin 3-Pane Layout -->
  <div class="app-shell">
    <nav class="rail" aria-label="Staff Navigation">
      <!-- Mobile has exactly 5 tabs: Overview | Groups | Jobs | Trainings | Me -->
      <button class="rail-btn ${staffSubTab === 'overview' ? 'active' : ''}" data-staff-view="overview" aria-label="Overview">
        ${ICONS.overview}
        <span class="rail-label">Overview</span>
      </button>
      <button class="rail-btn ${staffSubTab === 'groups' ? 'active' : ''}" data-staff-view="groups" aria-label="Groups">
        ${ICONS.users}
        <span class="rail-label">Groups</span>
      </button>
      <button class="rail-btn ${staffSubTab === 'jobs' ? 'active' : ''}" data-staff-view="jobs" aria-label="Jobs">
        ${ICONS.briefcase}
        <span class="rail-label">Jobs</span>
      </button>
      <button class="rail-btn ${staffSubTab === 'trainings' ? 'active' : ''}" data-staff-view="trainings" aria-label="Trainings">
        ${ICONS.presentation}
        <span class="rail-label">Trainings</span>
      </button>

      <!-- Desktop-only extra staff sub-items -->
      <button class="rail-btn rail-desktop-only ${staffSubTab === 'reports' ? 'active' : ''}" data-staff-view="reports" aria-label="Reports">
        <span style="font-size:16px;">🚩</span>
        <span class="rail-label">Reports</span>
      </button>
      <button class="rail-btn rail-desktop-only ${staffSubTab === 'audit' ? 'active' : ''}" data-staff-view="audit" aria-label="Audit log">
        ${ICONS.log}
        <span class="rail-label">Audit</span>
      </button>
      <button class="rail-btn rail-desktop-only ${staffSubTab === 'users' ? 'active' : ''}" data-staff-view="users" aria-label="Users">
        ${ICONS.user}
        <span class="rail-label">Users</span>
      </button>
      <button class="rail-btn rail-desktop-only ${staffSubTab === 'roles' ? 'active' : ''}" data-staff-view="roles" aria-label="Roles">
        ${ICONS.shield}
        <span class="rail-label">Roles</span>
      </button>
      <button class="rail-btn rail-desktop-only ${staffSubTab === 'coins' ? 'active' : ''}" data-staff-view="coins" aria-label="Coins">
        ${ICONS.coin}
        <span class="rail-label">Coins</span>
      </button>

      <div class="rail-spacer"></div>

      <!-- Tab 5: Me (Mobile bottom bar has Me, Desktop has Profile/Me) -->
      <button class="rail-btn ${staffSubTab === 'me' || staffSubTab === 'profile' ? 'active' : ''}" data-staff-view="me" aria-label="Me">
        ${user.photo ? `<img src="${escHtml(user.photo)}" alt="Me" class="rail-avatar-img">` : ICONS.user}
        <span class="rail-label">Me</span>
      </button>
    </nav>

    <!-- Main Content Area -->
    <main class="main-content" id="main-content"></main>
  </div>

`;

  // Attach Top Bar Events
  document.getElementById('topbar-theme-toggle')?.addEventListener('click', toggleTheme);
  document.getElementById('superadmin-topbar-signout')?.addEventListener('click', doSignOut);
  document.getElementById('superadmin-open-app')?.addEventListener('click', () => {
    superAdminInApp = true;
    currentView = 'groups';
    navigateTo('#/groups');
  });

  // Attach Rail Nav Events
  app.querySelectorAll('.rail-btn[data-staff-view]').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetView = btn.dataset.staffView;
      staffSubTab = targetView;
      if (targetView === 'trainings') {
        selectedTrainingId = null;
      }
      if (targetView === 'jobs') {
        staffSelectedJobId = null;
      }
      if (targetView === 'groups') {
        staffSelectedGroupId = null;
      }
      navigateTo('#/' + targetView);
    });
  });

  renderSuperAdminView();
}

function renderSuperAdminView() {
  const main = document.getElementById('main-content');
  if (!main) return;

  renderScreenSafely(main, `SuperAdmin:${staffSubTab}`, () => {
    if (staffSubTab === 'trainings') {
      renderTrainingsOrDetailView(main);
      return;
    }
    if (staffSubTab === 'post_training') {
      renderPostTrainingView(main);
      return;
    }

    // Wrap all other views in a single flex:1 column container matching admin's layout, preventing squashing
    main.innerHTML = `<div id="superadmin-content-wrap" class="superadmin-content-wrap"></div>`;
    const mount = document.getElementById('superadmin-content-wrap');

    if (staffSubTab === 'overview')          renderStaffOverviewView(mount);
    else if (staffSubTab === 'groups')       renderStaffGroupsView(mount);
    else if (staffSubTab === 'jobs')         renderStaffJobsView(mount);
    else if (staffSubTab === 'reports')     renderStaffReportsView(mount);
    else if (staffSubTab === 'audit')       renderStaffAuditView(mount);
    else if (staffSubTab === 'users')       renderSuperAdminUsersView(mount);
    else if (staffSubTab === 'roles')       renderSuperAdminRolesView(mount);
    else if (staffSubTab === 'coins')       renderSuperAdminCoinsView(mount);
    else if (staffSubTab === 'profile')     renderProfileView(mount);
    else if (staffSubTab === 'me')          renderSuperAdminMeView(mount);
    else renderStaffOverviewView(mount);
  });
}



// ═══════════════════════════════════════════════════════════════════════════════
// NOTIFICATIONS SLIDEOVER (USER & ADMIN ONLY)
// ═══════════════════════════════════════════════════════════════════════════════
let slideoverOpen = false;

// ── Notifications bell (owner decision) ──────────────────────────────────────
// The red count follows notifications/{uid} live; if the live connection is blocked (ad
// blockers) it is refreshed every minute instead. The list is loaded when the bell opens.
const notifState = { unread: 0, items: [], watching: false, stop: null, pollTimer: null, forUid: null };

function updateBellBadge() {
  const badge = document.getElementById('topbar-bell-badge');
  if (!badge) return;
  badge.hidden = notifState.unread <= 0;
  badge.textContent = notifState.unread > 99 ? '99+' : String(notifState.unread);
}

function startNotificationWatch() {
  const user = me();
  if (!user || !window.API || typeof API.watchNotificationCount !== 'function') return;
  if (notifState.watching && notifState.forUid === user.id) return;
  stopNotificationWatch();
  notifState.watching = true;
  notifState.forUid = user.id;
  let latestArrival = 0;
  let refreshingList = false;
  const refreshOpenList = async () => {
    if (!slideoverOpen || refreshingList) return;
    refreshingList = true;
    try {
      const res = await API.getNotifications();
      if (!res.ok || notifState.forUid !== user.id) return;
      notifState.items = res.notifications;
      const mount = document.getElementById('notifications-slideover-mount');
      if (slideoverOpen && mount) drawNotificationList(mount);
    } finally { refreshingList = false; }
  };
  const poll = () => {
    if (notifState.pollTimer) return;
    // Fallback only when the live bell is unavailable: every 3 minutes, only while visible.
    const refresh = async () => {
      if (document.hidden) return;
      const res = await API.getNotifications();
      if (res.ok) { notifState.unread = res.unread; notifState.items = res.notifications; updateBellBadge(); }
    };
    refresh();
    notifState.pollTimer = setInterval(refresh, 180000);
  };
  API.watchNotificationCount(
    (count, latestAt, listsChangedAt) => {
      if (notifState.forUid !== user.id) return;
      notifState.unread = count;
      updateBellBadge();
      if (latestAt > latestArrival) { latestArrival = latestAt; refreshOpenList(); }
      noteListsChanged(listsChangedAt);
    },
    () => { smartRefresh.signalLive = false; poll(); }
  ).then(stop => { notifState.stop = stop; }).catch(() => poll());
}

function stopNotificationWatch() {
  if (notifState.stop) { try { notifState.stop(); } catch (e) { /* already stopped */ } }
  if (notifState.pollTimer) clearInterval(notifState.pollTimer);
  notifState.stop = null;
  notifState.pollTimer = null;
  notifState.watching = false;
  notifState.forUid = null;
  notifState.unread = 0;
  notifState.items = [];
}

// A small round icon per kind of notification.
function notifKind(type) {
  if (type === 'chat_message') return 'chat';
  if (type === 'coins_granted') return 'coins';
  if (type === 'application_accepted') return 'good';
  if (type === 'application_rejected' || type === 'job_removed' || type === 'application_withdrawn') return 'bad';
  return 'job';
}
function notifIcon(type) {
  const kind = notifKind(type);
  if (kind === 'chat') return ICONS.message;
  if (kind === 'coins') return ICONS.coin;
  if (kind === 'good') return ICONS.check;
  if (kind === 'bad') return ICONS.x;
  return ICONS.briefcase || ICONS.bell;
}

function drawNotificationList(mount) {
  const body = mount.querySelector('.slideover-body');
  if (!body) return;
  const items = [...notifState.items].sort((a, b) => notificationArrivalTime(b.createdAt) - notificationArrivalTime(a.createdAt) || String(b.id).localeCompare(String(a.id)));
  body.innerHTML = items.length === 0
    ? '<div class="text-sm text-muted" style="padding:24px 20px;text-align:center">No notifications yet.</div>'
    : items.map(n => `
      <div class="notif-item ${!n.read ? 'unread' : ''}" data-nid="${escHtml(n.id)}" role="button" tabindex="0">
        <div class="notif-icon notif-icon-${notifKind(n.type)}">${notifIcon(n.type)}</div>
        <div class="notif-main">
          <div class="notif-title">${escHtml(n.title || 'Notification')}</div>
          <div class="notif-text">${escHtml(n.message || '')}</div>
          <div class="notif-time">${notificationArrivalTime(n.createdAt) ? timeAgo(notificationArrivalTime(n.createdAt)) : ''}</div>
        </div>
        ${!n.read ? '<span class="notif-dot" aria-label="Unread"></span>' : ''}
      </div>`).join('');
  const markAll = mount.querySelector('#notif-mark-all');
  if (markAll) markAll.hidden = !items.some(n => !n.read);

  body.querySelectorAll('.notif-item').forEach(el => {
    el.addEventListener('click', () => openNotification(el.dataset.nid));
    el.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openNotification(el.dataset.nid); }
    });
  });
}

function notificationArrivalTime(value) {
  if (value?.toMillis) return value.toMillis();
  if (value && typeof value === 'object') return (Number(value.seconds ?? value._seconds) || 0) * 1000;
  if (typeof value === 'string' && !/^\d+$/.test(value)) return Date.parse(value) || 0;
  const number = Number(value) || 0;
  return number > 1e9 && number < 1e12 ? number * 1000 : number;
}

async function toggleNotificationsSlideover() {
  const mount = document.getElementById('notifications-slideover-mount');
  if (!mount) { slideoverOpen = false; return; }
  if (slideoverOpen && !mount.querySelector('.slideover')) slideoverOpen = false;

  // Closing plays the panel's closing animation, then removes it.
  if (slideoverOpen) {
    slideoverOpen = false;
    document.removeEventListener('keydown', closeNotificationsOnEscape);
    const panel = mount.querySelector('.slideover');
    const backdrop = mount.querySelector('.slideover-backdrop');
    if (!panel || window.matchMedia('(prefers-reduced-motion: reduce)').matches) { mount.innerHTML = ''; return; }
    panel.classList.add('closing');
    backdrop?.classList.add('closing');
    const done = () => { if (!slideoverOpen) mount.innerHTML = ''; };
    panel.addEventListener('animationend', done, { once: true });
    setTimeout(done, 260);
    return;
  }
  slideoverOpen = true;

  // On computers the panel drops down under the bell; on phones it is a full screen.
  const bell = document.getElementById('topbar-bell-btn');
  const rect = bell ? bell.getBoundingClientRect() : null;
  const anchor = rect
    ? `--notif-top:${Math.round(rect.bottom + 8)}px;--notif-right:${Math.max(8, Math.round(window.innerWidth - rect.right))}px;`
    : '';

  mount.innerHTML = `
  <div class="slideover-backdrop" id="slideover-backdrop"></div>
  <div class="slideover" role="dialog" aria-modal="true" aria-label="Notifications" style="${anchor}">
    <div class="slideover-header">
      <div style="display:flex;align-items:center;gap:8px;min-width:0;">
        <button class="btn-icon notif-back-btn" id="notif-back-btn" aria-label="Close notifications">${ICONS.back}</button>
        <span class="slideover-title">Notifications</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;">
        <button class="notif-mark-all" id="notif-mark-all" hidden>Mark all as read</button>
        <button class="btn-icon notif-close-btn" id="close-slideover-btn" aria-label="Close notifications">${ICONS.x}</button>
      </div>
    </div>
    <div class="slideover-body">
      ${notifState.items.length ? '' : '<div class="text-sm text-muted" style="padding:24px 20px;text-align:center">Loading…</div>'}
    </div>
  </div>`;
  if (notifState.items.length) drawNotificationList(mount);

  document.getElementById('slideover-backdrop')?.addEventListener('click', () => toggleNotificationsSlideover());
  document.getElementById('close-slideover-btn')?.addEventListener('click', () => toggleNotificationsSlideover());
  document.getElementById('notif-back-btn')?.addEventListener('click', () => toggleNotificationsSlideover());
  document.addEventListener('keydown', closeNotificationsOnEscape);
  document.getElementById('notif-mark-all')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    const res = await API.markNotificationsRead('all');
    if (!res.ok) { toast(res.error, 'error'); btn.disabled = false; return; }
    notifState.items.forEach(n => { n.read = true; });
    notifState.unread = 0;
    updateBellBadge();
    drawNotificationList(mount);
  });

  const res = await API.getNotifications();
  if (!slideoverOpen || !mount.isConnected) return;
  if (!res.ok) {
    const body = mount.querySelector('.slideover-body');
    if (body && !notifState.items.length) body.innerHTML = `<div class="text-sm text-muted" style="padding:24px 20px;text-align:center">${escHtml(res.error)}</div>`;
    return;
  }
  notifState.items = res.notifications;
  notifState.unread = res.unread;
  updateBellBadge();
  drawNotificationList(mount);
}

function closeNotificationsOnEscape(e) {
  if (e.key === 'Escape' && slideoverOpen) toggleNotificationsSlideover();
}

// Tapping a notification marks it read and opens the screen it is about.
async function openNotification(nid) {
  const n = notifState.items.find(item => item.id === nid);
  if (!n) return;
  const user = me();
  if (!n.read) {
    n.read = true;
    notifState.unread = Math.max(0, notifState.unread - 1);
    updateBellBadge();
    API.markNotificationsRead([n.id]);
  }
  if (slideoverOpen) toggleNotificationsSlideover();

  if (n.type === 'group_post' && n.groupId) {
    await ensureGroups({ force: true });
    selectedGroupId = n.groupId; currentView = 'groups'; render();
    return;
  }

  // Applications and decisions change often: load the current ones first.
  if (n.jobId && n.type !== 'coins_granted') {
    const applications = await API.getApplications();
    if (Array.isArray(applications)) STATE.applications = applications;
  }

  // Whether I applied to this job (otherwise a job notice is about my own post).
  const iApplied = n.jobId && (STATE.applications || []).some(a => a.jobId === n.jobId && a.applicantId === user.id);
  const myJob = n.jobId && !iApplied;
  if (n.type === 'coins_granted') {
    if (!isStaff(user)) showWalletSheet({ refresh: true });
    return;
  }
  if (n.type === 'training_rejected') {
    showMyTrainingRequests();
    return;
  }
  // The outcome is in the notice itself; the reporter may never have applied to that job.
  if (n.type === 'report_resolved') return;
  if (n.type === 'chat_message' && n.jobId && n.applicantId) {
    // Opened inside DMs, which loads the job and chat from the server first (no false
    // "this job was deleted" while loading), and Back returns to DMs.
    chatContext = { jobId: n.jobId, applicationId: `${n.jobId}_${n.applicantId}`, applicantId: n.applicantId, returnToDMs: true, embeddedDM: true };
    currentView = 'jobs'; jobsSegment = 'dms';
  } else if (n.type === 'job_removed') {
    // The job is gone; the notice says why. The poster lands on Posted, applicants on Applied.
    const forPoster = n.forPoster === true || n.title === 'Your job was removed';
    currentView = 'jobs'; jobsSegment = forPoster ? 'posted' : 'applied';
    selectedPostingId = null; selectedAppId = null;
  } else if (n.type === 'application' || n.type === 'application_withdrawn') {
    currentView = 'postings';
    selectedPostingId = n.jobId;
  } else if (n.jobId && iApplied) {
    currentView = 'applications';
    selectedAppId = `${n.jobId}_${user.id}`;
  } else if (n.trainingId) {
    // Training approved, or (staff) a trainer is deleting their account: open the training.
    currentView = 'trainings';
    if (isSuperAdmin(user)) staffSubTab = 'trainings';
    navigateTo('#/trainings/' + n.trainingId);
    return;
  } else {
    return;
  }
  render();
}

// ═══════════════════════════════════════════════════════════════════════════════
// GROUPS SCREEN (NORMAL USER & ADMIN VIEW)
// The admin's normal Groups tab stays the ordinary user view (composer, apply links).
// Moderation happens only inside Staff!
// ═══════════════════════════════════════════════════════════════════════════════
// A group's icon (owner decision: optional, set by staff), or the default type icon.
function groupAvatarHtml(group, size) {
  const style = size ? `width:${size}px;height:${size}px;flex-shrink:0;` : '';
  if (group.iconUrl) {
    return `<div class="avatar group-icon-avatar" style="${style}"><img src="${escHtml(group.iconUrl)}" alt=""></div>`;
  }
  return `<div class="avatar ${group.type === 'technical' ? 'avatar-primary' : 'avatar-jade'}" style="${style}">
        ${group.type === 'technical' ? ICONS.code : ICONS.presentation}
      </div>`;
}

// Tapping the group name shows its info, like WhatsApp: icon, description, members, created.
async function showGroupInfo(gid) {
  const session = STATE;
  const response = await API.getGroupInfo(gid);
  if (STATE !== session) return;
  if (!response.ok) { toast(response.error, 'error'); return; }
  const group = (STATE.groups || []).find(g => g.id === gid);
  if (!group) return;
  Object.assign(group, response.group);
  const members = Number(group.memberCount) || 0;
  const created = group.createdAt
    ? new Date(group.createdAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
    : '—';
  showModal({
    title: 'Group info',
    body: `
      <div class="group-info">
        ${groupAvatarHtml(group, 80)}
        <div class="group-info-name">${escHtml(group.name)}</div>
        <div class="text-xs text-muted">${group.type === 'technical' ? 'Technical' : 'Non-technical'} group</div>
        <div class="group-info-section">
          <div class="group-info-label">Description</div>
          <div class="group-info-text">${group.description ? readMoreHtml(group.description) : '<span class="text-muted">No description yet.</span>'}</div>
        </div>
        <div class="group-info-stats">
          <div><div class="group-info-num">${members}</div><div class="text-xs text-muted">member${members === 1 ? '' : 's'}</div></div>
          <div><div class="group-info-num">${Number(group.postCount) || 0}</div><div class="text-xs text-muted">posts</div></div>
        </div>
        <div class="text-xs text-muted">Created ${escHtml(created)}</div>
      </div>`,
    actions: isStaff()
      ? [{ id: 'edit', label: 'Edit info', cls: 'btn-primary', fn: () => { setTimeout(() => showGroupInfoEditor(gid), 0); } },
         { id: 'close', label: 'Close', cls: 'btn-ghost' }]
      : [{ id: 'close', label: 'Close', cls: 'btn-ghost' }]
  });
}

// Staff edit a group's description and icon.
function showGroupInfoEditor(gid) {
  const group = (STATE.groups || []).find(g => g.id === gid);
  if (!group) return;
  showModal({
    title: `Edit ${escHtml(group.name)}`,
    body: `
      <div style="display:flex;flex-direction:column;gap:12px">
        <div>
          <label class="auth-label">Description (optional, up to 500 characters)</label>
          <textarea class="input auto-grow" id="grp-info-desc" rows="3" maxlength="500" style="width:100%;box-sizing:border-box;">${escHtml(group.description || '')}</textarea>
        </div>
        <div>
          <label class="auth-label">Icon (optional, JPG or PNG, up to 1 MB)</label>
          <input class="input" type="file" id="grp-info-icon" accept="image/jpeg,image/png">
          ${group.iconUrl ? `<label class="text-xs" style="display:flex;gap:6px;align-items:center;margin-top:6px;"><input type="checkbox" id="grp-info-remove-icon"> Remove the current icon</label>` : ''}
        </div>
      </div>`,
    actions: [
      {
        id: 'save',
        label: 'Save',
        cls: 'btn-primary',
        fn: async () => {
          const description = document.getElementById('grp-info-desc')?.value || '';
          const iconFile = document.getElementById('grp-info-icon')?.files?.[0] || null;
          const removeIcon = Boolean(document.getElementById('grp-info-remove-icon')?.checked);
          if (iconFile && (!['image/jpeg', 'image/png'].includes(iconFile.type) || iconFile.size > 1024 * 1024)) {
            toast('The icon must be a JPG or PNG of at most 1 MB.', 'error');
            return false;
          }
          const res = await API.updateGroupInfo(gid, { description, iconFile, removeIcon });
          if (!res.ok) { toast(res.error, 'error'); return false; }
          Object.assign(group, res.group);
          saveListCache();
          toast('Group info saved', 'success');
          render();
        }
      },
      { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
    ]
  });
}

// A group's posts are for its members (owner decision). Staff see every group.
function isGroupMember(group, user = me()) {
  return Boolean(group) && (isStaff(user) || group.joined !== false);
}

async function joinGroupNow(gid) {
  const res = await API.joinGroup(gid);
  if (!res.ok) { toast(res.error, 'error'); return false; }
  const group = (STATE.groups || []).find(g => g.id === gid);
  if (group) { group.joined = true; group.memberCount = res.memberCount; }
  // Owner rule: a new member sees the group's whole history, not only posts after joining
  // (unlike WhatsApp). The feed loads fresh from the newest post and scrolling up pages back
  // to the very first post. The groups list is refreshed too, because the server sends the
  // latest post title only to members.
  delete listCache.groupFeeds[gid];
  listCache.groupsAt = 0;
  saveListCache();
  toast(`You joined ${group ? group.name : 'the group'}`, 'success');
  return true;
}

function renderGroupsView(main) {
  // The list is refreshed when it is older than its cache time (new groups, latest posts).
  if (!isFresh(listCache.groupsAt, LIST_CACHE_MS.groups) && !groupsRefreshing) {
    groupsRefreshing = true;
    ensureGroups({ force: true }).then(loaded => {
      groupsRefreshing = false;
      if (loaded && currentView === 'groups' && main.isConnected) redrawKeepingFocus(() => renderGroupsView(main));
    });
  }
  const groups = [...(STATE.groups || [])].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
  const user = me();
  const staffView = isStaff(user);

  const groupRow = g => {
    const joined = isGroupMember(g, user);
    const isSelected = (g.id === selectedGroupId);
    // Latest post and post count are kept on the group by the server (no need to load jobs).
    // No count bubble on the row (owner decision): the count is in the group info.
    const preview = g.lastPostTitle ? g.lastPostTitle : 'No posts yet';
    const time = g.lastPostAt ? timeAgoShort(g.lastPostAt) : '';
    const postCount = Number(g.postCount) || 0;
    const members = Number(g.memberCount) || 0;

    if (!joined) {
      return `
    <div class="list-row ${isSelected ? 'selected' : ''}" data-gid="${g.id}">
      ${groupAvatarHtml(g)}
      <div class="list-row-content">
        <div class="list-row-title">${escHtml(g.name)}</div>
        <div class="list-row-meta">${members} member${members === 1 ? '' : 's'} · ${postCount} post${postCount === 1 ? '' : 's'}</div>
      </div>
      <div class="list-row-right">
        <button class="btn btn-sm btn-primary group-join-btn" data-join-gid="${g.id}">Join</button>
      </div>
    </div>`;
    }

    // WhatsApp-style "New" dot (owner rule, 1 Jan 2027): posts newer than the newest one this
    // person has seen here. Grey for a muted group. Hidden while the group is open.
    const isNew = Boolean(g.unread) && !isSelected;
    return `
    <div class="list-row ${isSelected ? 'selected' : ''} ${isNew ? 'has-new' : ''}" data-gid="${g.id}">
      ${groupAvatarHtml(g)}
      <div class="list-row-content">
        <div class="list-row-title">${escHtml(g.name)}</div>
        <div class="list-row-meta">${escHtml(preview)}</div>
      </div>
      <div class="list-row-right">
        <span class="list-row-time">${time}</span>
        ${isNew ? `<span class="group-new-dot ${g.muted ? 'muted' : ''}" aria-label="New posts">New</span>` : ''}
        <span class="group-preference-icons">${g.pinned ? '<span title="Pinned group" aria-label="Pinned group">📌</span>' : ''}${g.muted ? '<span title="Notifications muted" aria-label="Notifications muted">🔕</span>' : ''}</span>
      </div>
    </div>`;
  };

  let listRows;
  if (staffView) {
    listRows = groups.map(groupRow).join('');
  } else {
    const mine = groups.filter(g => isGroupMember(g, user));
    const others = groups.filter(g => !isGroupMember(g, user));
    listRows = `
      <div class="group-section-label">My groups</div>
      ${mine.length ? mine.map(groupRow).join('') : '<div class="group-section-empty">You have not joined any group yet. Join one below to see its jobs and post in it.</div>'}
      ${others.length ? `<div class="group-section-label">Other groups</div>${others.map(groupRow).join('')}` : ''}`;
  }

  main.innerHTML = `
  <div class="list-pane">
    <div class="list-pane-header">
      <span class="list-pane-title">Groups</span>
    </div>
    <div class="list-pane-body">${listRows}</div>
  </div>
  <div class="detail-pane ${selectedGroupId ? 'open' : ''}" id="groups-detail-pane"></div>`;

  main.querySelectorAll('.list-row[data-gid]').forEach(row => {
    row.addEventListener('click', () => {
      selectedGroupId = row.dataset.gid;
      // Opening the group shows its new posts; the server records it when it sends them.
      const opened = (STATE.groups || []).find(g => g.id === selectedGroupId);
      if (opened?.unread) { opened.unread = false; saveListCache(); }
      if (typeof groupSearch !== 'undefined' && groupSearch?.gid !== selectedGroupId) groupSearch = null;
      smartRefresh.quietChecks = 0; noteGroupInteraction();   // a newly opened group starts at 60 s
      updateImmersiveMode();
      renderGroupsView(main);
    });
  });
  main.querySelectorAll('.group-join-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      btn.disabled = true;
      const gid = btn.dataset.joinGid;
      if (await joinGroupNow(gid)) {
        selectedGroupId = gid;
        updateImmersiveMode();
      }
      renderGroupsView(main);
    });
  });

  const detailPane = document.getElementById('groups-detail-pane');
  if (detailPane) renderNormalGroupFeed(detailPane, selectedGroupId);
}

// Redraws an open group without losing what the person was typing.
// scrollMode: 'bottom' (newest post) or { prevHeight, prevTop } to stay in place after
// older posts were added above.
// Text typed in a group's message box, kept per group so no redraw can lose it.
const composerDrafts = {};

// scrollMode 'stay': a background refresh keeps the reader's place (or the bottom, if they
// were at the bottom).
function redrawGroupFeed(pane, gid, scrollMode = 'bottom') {
  if (!pane.isConnected || selectedGroupId !== gid) return;
  if (scrollMode === 'stay') {
    const el = document.getElementById('group-feed-container');
    scrollMode = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 80 ? 'bottom' : { top: el.scrollTop };
  }
  redrawKeepingFocus(() => renderNormalGroupFeed(pane, gid, scrollMode));
}

async function loadOlderInGroup(pane, gid) {
  const feedEl = document.getElementById('group-feed-container');
  const before = feedEl ? { prevHeight: feedEl.scrollHeight, prevTop: feedEl.scrollTop } : 'bottom';
  const btn = document.getElementById('group-load-older-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Loading…'; }
  if (await loadOlderGroupPosts(gid)) redrawGroupFeed(pane, gid, before);
  else if (btn) { btn.disabled = false; btn.textContent = 'Load older posts'; }
}

function renderNormalGroupFeed(pane, gid, scrollMode = 'bottom') {
  const group = (STATE.groups || []).find(g => g.id === gid);
  if (!group) {
    pane.innerHTML = `<div class="detail-empty">${ICONS.users}<span>Select a group to view posts</span></div>`;
    return;
  }
  updateImmersiveMode();

  if (!isGroupMember(group)) {
    const members = Number(group.memberCount) || 0;
    pane.innerHTML = `
    <div class="group-detail-header" style="padding:10px 16px;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:8px;background:var(--surface)">
      <button class="chat-inline-back-btn" id="group-feed-back" aria-label="Back to groups" title="Back to groups">${ICONS.back}</button>
      <div style="font-size:15px;font-weight:700;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(group.name)}</div>
    </div>
    <div class="group-join-panel">
      ${groupAvatarHtml(group, 56)}
      <div style="font-size:18px;font-weight:800;color:var(--text);">${escHtml(group.name)}</div>
      <div class="text-sm text-muted">${members} member${members === 1 ? '' : 's'} · ${Number(group.postCount) || 0} posts</div>
      ${group.description ? `<div class="group-info-text" style="max-width:420px;text-align:center;">${readMoreHtml(group.description)}</div>` : ''}
      <div class="text-sm text-muted" style="max-width:320px;">Join this group to see its jobs and post your own. Joining is free, and you can leave any time.</div>
      <button class="btn btn-primary" id="group-join-panel-btn">Join group</button>
    </div>`;
    document.getElementById('group-feed-back')?.addEventListener('click', () => {
      selectedGroupId = null;
      pane.classList.remove('open');
      document.querySelectorAll('.list-row.selected').forEach(r => r.classList.remove('selected'));
      updateImmersiveMode();
    });
    document.getElementById('group-join-panel-btn')?.addEventListener('click', async (e) => {
      e.currentTarget.disabled = true;
      await joinGroupNow(gid);
      const main = document.getElementById('main-content');
      if (main && currentView === 'groups') renderGroupsView(main);
    });
    return;
  }

  // WhatsApp-style search open: the search bar and results replace the header and the feed.
  if (typeof groupSearch !== 'undefined' && groupSearch?.gid === gid) {
    pane.innerHTML = groupSearchPaneHtml(group);
    wireGroupSearch(pane);
    return;
  }

  // Posts come from the server a page at a time: today's (at least 25), then 20 older ones
  // each time the person scrolls to the top. Refreshed after 1 minute.
  const feed = listCache.groupFeeds[gid];
  if ((!feed || !isFresh(feed.at, LIST_CACHE_MS.jobs)) && !groupFeedErrors[gid]) {
    ensureGroupFeed(gid).then(changed => { if (changed) redrawGroupFeed(pane, gid, feed ? 'stay' : 'bottom'); });
  }
  const byId = new Map((STATE.jobs || []).map(j => [j.id, j]));
  // WhatsApp order: oldest at the top, newest at the bottom.
  const jobs = (feed ? feed.ids : [])
    .map(id => byId.get(id))
    .filter(j => j && !j.removed)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const postCount = Math.max(Number(group.postCount) || 0, jobs.length);
  const user = me();

  // A repost is the same job posted again: each posting time is its own message, and the
  // earlier messages stay where they were (owner decision).
  const posts = jobs.flatMap(j => postedTimesOf(j).map((at, i) => ({ j, at, isRepost: i > 0 })))
    .sort((a, b) => a.at - b.at);

  const bubbleRows = posts.map(({ j, at, isRepost }) => {
    const posterHandle = posterNameOf(j);
    const isMine = (j.posterId === user.id);
    const spotsFilled = j.spotsFilled || 0;
    const spotsTotal = j.spotsTotal || 1;
    const myApplication = (STATE.applications || []).find(a => a.jobId === j.id && a.applicantId === user.id);
    const earlier = !myApplication && appliedEarlier(j.id);
    const canApply = !isMine && !isStaff(user) && hasAvailableSlot(j) && !j.onBehalf && !myApplication && !earlier;
    const appsCount = Number(j.applicantCount) || 0;
    const closedText = j.closed ? 'Applications closed' : !hasAvailableSlot(j) ? 'Currently filled — may reopen' : '';

    let contentHtml = '';
    if (j.postType === 'template') {
      contentHtml = `<div class="bubble-template-text">${readMoreHtml(j.template || '')}</div>`;
    } else {
      const skillsHtml = (j.skills || []).map(s => `<span class="chip skill">${escHtml(s)}</span>`).join('');
      contentHtml = `
      <div class="bubble-skills">${skillsHtml}</div>
      <div class="bubble-meta-line">${escHtml(j.location || 'Remote')}${j.onBehalf ? '' : ` · ${spotsText(j)}`}</div>`;
    }

    return `
    <div class="bubble-wrap ${isMine ? 'mine' : 'theirs'}" data-post-job="${escHtml(j.id)}" data-post-at="${at}">
      <div class="bubble-card">
        ${isRepost ? `<div class="bubble-repost-tag">${ICONS.repost} Reposted</div>` : ''}
        <div class="bubble-header">
          <span class="bubble-handle">${escHtml(posterHandle)}</span>
          <span class="bubble-time">${j.editedAt ? 'Edited · ' : ''}${timeAgo(at)}${isMine && canEditMessage(j.createdAt) ? ` <button type="button" class="message-edit-btn" data-edit-job="${escHtml(j.id)}">Edit</button>` : ''}</span>
        </div>
        <div class="bubble-title">${jobLabelHtml(j)}</div>
        ${contentHtml}
        ${jobAttachmentHtml(j)}
        ${onBehalfContactHtml(j)}
        <div class="bubble-footer">
          ${j.onBehalf ? `
            <span class="text-xs text-muted">${isMine ? 'Posted on behalf · no applications' : 'Contact the number above'}</span>
          ` : isMine ? `
            <span class="text-xs text-muted">${spotsText(j)}</span>
          ` : canApply ? `
            <a href="#" class="bubble-footer-link apply-link" data-jid="${j.id}">${ICONS.paperclip} Attach resume to apply</a>
          ` : myApplication ? `
            <span class="text-xs text-muted">You applied</span>
          ` : earlier ? `
            <span class="text-xs text-muted">You applied earlier</span>
          ` : `
            <span class="text-xs text-muted">${closedText}</span>
          `}
          <span class="bubble-footer-meta">${j.onBehalf ? '' : `${appsCount} applied · `}${timeAgoShort(at)}</span>
        </div>
      </div>
    </div>`;
  }).join('');

  pane.innerHTML = `
  <div class="group-detail-header" style="padding:10px 16px;border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between;background:var(--surface)">
    <div style="display:flex;align-items:center;gap:8px;min-width:0">
      <button class="chat-inline-back-btn" id="group-feed-back" aria-label="Back to groups" title="Back to groups">
        ${ICONS.back}
      </button>
      <button class="group-info-trigger" id="group-info-btn" title="Group info" aria-label="Group info">
      ${groupAvatarHtml(group, 32)}
      <div style="min-width:0;text-align:left;">
        <div style="font-size:15px;font-weight:700;line-height:1.2;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text);">${escHtml(group.name)}</div>
        <div class="text-xs text-muted" style="line-height:1.2;">${Number(group.memberCount) || 0} member${Number(group.memberCount) === 1 ? '' : 's'} · tap for group info</div>
      </div>
      </button>
    </div>
    ${groupMenuHtml(group, isStaff(user))}
  </div>

  <div class="group-feed" id="group-feed-container">
    ${feed && feed.nextCursor ? `
      <div style="text-align:center;padding:8px 0 4px">
        <button class="btn btn-ghost btn-sm" id="group-load-older-btn">Load older posts</button>
      </div>` : ''}
    ${!feed && groupFeedErrors[gid] ? `<div class="text-sm text-muted" style="text-align:center;padding:40px 0">${escHtml(groupFeedErrors[gid])}<div style="margin-top:10px"><button class="btn btn-ghost btn-sm" id="group-feed-retry">Try again</button></div></div>`
      : !feed ? '<div class="text-sm text-muted" style="text-align:center;padding:40px 0">Loading posts…</div>'
      : jobs.length === 0 ? '<div class="text-sm text-muted" style="text-align:center;padding:40px 0">No posts in this group yet. Post the first trainer role below!</div>' : bubbleRows}
  </div>

  
  <!-- Group chat is off (owner decision). Groups hold job posts only. -->

  <div class="composer">
    <div class="composer-inner">
      <div class="composer-row">
        <div class="composer-title-wrap">
          <input class="input" type="text" id="composer-title" maxlength="120" placeholder="Job title (e.g. React Native Trainer)" value="${escHtml(composerDrafts[gid]?.title || '')}">
          <span class="composer-required" aria-hidden="true" title="Required">*</span>
        </div>
        <button class="btn-round btn-round-ghost" id="composer-repost-btn" aria-label="Repost one of your jobs" title="Repost one of your jobs">${ICONS.repost}</button>
      </div>
      <div id="composer-attach-chip"></div>
      <div class="composer-row">
        <button class="composer-attach-btn" id="composer-attach-btn" type="button" aria-label="Attach a file" title="Attach a file (PDF, image, XLSX, DOC; up to 5 MB)">${ICONS.paperclip}</button>
        <input type="file" id="composer-attach-input" accept="${JOB_ATTACH_ACCEPT}" hidden>
        <textarea class="input auto-grow" id="composer-template" rows="1" maxlength="5000" placeholder="Type your job requirements">${escHtml(composerDrafts[gid]?.template || '')}</textarea>
        <button class="btn-round" id="composer-send-btn" aria-label="Send job posting">${ICONS.send}</button>
      </div>
      <div class="composer-footer">
        <a href="#" id="composer-form-link" class="link-utility">Use the form instead</a>
        <span class="text-muted text-xs">${isStaff(user) ? 'Free for staff' : 'Cost: 1 coin'}</span>
      </div>
    </div>
  </div>`;

  pane.querySelectorAll('[data-edit-job]').forEach(button => button.addEventListener('click', () => {
    const job = STATE.jobs.find(j => j.id === button.dataset.editJob);
    if (job) openJobPostEditor(job, () => redrawGroupFeed(pane, gid, 'stay'));
  }));

  const feedEl = document.getElementById('group-feed-container');
  if (feedEl) {
    // Open at the newest post; after loading older posts, stay where the reader was.
    feedEl.scrollTop = scrollMode === 'bottom'
      ? feedEl.scrollHeight
      : typeof scrollMode.top === 'number' ? scrollMode.top
      : feedEl.scrollHeight - scrollMode.prevHeight + scrollMode.prevTop;

    // Scrolling to the top loads older posts (the button does the same).
    feedEl.addEventListener('scroll', () => {
      noteGroupInteraction();   // someone reading keeps the 60-second refresh
      if (feedEl.scrollTop < 60 && listCache.groupFeeds[gid]?.nextCursor && !listCache.groupFeeds[gid].loading) {
        loadOlderInGroup(pane, gid);
      }
    });
  }
  document.getElementById('group-load-older-btn')?.addEventListener('click', () => loadOlderInGroup(pane, gid));
  document.getElementById('group-feed-retry')?.addEventListener('click', () => {
    delete groupFeedErrors[gid];
    redrawGroupFeed(pane, gid);
    ensureGroupFeed(gid, { force: true }).then(() => redrawGroupFeed(pane, gid));
  });
  ['composer-title', 'composer-template'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', () => {
      noteGroupInteraction();
      composerDrafts[gid] = {
        title: document.getElementById('composer-title')?.value || '',
        template: document.getElementById('composer-template')?.value || ''
      };
    });
  });
  const draftBox = document.getElementById('composer-template');
  if (draftBox && draftBox.value) fitTextBox(draftBox);
  
  
  document.getElementById('group-feed-back')?.addEventListener('click', () => {
    selectedGroupId = null;
    pane.classList.remove('open');
    document.querySelectorAll('#groups-detail-pane').forEach(el => el.classList.remove('open'));
    document.querySelectorAll('.list-row.selected').forEach(r => r.classList.remove('selected'));
    updateImmersiveMode();
  });

  pane.querySelectorAll('.apply-link').forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      applyToJob(link.dataset.jid);
    });
  });

  document.getElementById('composer-form-link')?.addEventListener('click', (e) => {
    e.preventDefault();
    openJobFormModal(gid);
  });

  document.getElementById('composer-repost-btn')?.addEventListener('click', () => openRepostPicker(gid));
  drawComposerAttachment(gid);
  document.getElementById('composer-attach-btn')?.addEventListener('click', () => {
    document.getElementById('composer-attach-input')?.click();
  });
  document.getElementById('composer-attach-input')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const problem = jobAttachmentProblem(file);
    if (problem) { toast(problem, 'error'); return; }
    composerAttachment = { gid, file };
    composerRequestId = null;   // a different file is a different post upload
    drawComposerAttachment(gid);
  });
  document.getElementById('group-info-btn')?.addEventListener('click', () => showGroupInfo(gid));
  wireGroupTools(pane, gid);

  document.getElementById('composer-send-btn')?.addEventListener('click', async (e) => {
    const sendBtn = e.currentTarget;
    if (sendBtn.disabled) return;
    const title = document.getElementById('composer-title')?.value.trim();
    const template = document.getElementById('composer-template')?.value.trim();
    if (!title) { toast('Job title is required', 'error'); return false; }

    // The same composed post keeps its requestId until it is published, so a retry after a
    // slow or failed answer can never publish it twice.
    // The ID belongs to one group: posting the same text in another group is a new post
    // (otherwise a retry there could return the earlier post in the first group).
    if (!composerRequestId || composerRequestId.gid !== gid) composerRequestId = { gid, id: newRequestId() };
    const attachmentFile = composerAttachment && composerAttachment.gid === gid ? composerAttachment.file : null;
    const jobData = {
      requestId: composerRequestId.id,
      attachmentFile,
      groupId: gid,
      title,
      postType: 'template',
      template: template || '',
      location: '',
      skills: [],
      spotsTotal: 0,
      pay: '',
      endDate: ''
    };
    // Preview first (owner decision); the post is sent only after "Post".
    showPostPreview(jobData, async (finalData) => {
      sendBtn.disabled = true;
      const posted = await createJobPost(finalData);
      if (posted) {
        composerRequestId = null; composerAttachment = null; drawComposerAttachment(gid);
        delete composerDrafts[gid];
        ['composer-title', 'composer-template'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
      }
      if (sendBtn.isConnected) sendBtn.disabled = false;
      return posted;
    });
  });
}
let composerRequestId = null;   // { gid, id } of the post being composed
let composerAttachment = null;   // { gid, file } chosen in a group's composer

// Job post attachment (owner decision): one PDF, JPG, PNG, XLSX, DOC or DOCX of at most 5 MB.
const JOB_ATTACH_ACCEPT = '.pdf,.jpg,.jpeg,.png,.xlsx,.doc,.docx';
function jobAttachmentProblem(file) {
  const extension = (file.name.toLowerCase().match(/\.[a-z0-9]+$/) || [''])[0];
  if (!JOB_ATTACH_ACCEPT.split(',').includes(extension)) return 'Attach a PDF, JPG, PNG, XLSX, DOC or DOCX file.';
  if (!file.size || file.size > 5 * 1024 * 1024) return 'The attachment must be at most 5 MB.';
  return '';
}
function fileSizeText(bytes) {
  const n = Number(bytes) || 0;
  return n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}
function drawComposerAttachment(gid) {
  const box = document.getElementById('composer-attach-chip');
  if (!box) return;
  const chosen = composerAttachment && composerAttachment.gid === gid ? composerAttachment.file : null;
  box.innerHTML = chosen ? `
    <div class="attach-chip">
      ${ICONS.paperclip}
      <span class="attach-chip-name">${escHtml(chosen.name)}</span>
      <span class="text-xs text-muted">${fileSizeText(chosen.size)}</span>
      <button type="button" class="attach-chip-remove" id="composer-attach-remove" aria-label="Remove attachment">✕</button>
    </div>` : '';
  document.getElementById('composer-attach-remove')?.addEventListener('click', () => {
    composerAttachment = null;
    composerRequestId = null;
    drawComposerAttachment(gid);
  });
}
// The file shown on a post: name and size, opens in a new tab.
function jobAttachmentHtml(job) {
  const a = job && job.attachment;
  if (!a || !a.url) return '';
  return `<a class="post-attachment" href="${escHtml(a.url)}" target="_blank" rel="noopener noreferrer">
      ${ICONS.paperclip}<span class="post-attachment-name">${escHtml(a.name || 'Attachment')}</span>
      <span class="text-xs text-muted">${fileSizeText(a.size)}</span></a>`;
}


// ── Post on behalf of someone (owner decision, 20 Dec 2026) ───────────────────
// A tick box in the preview ("Check your post"): "Post on behalf of", then the person's name
// (optional) and phone number. Such a post has no Apply option; it says "Contact {name} on {phone} for the
// training and details." Indian mobile numbers only (the server checks again).
function onBehalfFieldsHtml(prefix) {
  return `
    <div class="onbehalf-box">
      <label class="onbehalf-check">
        <input type="checkbox" id="${prefix}-ob-check">
        <span>Post on behalf of</span>
      </label>
      <div class="onbehalf-fields hidden" id="${prefix}-ob-fields">
        <div class="onbehalf-row">
          <input class="input" id="${prefix}-ob-name" maxlength="60" placeholder="Name (optional)" autocomplete="off">
          <input class="input" id="${prefix}-ob-phone" type="tel" inputmode="tel" maxlength="16" placeholder="Phone number *" autocomplete="off">
        </div>
        <div class="onbehalf-note">No Apply button on this post. People contact this number instead.</div>
      </div>
    </div>`;
}

function wireOnBehalf(prefix, onToggle) {
  const check = document.getElementById(`${prefix}-ob-check`);
  const fields = document.getElementById(`${prefix}-ob-fields`);
  if (!check || !fields) return;
  check.addEventListener('change', () => {
    fields.classList.toggle('hidden', !check.checked);
    if (check.checked) document.getElementById(`${prefix}-ob-phone`)?.focus();
    if (onToggle) onToggle(check.checked);
  });
}

// The 10 digits of an Indian mobile number, or '' if it is not one. Accepts +91, 91 or 0 first.
function indianMobileDigits(raw) {
  let digits = String(raw || '').replace(/[\s()-]/g, '');
  if (digits.startsWith('+91')) digits = digits.slice(3);
  else if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : '';
}
function formatIndianPhone(phone) {
  const digits = indianMobileDigits(phone);
  return digits ? `+91 ${digits.slice(0, 5)} ${digits.slice(5)}` : String(phone || '');
}

// { onBehalf: null } when not ticked; { onBehalf: { name, phone } }; or { error }.
function readOnBehalf(prefix) {
  if (!document.getElementById(`${prefix}-ob-check`)?.checked) return { onBehalf: null };
  const name = (document.getElementById(`${prefix}-ob-name`)?.value || '').trim().replace(/\s+/g, ' ');
  const digits = indianMobileDigits(document.getElementById(`${prefix}-ob-phone`)?.value);
  if (!digits) return { error: 'Enter a 10-digit Indian mobile number (for example 98765 43210).' };
  if (name && name.length < 2) return { error: 'The name must have at least 2 letters (or leave it empty).' };
  return { onBehalf: { name, phone: `+91${digits}` } };
}

// "Contact Ravi on +91 98765 43210 for the training and details." with a tap-to-call link.
function onBehalfContactHtml(job) {
  const ob = job && job.onBehalf;
  if (!ob || !ob.phone) return '';
  const phone = `<a class="onbehalf-phone" href="tel:${escHtml(ob.phone)}">${escHtml(formatIndianPhone(ob.phone))}</a>`;
  const who = ob.name ? `<strong>${escHtml(ob.name)}</strong> on ${phone}` : phone;
  return `<div class="onbehalf-contact">Contact ${who} for the training and details.</div>`;
}

// Preview before posting (owner decision): shows the post as others will see it, with the
// "Post on behalf of" tick box (owner decision, 20 Dec 2026: it lives here, not in the
// message box or the form). onConfirm(finalJobData) posts and returns the job when it worked;
// then every open box closes.
function showPostPreview(jobData, onConfirm) {
  if (document.getElementById('pv-ob-check')) return;   // a preview is already open
  const group = (STATE.groups || []).find(g => g.id === jobData.groupId);
  const staff = isStaff();
  const body = jobData.postType === 'template'
    ? (jobData.template ? `<div class="bubble-template-text">${escHtml(jobData.template)}</div>` : '')
    : `${(jobData.skills || []).length ? `<div class="bubble-skills">${jobData.skills.map(sk => `<span class="chip skill">${escHtml(sk)}</span>`).join('')}</div>` : ''}
       <div class="bubble-meta-line">${escHtml(jobData.location || 'Remote')}<span id="pv-spots"> · ${escHtml(spotsText(jobData))}</span></div>
       ${jobData.pay ? `<div class="bubble-meta-line">${escHtml(jobData.pay)}</div>` : ''}`;
  const file = jobData.attachmentFile
    ? `<div class="post-attachment">${ICONS.paperclip}<span class="post-attachment-name">${escHtml(jobData.attachmentFile.name)}</span><span class="text-xs text-muted">${fileSizeText(jobData.attachmentFile.size)}</span></div>`
    : '';
  showModal({
    title: 'Check your post',
    body: `
      <div class="post-preview-where">Posting in <strong>${escHtml(group?.name || 'the group')}</strong>. Is everything right?</div>
      <div class="post-preview">
        <div class="bubble-card">
          <div class="bubble-title">${escHtml(jobData.title)}</div>
          ${body}
          ${file}
          <div id="pv-contact"></div>
          <div class="bubble-footer">
            <span class="text-xs text-muted" id="pv-footer">People can attach a resume to apply.</span>
          </div>
        </div>
      </div>
      ${onBehalfFieldsHtml('pv')}
      <div class="text-xs text-muted" style="margin-top:10px">${staff ? 'Free for staff.' : 'Posting costs 1 coin.'}</div>`,
    actions: [
      {
        id: 'confirm_post',
        label: staff ? 'Post' : 'Post (1 coin)',
        cls: 'btn-primary',
        fn: async () => {
          const behalf = readOnBehalf('pv');
          if (behalf.error) { toast(behalf.error, 'error'); document.getElementById('pv-ob-phone')?.focus(); return false; }
          // An "on behalf of" post takes no applications, so it has no spots.
          const finalData = { ...jobData, onBehalf: behalf.onBehalf, ...(behalf.onBehalf ? { spotsTotal: 0 } : {}) };
          const posted = await onConfirm(finalData);
          if (!posted) return false;
          document.querySelectorAll('.modal-overlay').forEach(o => o.remove());
        }
      },
      { id: 'edit', label: 'Edit', cls: 'btn-ghost' }
    ]
  });

  // The preview follows the tick box and the number as they are typed.
  const refresh = () => {
    const ticked = Boolean(document.getElementById('pv-ob-check')?.checked);
    const name = (document.getElementById('pv-ob-name')?.value || '').trim();
    const digits = indianMobileDigits(document.getElementById('pv-ob-phone')?.value);
    const contact = document.getElementById('pv-contact');
    if (contact) {
      contact.innerHTML = ticked
        ? (digits ? onBehalfContactHtml({ onBehalf: { name, phone: `+91${digits}` } })
          : '<div class="onbehalf-contact text-muted">Contact … for the training and details.</div>')
        : '';
    }
    const footer = document.getElementById('pv-footer');
    if (footer) footer.textContent = ticked ? 'No Apply button: people contact the number above.' : 'People can attach a resume to apply.';
    document.getElementById('pv-spots')?.classList.toggle('hidden', ticked);
  };
  wireOnBehalf('pv', refresh);
  ['pv-ob-name', 'pv-ob-phone'].forEach(id => document.getElementById(id)?.addEventListener('input', refresh));
}

// ── Job Post Creation & 1 Coin Spend Rule ──────────────────────────────────────

// KYC is optional (owner decision). A verified user gets a blue tick next to their name,
// like Instagram; it changes nothing they can do. With no user given, the tick is drawn.
function isKycVerifiedUser(user) {
  // "verified" on a user means a verified EMAIL, which is not KYC: only kycVerified counts.
  return Boolean(user && (user.kycVerified === true || user.kycStatus === 'Verified'));
}
function verifiedTick(user) {
  if (user !== undefined && !isKycVerifiedUser(user)) return '';
  return '<span class="verified-tick" title="Verified" aria-label="Verified"><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="#1D9BF0" d="M22.5 12.5c0-1.58-.88-2.95-2.18-3.65.15-.44.23-.91.23-1.4 0-2.21-1.71-4-3.82-4-.47 0-.92.08-1.34.25C14.77 2.38 13.48 1.5 12 1.5s-2.77.88-3.39 2.2c-.42-.17-.87-.25-1.34-.25-2.11 0-3.82 1.79-3.82 4 0 .49.08.96.23 1.4C2.38 9.55 1.5 10.92 1.5 12.5c0 1.5.8 2.8 1.98 3.53-.03.2-.04.4-.04.6 0 2.21 1.71 4 3.82 4 .47 0 .92-.08 1.34-.25.62 1.32 1.91 2.2 3.4 2.2s2.78-.88 3.4-2.2c.42.17.87.25 1.34.25 2.11 0 3.82-1.79 3.82-4 0-.2-.01-.4-.04-.6 1.18-.73 1.98-2.03 1.98-3.53z"/><path fill="#fff" d="M10.5 16.6l-3.6-3.6 1.4-1.4 2.2 2.2 5.2-5.2 1.4 1.4z"/></svg></span>';
}

// One post at a time: a second tap while the first is still sending does nothing.
let postingInFlight = false;
function newRequestId() {
  return (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`)
    .replace(/[^A-Za-z0-9_-]/g, '');
}

async function createJobPost(jobData, options = {}) {
  const user = me();
  if (!user) return;
  if (postingInFlight) return;
  if (!jobData.requestId) jobData = { ...jobData, requestId: newRequestId() };
  postingInFlight = true;
  try {
    return await createJobPostNow(user, jobData, options);
  } finally {
    postingInFlight = false;
  }
}

async function createJobPostNow(user, jobData, options) {

  // KYC is optional (owner decision): it never blocks posting.

  // Firebase is now responsible for creating the job and deducting coins.
  const result = await API.postJob(jobData);

  if (!result || !result.ok) {
    const errorMessage = result?.error || 'Unable to publish job.';

    if (errorMessage.toLowerCase().includes('coin')) {
      showOutOfCoinsModal();
    } else {
      toast(errorMessage, 'error');
    }

    return;
  }

  // Update the user's balance only after Firebase confirms success (staff have no coins).
  if (!isStaff(user)) user.coins = result.coins;
  API.setCurrentUser(user);

  // Show my new job at once in the Jobs list and its group.
  showMyNewJob(result.job);

  // Refresh the actual wallet ledger from Firebase.
  try {
    const wallet = await API.getWallet(user.id);
    if (wallet && wallet.ok) {
      user.coins = wallet.coins;
      STATE.ledger = wallet.ledger || [];
      API.setCurrentUser(user);
    }
  } catch (error) {
    console.error('Wallet refresh after job posting failed:', error);
  }

  saveState();
  updateCoinDisplay(true);

  toast(
    isStaff(user) ? 'Job published successfully!' : `Job published successfully! You have ${user.coins} coins left.`,
    'accent'
  );

  if (!options.deferRender) render();

  return result.job;
}


function openJobFormModal(defaultGroupId = null) {
  // Users post only in groups they joined (owner decision); staff in any group.
  const groups = (STATE.groups || []).filter(g => isGroupMember(g));
  // One ID per group for this form, however often "Post" is tapped. Per group, so that after
  // a failed try, choosing another group makes a new post instead of returning the first one.
  let formRequestIds = {};
  let formAttachment = null;
  setTimeout(() => {
    document.getElementById('fm-attach')?.addEventListener('change', (e) => {
      const file = e.target.files?.[0] || null;
      const problem = file ? jobAttachmentProblem(file) : '';
      if (problem) { toast(problem, 'error'); e.target.value = ''; return; }
      formAttachment = file;
      formRequestIds = {};   // a different file is a different upload
      const label = document.getElementById('fm-attach-label');
      if (label) label.textContent = file ? `${file.name} (${fileSizeText(file.size)})` : 'Attach a file (PDF, image, XLSX, DOC; up to 5 MB)';
    });
  }, 0);
  const groupOptions = groups.map(g => `<option value="${g.id}" ${g.id === defaultGroupId ? 'selected' : ''}>${escHtml(g.name)} (${g.type})</option>`).join('');

  showModal({
    title: 'Post a trainer role (Form)',
    body: `
      <div style="display:flex;flex-direction:column;gap:10px">
        <div>
          <label class="auth-label">Group</label>
          <select class="input" id="fm-group">${groupOptions}</select>
        </div>
        <div>
          <label class="auth-label">Job title *</label>
          <input class="input" id="fm-title" maxlength="120" placeholder="e.g. Flutter Specialist Trainer">
        </div>
        <div>
          <label class="auth-label">Location</label>
          <input class="input" id="fm-location" maxlength="150" placeholder="e.g. Remote or Mumbai">
        </div>
        <div>
          <label class="auth-label">Skills (comma-separated)</label>
          <input class="input" id="fm-skills" maxlength="600" placeholder="e.g. Flutter, Dart, Firebase">
        </div>
        <div>
          <label class="auth-label">Total spots</label>
          <input class="input" type="number" id="fm-spots" min="0" max="50" placeholder="Number of openings (0 = unlimited)" required>
        </div>
        <div>
          <label class="auth-label">Pay / Rate (optional)</label>
          <input class="input" id="fm-pay" maxlength="150" placeholder="e.g. ₹1,000/hour">
        </div>
        <div>
          <label class="auth-label">Attachment (optional)</label>
          <label class="form-attach-pick">
            ${ICONS.paperclip}<span id="fm-attach-label">Attach a file (PDF, image, XLSX, DOC; up to 5 MB)</span>
            <input type="file" id="fm-attach" accept="${JOB_ATTACH_ACCEPT}" hidden>
          </label>
        </div>
      </div>
      <div style="font-size:11px;color:var(--muted);margin-top:10px">${isStaff() ? 'Free for staff.' : 'Posting costs 1 coin.'}</div>`,
    actions: [
      {
        id: 'post',
        label: 'Preview',
        cls: 'btn-primary',
        fn: async () => {
          // Returning false keeps the form open (to fix a field, or under the preview).
          const title = (document.getElementById('fm-title')?.value || '').trim();
          if (!title) { toast('Job title is required', 'error'); return false; }
          const gid = document.getElementById('fm-group')?.value;
          if (!gid) { toast('Join a group first to post in it.', 'error'); return false; }
          const location = document.getElementById('fm-location')?.value.trim() || '';
          const skillsRaw = document.getElementById('fm-skills')?.value || '';
          const skills = skillsRaw.split(',').map(s => s.trim()).filter(Boolean);
          if (skills.length > 30) { toast('Add at most 30 skills.', 'error'); return false; }
          if (skills.some(sk => sk.length > 40)) { toast('Each skill can be at most 40 characters.', 'error'); return false; }
          const spotsRaw = (document.getElementById('fm-spots')?.value || '').trim();
          const spotsTotal = /^\d{1,2}$/.test(spotsRaw) ? parseInt(spotsRaw, 10) : NaN;

          // 0 means unlimited spots.
          if (!Number.isInteger(spotsTotal) || spotsTotal < 0 || spotsTotal > 50) {
            toast('Enter 0 to 50 openings (0 = unlimited).', 'error');
            return false;
          }

          const pay = document.getElementById('fm-pay')?.value.trim();

          const jobData = {
            requestId: formRequestIds[gid] || (formRequestIds[gid] = newRequestId()),
            attachmentFile: formAttachment,
            groupId: gid,
            title,
            location,
            skills,
            spotsTotal,
            pay,
            postType: 'form'
          };
          // "Post on behalf of" is chosen in the preview.
          showPostPreview(jobData, finalData => createJobPost(finalData));
          return false;
        }
      },
      { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
    ]
  });
}


function applyToJob(jid, options = {}) {
  const user = me();
  if (!user) return;
  if (isStaff(user)) {
    toast('Staff accounts do not apply for jobs.', 'info');
    return;
  }

  const job = (STATE.jobs || []).find(j => j.id === jid);
  if (!job) return;
  if (job.onBehalf) {
    toast('This post takes no applications. Contact the number shown on it.', 'info');
    return;
  }

  // KYC is optional (owner decision): it never blocks applying.

  if (job.posterId === user.id) {
    toast("You cannot apply to your own posting.", 'error');
    return;
  }

  if (!hasAvailableSlot(job)) {
    toast(
      job.closed
        ? 'Applications are closed for this job.'
        : 'All positions are currently filled. This job may reopen if someone withdraws.',
      'primary'
    );
    return;
  }

  const existing = (STATE.applications || []).find(
    a => a.jobId === jid && a.applicantId === user.id
  );

  if (existing) {
    toast(`You have already applied (${existing.status}).`, 'primary');
    return;
  }

  const renderApplyModal = () => {
    const driveFiles = (STATE.driveFiles || []).filter(
      f => f.ownerId === user.id && !f.hidden
    );

    const fileOptions = driveFiles.length === 0
      ? '<option value="">No resume in Drive — add one with +</option>'
      : '<option value="">Select a resume from Drive…</option>' +
        driveFiles.map(f =>
          `<option value="${f.id}">${escHtml(f.name)} (${fmtFileSize(f.size)})</option>`
        ).join('');

    showModal({
      title: 'Apply to ' + jobLabelHtml(job),

      body: `
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
          <span style="font-size:13px;font-weight:600">Select a resume from Drive:</span>
          <button class="btn-round" id="apply-modal-add-btn"
            style="width:clamp(32px, 5.5vw, 36px); height:clamp(32px, 5.5vw, 36px);"
            aria-label="Add file from device"
            title="Add file from device">
            ${ICONS.plus}
          </button>
        </div>

        <div>
          <select class="input" id="apply-file-select">${fileOptions}</select>
        </div>

        <div id="apply-file-error" class="auth-error hidden"
          style="margin-top:10px"></div>

        <input type="file" id="apply-device-file-input" class="sr-only"
          accept=".pdf,.jpg,.jpeg,.png,.doc,.docx">

        <div style="font-size:11px;color:var(--muted);margin-top:8px">
          A resume is required. Applying is free of cost.
        </div>
      `,

      actions: [
        {
          id: 'submit',
          label: 'Submit application',
          cls: 'btn-apply',

          fn: async () => {
            const fileId =
              document.getElementById('apply-file-select')?.value || null;

            const selectedFile = fileId &&
              (STATE.driveFiles || []).find(file =>
                file.id === fileId &&
                file.ownerId === user.id &&
                !file.hidden
              );

            if (!selectedFile) {
              toast('A resume is required to apply.', 'error');
              return false;
            }

            if (!hasAvailableSlot(job)) {
              toast(
                'This job is no longer available. Please check again later.',
                'error'
              );
              return false;
            }

            const submitButton = document.querySelector(
              '.modal-overlay button[data-action="submit"]'
            );

            if (submitButton) {
              submitButton.disabled = true;
              submitButton.textContent = 'Submitting...';
            }

            const result = await API.createJobApplication(jid, fileId);

            if (!result.ok || !result.application) {
              toast(
                result.error || 'Could not submit your application.',
                'error'
              );
              if (/already applied/i.test(result.error || '')) {
                rememberAppliedEarlier(jid);
                const pane = document.getElementById('groups-detail-pane');
                if (pane && selectedGroupId) setTimeout(() => redrawGroupFeed(pane, selectedGroupId, 'stay'), 0);
              }

              if (submitButton) {
                submitButton.disabled = false;
                submitButton.textContent = 'Submit application';
              }

              return false;
            }

            const newApp = {
              ...result.application,
              appliedAt: result.application.appliedAt || Date.now(),
              lastActivity: result.application.lastActivity || Date.now()
            };

            if (!STATE.applications) {
              STATE.applications = [];
            }

            const existingIndex = STATE.applications.findIndex(
              a => a.jobId === jid && a.applicantId === user.id
            );

            if (existingIndex >= 0) {
              STATE.applications[existingIndex] = newApp;
            } else {
              STATE.applications.push(newApp);
            }

            job.lastActivity = Date.now();
            if (existingIndex < 0) job.applicantCount = (Number(job.applicantCount) || 0) + 1;

            saveState();

            toast('Application submitted successfully!', 'success');
            render();

            return true;
          }
        },

        { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
      ]
    });

    const fileInput = document.getElementById('apply-device-file-input');

    document.getElementById('apply-modal-add-btn')?.addEventListener(
      'click',
      () => fileInput?.click()
    );

    fileInput?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      const err = document.getElementById('apply-file-error');

      if (!file) return;

      const allowedExtensions = [
        '.pdf', '.jpg', '.jpeg', '.png', '.doc', '.docx'
      ];

      const extension = file.name.toLowerCase().match(/\.[^.]+$/)?.[0];

      if (!allowedExtensions.includes(extension)) {
        if (err) {
          err.textContent = 'Unsupported file type.';
          err.classList.remove('hidden');
        }
        return;
      }

      if (!file.size || file.size >= 10 * 1024 * 1024) {
        if (err) {
          err.textContent = 'File must be smaller than 10 MB.';
          err.classList.remove('hidden');
        }
        return;
      }

      const addButton = document.getElementById('apply-modal-add-btn');

      if (addButton) addButton.disabled = true;

      if (err) {
        err.textContent = 'Uploading resume to your private Drive...';
        err.classList.remove('hidden');
      }

      try {
        const uploadResult = await API.uploadDriveFile(file);

        if (!uploadResult.ok || !uploadResult.file) {
          throw new Error(
            uploadResult.error || 'Resume upload failed.'
          );
        }

        const uploadedFile = uploadResult.file;

        if (!STATE.driveFiles) {
          STATE.driveFiles = [];
        }

        const existingIndex = STATE.driveFiles.findIndex(
          f => f.id === uploadedFile.id
        );

        if (existingIndex >= 0) {
          STATE.driveFiles[existingIndex] = uploadedFile;
        } else {
          STATE.driveFiles.push(uploadedFile);
        }

        saveState();

        toast(`"${file.name}" uploaded to your private Drive.`, 'success');

        document.querySelector('.modal-overlay')?.remove();

        renderApplyModal();

        const select = document.getElementById('apply-file-select');
        if (select) select.value = uploadedFile.id;

      } catch (error) {
        console.error('Application resume upload failed:', error);

        const currentError = document.getElementById('apply-file-error');

        if (currentError) {
          currentError.textContent =
            error.message || 'Could not upload your resume.';
          currentError.classList.remove('hidden');
        }

        const currentAddButton =
          document.getElementById('apply-modal-add-btn');

        if (currentAddButton) currentAddButton.disabled = false;
      }
    });
  };

  renderApplyModal();
}


// ═══════════════════════════════════════════════════════════════════════════════
// JOBS SCREEN (USER & ADMIN VIEW)
// ═══════════════════════════════════════════════════════════════════════════════
// The old all-jobs "Browse" list and its search were removed on 1 Jan 2027 (owner rule: people
// find jobs in groups and use WhatsApp-style group search). renderJobDetail below is still used
// for a job's detail (group search, notifications, staff).
function renderJobDetail(pane, jid) {
  const job = (STATE.jobs || []).find(j => j.id === jid);
  if (!job) {
    pane.innerHTML = `<div class="detail-empty">${ICONS.briefcase}<span>Select a job posting to view details</span></div>`;
    return;
  }
  updateImmersiveMode();

  const group = (STATE.groups || []).find(g => g.id === job.groupId);
  const poster = getUser(job.posterId);
  const user = me();
  const isMine = (job.posterId === user.id);
  const isAvailable = hasAvailableSlot(job);
  const remainingDays = Math.ceil(jobDaysRemaining(job));
  const isLowActivity = remainingDays <= WARN_DAYS;

  const existingApp = (STATE.applications || []).find(a => a.jobId === jid && a.applicantId === user.id);

  pane.innerHTML = `
  <div class="detail-header">
    <div style="display:flex;align-items:center;gap:6px;min-width:0;margin-bottom:4px;">
      <button class="chat-inline-back-btn" id="job-detail-back" aria-label="Back to jobs list" title="Back to jobs list">
        ${ICONS.back}
      </button>
      <div class="detail-title" style="margin:0;">${jobLabelHtml(job)}</div>
    </div>
    <div class="detail-meta">
      ${escHtml(group?.name || 'Group')} · Posted ${timeAgo(job.createdAt)}${job.onBehalf ? ' · Posted on behalf of someone' : ` · ${spotsText(job)}`}
    </div>
    <div class="countdown ${isLowActivity ? 'warn' : ''}" style="margin-top:6px">
      Removed in ${remainingDays} days if there is no activity
    </div>
  </div>

  <div class="detail-body">
    ${job.skills && job.skills.length > 0 ? `
    <div class="section-title">Required skills</div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:20px">
      ${job.skills.map(s => `<span class="chip skill">${escHtml(s)}</span>`).join('')}
    </div>` : ''}

    ${job.pay ? `
    <div class="section-title">Rate / Compensation</div>
    <div style="font-weight:600;margin-bottom:20px;color:var(--text)">${escHtml(job.pay)}</div>` : ''}

    ${job.template ? `
    <div class="section-title">Job template / Description</div>
    <div style="white-space:pre-wrap;background:var(--surface2);padding:14px;border-radius:12px;margin-bottom:20px;font-size:13px;line-height:1.6">
      ${escHtml(job.template)}
    </div>` : ''}

    ${job.attachment && job.attachment.url ? `
    <div class="section-title">Attachment</div>
    <div style="margin-bottom:20px">${jobAttachmentHtml(job)}</div>` : ''}

    <div class="section-title">Posted by</div>
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:24px">
      <div class="avatar avatar-primary">${escHtml(nameInitials(posterNameOf(job)))}</div>
      <div>
        <div style="font-weight:700">${escHtml(posterNameOf(job))}</div>
        ${job.onBehalf ? '<div class="text-xs text-muted">Posted on behalf of someone</div>' : ''}
      </div>
    </div>

    ${job.onBehalf ? `
    <div class="section-title">Contact</div>
    <div style="margin-bottom:20px">${onBehalfContactHtml(job)}</div>` : ''}

    <!-- Actions -->
    <div style="margin-top:30px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">
      ${job.onBehalf ? `
        ${isMine ? '<span class="badge badge-accent">Your posting</span>' : `<a class="btn btn-primary" href="tel:${escHtml(job.onBehalf.phone)}">Call ${escHtml(job.onBehalf.name || formatIndianPhone(job.onBehalf.phone))}</a>`}
        ${isMine ? '' : `<button class="btn btn-ghost" id="job-report-btn" style="min-height:clamp(38px, 5.5vw, 44px); padding:clamp(6px, 1.5vw, 8px) clamp(14px, 3vw, 20px); font-size:clamp(12px, 2vw, 13px); color:var(--bad);">🚩 Report</button>`}
      ` : isMine ? `
        <span class="badge badge-accent">Your posting</span>
      ` : existingApp ? `
        <span class="badge ${existingApp.status === 'Accepted' || existingApp.status === 'Under review' ? 'badge-green' : 'badge-neutral'}">Applied (${existingApp.status})</span>
        <button class="btn btn-ghost" id="job-report-btn" style="min-height:clamp(38px, 5.5vw, 44px); padding:clamp(6px, 1.5vw, 8px) clamp(14px, 3vw, 20px); font-size:clamp(12px, 2vw, 13px); color:var(--bad);">🚩 Report</button>
      ` : appliedEarlier(job.id) ? `
        <span class="badge badge-neutral">You applied earlier</span>
        <button class="btn btn-ghost" id="job-report-btn" style="min-height:clamp(38px, 5.5vw, 44px); padding:clamp(6px, 1.5vw, 8px) clamp(14px, 3vw, 20px); font-size:clamp(12px, 2vw, 13px); color:var(--bad);">🚩 Report</button>
      ` : isStaff(user) ? `
        <span class="badge badge-neutral">Staff accounts do not apply</span>
        <button class="btn btn-ghost" id="job-report-btn" style="min-height:clamp(38px, 5.5vw, 44px); padding:clamp(6px, 1.5vw, 8px) clamp(14px, 3vw, 20px); font-size:clamp(12px, 2vw, 13px); color:var(--bad);">🚩 Report</button>
      ` : !isAvailable ? `
        <span class="badge badge-neutral">${job.closed ? 'Applications closed' : 'Currently filled — may reopen'}</span>
        <button class="btn btn-ghost" id="job-report-btn" style="min-height:clamp(38px, 5.5vw, 44px); padding:clamp(6px, 1.5vw, 8px) clamp(14px, 3vw, 20px); font-size:clamp(12px, 2vw, 13px); color:var(--bad);">🚩 Report</button>
      ` : `
        <button class="btn btn-apply" id="job-apply-now-btn" style="min-height:clamp(38px, 5.5vw, 44px); padding:clamp(8px, 1.8vw, 10px) clamp(16px, 3.5vw, 24px); font-size:clamp(12.5px, 2vw, 13.5px);">Apply now</button>
        <button class="btn btn-ghost" id="job-report-btn" style="min-height:clamp(38px, 5.5vw, 44px); padding:clamp(6px, 1.5vw, 8px) clamp(14px, 3vw, 20px); font-size:clamp(12px, 2vw, 13px); color:var(--bad);">🚩 Report</button>
      `}
    </div>
  </div>`;

  document.getElementById('job-detail-back')?.addEventListener('click', () => {
    selectedJobId = null;
    pane.classList.remove('open');
    document.querySelectorAll('#jobs-detail-pane').forEach(el => el.classList.remove('open'));
    document.querySelectorAll('.list-row.selected').forEach(r => r.classList.remove('selected'));
    updateImmersiveMode();
  });

  document.getElementById('job-apply-now-btn')?.addEventListener('click', () => {
    applyToJob(jid);
  });

  document.getElementById('job-report-btn')?.addEventListener('click', () => {
    showReportModal({ targetType: 'job', jobId: jid });
  });

}

// ═══════════════════════════════════════════════════════════════════════════════
// MY POSTINGS SCREEN (USER & ADMIN ONLY)
// ═══════════════════════════════════════════════════════════════════════════════
function renderMyPostingsView(main) {
  const user = me();
  const postings = (STATE.jobs || [])
    .filter(j => j.posterId === user.id && !j.removed && (!listCache.myJobIds || listCache.myJobIds.includes(j.id)))
    .sort((a, b) => b.createdAt - a.createdAt);

  // No auto-selection: show list first on mobile and empty placeholder on desktop

  const listRows = postings.map(j => {
    const isSelected = (j.id === selectedPostingId);
    const group = (STATE.groups || []).find(g => g.id === j.groupId);
    const isTech = group?.type === 'technical';
    const apps = (STATE.applications || []).filter(a => a.jobId === j.id);
    const unreadCount = apps.filter(a => isNewApplication(a)).length;
    const isFilled = isJobFull(j);

    return `
    <div class="list-row ${isSelected ? 'selected' : ''}" data-pid="${j.id}">
      <span class="status-dot ${isTech ? 'dot-primary' : 'dot-jade'}"></span>
      <div class="list-row-content">
        <div class="list-row-title">${jobLabelHtml(j)}</div>
        <div class="list-row-meta">${spotsText(j)}</div>
      </div>
      <div class="list-row-right">
        ${unreadCount > 0
          ? `<span class="badge badge-accent">${unreadCount} new</span>`
          : j.closed
            ? `<span class="badge badge-neutral">Closed</span>`
            : isFilled
            ? `<span class="badge badge-neutral">Filled</span>`
            : `<span class="badge badge-green">Open</span>`}
      </div>
    </div>`;
  }).join('');

  main.innerHTML = `
  <div class="list-pane" style="position:relative">
    <div class="list-pane-header">
      <span class="list-pane-title">My postings</span>
    </div>
    <div class="list-pane-body">
      ${postings.length === 0 ? '<div class="text-sm text-muted" style="padding:24px;text-align:center">You haven\'t posted any jobs yet. Tap the + button to create one!</div>' : listRows}
    </div>
    <button class="fab-post" id="my-postings-fab" aria-label="Create new posting" title="Create new posting">
      ${ICONS.plus}
    </button>
  </div>
  <div class="detail-pane ${selectedPostingId ? 'open' : ''}" id="postings-detail-pane"></div>`;

  document.getElementById('my-postings-fab')?.addEventListener('click', () => {
    openJobFormModal();
  });

  main.querySelectorAll('.list-row[data-pid]').forEach(row => {
    row.addEventListener('click', () => {
      selectedPostingId = row.dataset.pid;
      renderMyPostingsView(main);
    });
  });

  const detailPane = document.getElementById('postings-detail-pane');
  if (detailPane) renderPostingDetail(detailPane, selectedPostingId);
}

function renderPostingDetail(pane, pid) {
  const job = (STATE.jobs || []).find(j => j.id === pid);
  if (!job) {
    pane.innerHTML = `<div class="detail-empty">${ICONS.message}<span>Select a posting to view applicants</span></div>`;
    return;
  }
  updateImmersiveMode();

  const apps = (STATE.applications || []).filter(a => a.jobId === pid);
  const remainingDays = Math.ceil(jobDaysRemaining(job));
  const isLowActivity = remainingDays <= WARN_DAYS;
  const isFull = isJobFull(job);

  // Opening the job marks its new applications as seen, here and on the server.
  if (apps.some(a => isNewApplication(a))) {
    apps.forEach(a => { a.seenByPoster = true; });
    saveState();
    API.markApplicationsSeen(pid);
  }

  const applicantRows = apps.map(a => {
    // Name and resume name come with the application (the poster cannot read other
    // people's profiles or drives). Phone and email are never shown.
    const handle = a.applicantName || 'Applicant';
    const isAccepted = a.status === 'Accepted';
    const isRejected = a.status === REJECTED_LABEL;
    const isWithdrawn = a.status === 'Withdrawn';

    return `
    <div class="applicant-row ${(isRejected || isWithdrawn) ? 'dimmed' : ''}">
      <div class="avatar avatar-primary">${escHtml(handle.slice(0, 2).toUpperCase())}</div>
      <div class="applicant-info">
        <div class="applicant-handle">${escHtml(handle)}</div>
        ${a.resumeName && !isWithdrawn ? `
          <a href="#" class="applicant-file view-resume-link" data-aid="${a.id}" title="Open resume">
            <span style="display:inline-flex;align-items:center;width:14px;height:14px;flex-shrink:0">
              <svg width="14" height="14" style="width:14px;height:14px;flex-shrink:0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/>
              </svg>
            </span>
            <span>${escHtml(a.resumeName)}</span>
          </a>
        ` : `<div class="text-xs text-muted">${isWithdrawn ? 'Withdrew their application' : 'No resume attached'}</div>`}
      </div>
      <div class="applicant-actions">
        ${isAccepted ? `
          <span class="badge badge-green">Accepted</span>
        ` : isRejected ? `
          <span class="badge badge-bad">${REJECTED_LABEL}</span>
        ` : isWithdrawn ? `
          <span class="badge badge-bad">Withdrawn</span>
        ` : `
          <button class="btn btn-sm btn-ghost accept-app-btn" data-aid="${a.id}" ${isFull ? 'disabled' : ''} style="font-size:clamp(11px, 1.8vw, 12px); padding:clamp(4px, 1vw, 6px) clamp(8px, 2vw, 10px);">Accept</button>
          <button class="btn btn-sm btn-danger reject-app-btn" data-aid="${a.id}" style="font-size:clamp(11px, 1.8vw, 12px); padding:clamp(4px, 1vw, 6px) clamp(8px, 2vw, 10px);">${REJECTED_LABEL}</button>
        `}
        <button class="btn btn-sm btn-ghost open-chat-btn" data-aid="${a.id}" data-jid="${job.id}" style="font-size:clamp(11px, 1.8vw, 12px); padding:clamp(4px, 1vw, 6px) clamp(8px, 2vw, 10px);">Chat</button>
      </div>
    </div>`;
  }).join('');

  pane.innerHTML = `
  <div class="detail-header">
    <div style="display:flex;align-items:center;gap:6px;min-width:0;margin-bottom:4px;">
      <button class="chat-inline-back-btn" id="posting-detail-back" aria-label="Back to postings list" title="Back to postings list">
        ${ICONS.back}
      </button>
      <div class="detail-title" style="margin:0;">${jobLabelHtml(job)}</div>
    </div>
    <div class="detail-meta">${spotsText(job)}</div>
    <div class="countdown ${isLowActivity ? 'warn' : ''}" style="margin-top:4px">
      Removed in ${remainingDays} days if there is no activity
    </div>
  </div>

  <div class="detail-body">
    <div class="section-title">Applicants (${apps.length})</div>
    <div style="margin-bottom:24px">
      ${apps.length === 0 ? '<div class="text-sm text-muted">No applicants have applied yet.</div>' : applicantRows}
    </div>

    <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
      <button class="btn btn-sm btn-primary" id="interview-invite-btn" ${(Number(job.applicantCount) || apps.length) < 1 || job.removed ? 'disabled' : ''}>Send interview slots</button>
      ${!job.closed ? `<button class="btn btn-sm btn-ghost" id="close-job-btn">Close job</button>` : ''}
      <button class="btn btn-sm btn-danger" id="delete-job-btn">Remove job</button>
    </div>

  </div>`;

  document.getElementById('interview-invite-btn')?.addEventListener('click', () => showInterviewSetup(job));
  document.getElementById('posting-detail-back')?.addEventListener('click', () => {
    selectedPostingId = null;
    pane.classList.remove('open');
    document.querySelectorAll('#postings-detail-pane').forEach(el => el.classList.remove('open'));
    document.querySelectorAll('.list-row.selected').forEach(r => r.classList.remove('selected'));
    updateImmersiveMode();
  });

  // Accept or reject through the server. Decisions are final.
  async function decide(btn, decision) {
    const app = (STATE.applications || []).find(a => a.id === btn.dataset.aid);
    if (!app) return;
    pane.querySelectorAll('.accept-app-btn, .reject-app-btn').forEach(b => { b.disabled = true; });

    const res = await API.decideApplication(job.id, app.applicantId, decision);
    if (!res.ok) {
      toast(res.error, 'error');
      renderPostingDetail(pane, pid);
      return;
    }
    Object.assign(app, res.application);
    Object.assign(job, res.job);
    saveState();
    toast(decision === 'accepted' ? 'Applicant accepted!' : `Applicant marked as ${REJECTED_LABEL}`,
      decision === 'accepted' ? 'success' : 'primary');
    renderPostingDetail(pane, pid);
  }

  pane.querySelectorAll('.accept-app-btn').forEach(btn => {
    btn.addEventListener('click', () => decide(btn, 'accepted'));
  });
  pane.querySelectorAll('.reject-app-btn').forEach(btn => {
    btn.addEventListener('click', () => decide(btn, 'rejected'));
  });

  pane.querySelectorAll('.view-resume-link').forEach(link => {
    link.addEventListener('click', async (e) => {
      e.preventDefault();
      const app = (STATE.applications || []).find(a => a.id === link.dataset.aid);
      if (!app) return;
      // Open the tab now (browsers block pop-ups opened after a wait), then load the link.
      const tab = window.open('', '_blank');
      const res = await API.getResumeLink(job.id, app.applicantId);
      if (!res.ok) {
        if (tab) tab.close();
        toast(res.error, 'error');
        return;
      }
      if (tab) {
        tab.opener = null;
        tab.location.href = res.url;
      } else {
        window.location.href = res.url;
      }
    });
  });

  pane.querySelectorAll('.open-chat-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      chatContext = {
        jobId: btn.dataset.jid,
        applicationId: btn.dataset.aid
      };
      currentView = 'chat';
      render();
    });
  });

  document.getElementById('close-job-btn')?.addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    const res = await API.closeJob(job.id);
    if (!res.ok) {
      toast(res.error, 'error');
      renderPostingDetail(pane, pid);
      return;
    }
    job.closed = true;
    saveState();
    toast('Job closed to new applicants', 'primary');
    renderPostingDetail(pane, pid);
  });

  document.getElementById('delete-job-btn')?.addEventListener('click', () => {
    showModal({
      title: 'Remove job',
      body: 'Permanently delete this job, its applications, chats and interview slots? You and applicants waiting or accepted will be notified.',
      actions: [
        {
          id: 'remove',
          label: 'Remove',
          cls: 'btn-danger',
          fn: async () => {
            const res = await API.removeJob(job.id);
            if (!res.ok) {
              toast(res.error, 'error');
              return false;   // keep the box open so the poster can try again
            }
            Object.assign(job, res.job);
            STATE.applications = (STATE.applications || []).filter(a => a.jobId !== job.id);
            saveState();
            toast('Job and related data deleted. Notifications sent.', 'primary');
            selectedPostingId = null;
            render();
          }
        },
        { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
      ]
    });
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// MY APPLICATIONS SCREEN (USER & ADMIN ONLY)
// ═══════════════════════════════════════════════════════════════════════════════
function renderMyApplicationsView(main) {
  const user = me();
  const myApps = (STATE.applications || [])
    .filter(a => a.applicantId === user.id)
    .sort((a, b) => b.appliedAt - a.appliedAt);

  // No auto-selection: show list first on mobile and empty placeholder on desktop

  const listRows = myApps.map(a => {
    const isSelected = (a.id === selectedAppId);
    const job = (STATE.jobs || []).find(j => j.id === a.jobId);
    const isAccepted = (a.status === 'Accepted');
    const isRejected = (a.status === REJECTED_LABEL);
    const isWithdrawn = (a.status === 'Withdrawn');

    return `
    <div class="list-row ${isSelected ? 'selected' : ''} ${(isRejected || isWithdrawn) ? 'dimmed' : ''}" data-aid="${a.id}">
      <div class="list-row-content">
        <div class="list-row-title">${jobLabelHtml(job || a, a.jobId)}</div>
        <div class="list-row-meta">Applied ${timeAgo(a.appliedAt)}</div>
      </div>
      <div class="list-row-right">
        <span class="badge ${isAccepted ? 'badge-green' : (isRejected || isWithdrawn) ? 'badge-bad' : 'badge-warn'}">${a.status}</span>
        ${a.posterDeletionPending ? '<span class="text-xs text-muted">Poster awaiting account deletion · 7-day waiting period</span>' : ''}
      </div>
    </div>`;
  }).join('');

  main.innerHTML = `
  <div class="list-pane">
    <div class="list-pane-header">
      <span class="list-pane-title">My applications</span>
    </div>
    <div class="list-pane-body">
      ${myApps.length === 0 ? '<div class="text-sm text-muted" style="padding:24px;text-align:center">You haven\'t applied to any trainer jobs yet.</div>' : listRows}
    </div>
  </div>
  <div class="detail-pane ${selectedAppId ? 'open' : ''}" id="app-detail-pane"></div>`;

  main.querySelectorAll('.list-row[data-aid]').forEach(row => {
    row.addEventListener('click', () => {
      selectedAppId = row.dataset.aid;
      renderMyApplicationsView(main);
    });
  });

  const detailPane = document.getElementById('app-detail-pane');
  if (detailPane) renderApplicationDetail(detailPane, selectedAppId);
}

function renderApplicationDetail(pane, aid) {
  const app = (STATE.applications || []).find(a => a.id === aid);
  if (!app) {
    pane.innerHTML = `<div class="detail-empty">${ICONS.send}<span>Select an application to view status</span></div>`;
    return;
  }
  updateImmersiveMode();

  const job = (STATE.jobs || []).find(j => j.id === app.jobId);
  const file = app.fileId
    ? (STATE.driveFiles || []).find(f => f.id === app.fileId) ||
      (app.resumeName ? { name: app.resumeName, size: 0 } : null)
    : null;
  const isUnderReview = (app.status === 'Under review');
  const isAccepted = (app.status === 'Accepted');
  const isRejected = (app.status === REJECTED_LABEL);
  const isWithdrawn = (app.status === 'Withdrawn');
  const canWithdraw = isUnderReview || isAccepted;

  pane.innerHTML = `
  <div class="detail-header">
    <div style="display:flex;align-items:center;gap:6px;min-width:0;margin-bottom:4px;">
      <button class="chat-inline-back-btn" id="app-detail-back" aria-label="Back to applications" title="Back to applications">
        ${ICONS.back}
      </button>
      <div class="detail-title" style="margin:0;">${jobLabelHtml(job || app, app.jobId)}</div>
    </div>
    <div class="detail-meta">Applied ${timeAgo(app.appliedAt)}</div>
  </div>

  <div class="detail-body">
    ${app.posterDeletionPending ? '<div class="chat-readonly-notice" role="status">The poster requested account deletion. This job is closed during the 7-day waiting period.</div>' : ''}
    <div class="section-title">Application status</div>
    <div style="display:flex;align-items:center;gap:12px;margin-bottom:24px">
        <span class="badge ${isAccepted ? 'badge-green' : (isRejected || isWithdrawn) ? 'badge-bad' : 'badge-warn'}" style="font-size:clamp(12px, 2vw, 13px); padding:clamp(4px, 1vw, 6px) clamp(10px, 2vw, 14px);">
        ${app.status}
      </span>
       ${canWithdraw ? `
        <button class="btn btn-ghost" id="withdraw-app-btn" style="font-size:clamp(11.5px, 2vw, 12px); padding:clamp(4px, 1vw, 6px) clamp(8px, 2vw, 12px); color:var(--bad); border-color:var(--bad);">Withdraw application</button>
      ` : ''}
    </div>

    <div class="section-title">Attached resume</div>
    <div style="margin-bottom:24px">
      ${file ? `
        <div style="display:flex;align-items:center;gap:10px;padding:12px 16px;background:var(--surface2);border-radius:12px;max-width:360px">
          <div class="pdf-icon">PDF</div>
          <div>
            <div style="font-weight:600;font-size:13px">${escHtml(file.name)}</div>
            <div class="text-xs text-muted">${file.size ? fmtFileSize(file.size) : ""}</div>
          </div>
        </div>
      ` : '<div class="text-sm text-muted">No resume was attached with this application.</div>'}
    </div>

    <div class="section-title">Communication</div>
    <div>
      <button class="btn btn-primary btn-sm" id="open-app-chat-btn">
        ${ICONS.message} Message
      </button>
      ${isRejected ? '<div class="text-xs text-muted" style="margin-top:6px">Note: This application was rejected; chat is read-only.</div>'
        : app.status === 'Withdrawn' ? '<div class="text-xs text-muted" style="margin-top:6px">Note: You withdrew this application; chat is read-only.</div>' : ''}
    </div>
  </div>`;

  document.getElementById('app-detail-back')?.addEventListener('click', () => {
    selectedAppId = null;
    pane.classList.remove('open');
    document.querySelectorAll('#app-detail-pane').forEach(el => el.classList.remove('open'));
    document.querySelectorAll('.list-row.selected').forEach(r => r.classList.remove('selected'));
    updateImmersiveMode();
  });

  document.getElementById('withdraw-app-btn')?.addEventListener('click', () => {
    showModal({
      title: 'Withdraw application',
      body: isAccepted
        ? 'Withdrawing releases your accepted slot and notifies the poster. This cannot be undone.'
        : 'Are you sure you want to withdraw this application? This cannot be undone.',
      actions: [
        {
          id: 'withdraw',
          label: 'Withdraw',
          cls: 'btn-danger',
          fn: async () => {
            const wasAccepted = app.status === 'Accepted';
            const res = await API.withdrawApplication(app.jobId);
            if (!res.ok) {
              toast(res.error, 'error');
              return;
            }
            Object.assign(app, res.application);
            if (job) Object.assign(job, res.job);
            finalizeHiddenFiles();
            saveState();
            toast(wasAccepted ? 'Application withdrawn. The poster was notified and a slot reopened.' : 'Application withdrawn. The poster was notified.', 'primary');
            render();
          }
        },
        { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
      ]
    });
  });

  document.getElementById('open-app-chat-btn')?.addEventListener('click', () => {
    chatContext = {
      jobId: app.jobId,
      applicationId: app.id
    };
    currentView = 'chat';
    render();
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// CHAT SCREEN (1-ON-1 POSTER <-> APPLICANT)
// ═══════════════════════════════════════════════════════════════════════════════
// Live chat state for the one chat that is open. Messages come from the server only.
let chatLive = { key: null, stop: null, poll: null, fallbackTimer: null, messages: [], chat: null, gotLive: false };

// Text typed in each chat, kept so a redraw cannot lose it.
const chatDrafts = {};
let chatSending = false;

function stopChatLive() {
  if (chatLive.interview?.stop) { try { chatLive.interview.stop(); } catch {} }
  if (chatLive.interview?.timer) clearInterval(chatLive.interview.timer);
  if (chatLive.interview?.fallbackTimer) clearTimeout(chatLive.interview.fallbackTimer);
  if (chatLive.stop) { try { chatLive.stop(); } catch (e) { /* already stopped */ } }
  if (chatLive.poll) clearInterval(chatLive.poll);
  if (chatLive.fallbackTimer) clearTimeout(chatLive.fallbackTimer);
  if (chatLive.statePoll) clearInterval(chatLive.statePoll);
  chatLive = { key: null, stop: null, poll: null, statePoll: null, fallbackTimer: null, messages: [], chat: null, gotLive: false };
}

// Same rule as the server (chatState in functions-groups/index.js), for showing the screen.
// The server decides; this only hides the message box when sending would be refused.
function localChatState(job, app) {
  if (app.chatDeletedAt) return { open: false, reason: 'deleted' };
  if ((job.posterDeletionPending || app.posterDeletionPending) && ['Under review', 'Accepted'].includes(app.status)) return { open: false, reason: 'poster_deletion_pending' };
  if (job.removed) return { open: false, reason: 'job_removed' };
  if (app.chatClosedByStaff) return { open: false, reason: 'closed_by_staff' };
  if (app.status === REJECTED_LABEL) return { open: false, reason: 'rejected' };
  if (app.status === 'Withdrawn') return { open: false, reason: 'withdrawn' };
  if (app.status === 'Under review' && job.closed) return { open: false, reason: 'job_closed' };
  return { open: true, reason: null };
}

function readOnlyChatNotice(reason, deleteAfter, otherName = '') {
  if (reason === 'blocked_by_them') return `You have been blocked by ${otherName || 'this person'}. This chat is read-only.`;
  if (reason === 'poster_deletion_pending') return 'The poster requested account deletion. This job is closed during the 7-day waiting period.';
  if (reason === 'job_removed') return 'This job and its chat were permanently deleted.';
  const when = deleteAfter ? ` It will be deleted on ${new Date(deleteAfter).toLocaleDateString()}.` : ' It will be deleted 5 days after rejection or withdrawal.';
  const why = {
    deleted: 'This chat was deleted.',
    job_removed: 'This job was removed. Chat is read-only.',
    rejected: `This application was ${REJECTED_LABEL.toLowerCase()}. Chat is read-only.`,
    withdrawn: 'This application was withdrawn. Chat is read-only.',
    job_closed: 'This job was closed. Chat is read-only.',
    closed_by_staff: 'HireTrainers staff closed this chat after a report. Chat is read-only.',
    you_blocked: 'You blocked this person. This chat is read-only. Unblock them to chat again.',
    closed: 'This chat is closed.'
  }[reason] || 'Chat is read-only.';
  // A block can be undone, so a blocked chat is never deleted for that reason.
  return (reason === 'rejected' || reason === 'withdrawn') ? why + when : why;
}

function canEditMessage(sentAt) {
  const age = Date.now() - Number(sentAt);
  return Number(sentAt) > 0 && age >= 0 && age < 2 * 60 * 60 * 1000;
}

function openChatMessageEditor(message, userId, emptyText) {
  const key = chatLive.key, jobId = chatLive.jobId, applicantId = chatLive.applicantId;
  showModal({ title: 'Edit message', body: `<label class="label" for="edit-message-text">Message</label><textarea class="input" id="edit-message-text" rows="5" maxlength="2000">${escHtml(message.text)}</textarea><p class="text-xs text-muted">Free within 2 hours. Saves in the same position.</p>`,
    actions: [{ label: 'Cancel' }, { label: 'Save', cls: 'btn-primary', fn: async () => {
      const result = await API.editJobMessage(jobId, applicantId, message.id, document.getElementById('edit-message-text').value);
      if (!result.ok) { toast(result.error, 'error'); return false; }
      if (chatLive.key === key) { mergeChatMessages([result.message]); drawChatMessages(userId, emptyText); }
      toast('Message updated', 'success');
    } }] });
}

function openJobPostEditor(job, onSaved) {
  const formFields = job.postType !== 'template' ? `
    <label class="label" for="edit-job-location">Location</label><input class="input" id="edit-job-location" maxlength="150" value="${escHtml(job.location || '')}">
    <label class="label" for="edit-job-skills">Skills (comma separated)</label><input class="input" id="edit-job-skills" value="${escHtml((job.skills || []).join(', '))}">
    <label class="label" for="edit-job-pay">Pay</label><input class="input" id="edit-job-pay" maxlength="150" value="${escHtml(job.pay || '')}">
    <label class="label" for="edit-job-end">End date</label><input class="input" id="edit-job-end" maxlength="50" value="${escHtml(job.endDate || '')}">` : '';
  const extraFields = job.onBehalf ? `<label class="label" for="edit-job-contact-name">Contact name</label><input class="input" id="edit-job-contact-name" maxlength="60" value="${escHtml(job.onBehalf.name || '')}"><label class="label" for="edit-job-contact-phone">Contact phone</label><input class="input" type="tel" id="edit-job-contact-phone" value="${escHtml(job.onBehalf.phone || '')}">` : `<label class="label" for="edit-job-spots">Available spots (0 = unlimited)</label><input class="input" type="number" id="edit-job-spots" min="0" max="10000" value="${Number(job.spotsTotal) || 0}">`;
  showModal({ title: 'Edit job post', body: `
    <label class="label" for="edit-job-title">Job title</label><input class="input" id="edit-job-title" maxlength="120" value="${escHtml(job.title)}">
    <label class="label" for="edit-job-text">Description</label><textarea class="input" id="edit-job-text" rows="6" maxlength="5000">${escHtml(job.template || '')}</textarea>${formFields}${extraFields}
    <p class="text-xs text-muted">Free within 2 hours of the latest posting. Updates this job in place.</p>`,
    actions: [{ label: 'Cancel' }, { label: 'Save', cls: 'btn-primary', fn: async () => {
      const changes = { title: document.getElementById('edit-job-title').value, template: document.getElementById('edit-job-text').value };
      if (job.postType !== 'template') Object.assign(changes, {
        location: document.getElementById('edit-job-location').value, pay: document.getElementById('edit-job-pay').value,
        endDate: document.getElementById('edit-job-end').value, skills: document.getElementById('edit-job-skills').value.split(',').map(s => s.trim()).filter(Boolean)
      });
      if (job.onBehalf) changes.onBehalf = { name: document.getElementById('edit-job-contact-name').value, phone: document.getElementById('edit-job-contact-phone').value };
      else changes.spotsTotal = Number(document.getElementById('edit-job-spots').value);
      const result = await API.editJobPost(job.id, changes);
      if (!result.ok) { toast(result.error, 'error'); return false; }
      Object.assign(job, result.job);
      for (const app of STATE.applications || []) if (app.jobId === job.id) app.jobTitle = result.job.title;
      if (onSaved) onSaved();
      toast('Job post updated', 'success');
    } }] });
}

function mergeChatMessages(list) {
  const byId = new Map(chatLive.messages.map(m => [m.id, m]));
  list.forEach(m => { if (!byId.has(m.id) || Number(m.editedAt || 0) >= Number(byId.get(m.id).editedAt || 0)) byId.set(m.id, m); });
  chatLive.messages = [...byId.values()].sort((a, b) => a.sentAt - b.sentAt);
}

function drawChatMessages(userId, emptyText) {
  if (typeof syncDmChatMenu === 'function') syncDmChatMenu();
  const container = document.getElementById('chat-messages-container');
  if (!container || !container.isConnected) { stopChatLive(); return; }
  if (chatLive.chat?.jobTitle) {
    const label = document.querySelector('.job-chat-heading .text-xs');
    if (label) label.innerHTML = `Re: ${jobLabelHtml({ id: chatLive.jobId, title: chatLive.chat.jobTitle })}`;
  }
  const atBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 60;
  if (chatLive.messages.some(m => m.kind === 'interview_invitation' || m.kind === 'interview_confirmation')) ensureInterviewLive(userId);
  container.innerHTML = chatLive.messages.length === 0
    ? `<div class="text-sm text-muted" style="text-align:center;padding:40px 0">${emptyText}</div>`
    : chatLive.messages.map(m => {
        const timeStr = new Date(m.sentAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        return `
    <div class="chat-msg ${m.senderId === userId ? 'mine' : 'theirs'}">
      <div${m.kind ? '' : ' style="white-space:pre-wrap;"'}>${m.kind === 'interview_invitation' ? interviewCardHtml({ ...m, jobTitle: chatLive.chat?.jobTitle || m.jobTitle }, userId) : m.kind === 'interview_confirmation' ? interviewConfirmationHtml(m.interview) : readMoreHtml(m.text)}</div>
      <div class="chat-msg-time">${m.editedAt ? 'Edited · ' : ''}${timeStr}${m.senderId === userId && !m.kind && chatLive.chat?.open !== false && canEditMessage(m.sentAt) ? ` <button type="button" class="message-edit-btn" data-edit-message="${escHtml(m.id)}">Edit</button>` : ''}</div>
    </div>`;
      }).join('');
  container.querySelectorAll('[data-edit-message]').forEach(button => button.addEventListener('click', () => {
    const message = chatLive.messages.find(m => m.id === button.dataset.editMessage);
    if (message) openChatMessageEditor(message, userId, emptyText);
  }));
  if (chatLive.interview) wireInterviewCards(container, userId);
  if (chatLive.nextBefore) {
    const older = document.createElement('button');
    older.className = 'btn btn-ghost btn-sm';
    older.textContent = 'Load older messages';
    older.addEventListener('click', async () => {
      older.disabled = true;
      const key = chatLive.key;
      const res = await API.getJobMessages(chatLive.jobId, chatLive.applicantId, { before: chatLive.nextBefore });
      if (chatLive.key !== key) return;
      if (!res.ok) { older.disabled = false; toast(res.error, 'error'); return; }
      const height = container.scrollHeight;
      const top = container.scrollTop;
      mergeChatMessages(res.messages);
      chatLive.nextBefore = res.nextBefore;
      drawChatMessages(userId, emptyText);
      container.scrollTop = top + container.scrollHeight - height;
    });
    container.prepend(older);
  }
  if (atBottom) container.scrollTop = container.scrollHeight;
}

// Live updates first. If no live answer arrives within 5 seconds (an ad blocker can block
// Firestore silently), also ask the server every 10 seconds.
function startChatLive(key, jobId, applicantId, onChange) {
  chatLive.jobId = jobId;
  chatLive.applicantId = applicantId;
  const isCurrent = () => chatLive.key === key;

  // Fallback when live updates are blocked: after the first load it asks only for messages
  // newer than the newest one it has (plus recent edits), never the whole history again.
  const poll = async () => {
    if (!isCurrent()) return;
    const newest = chatLive.historyInitialized ? Math.max(0, ...chatLive.messages.map(m => Number(m.sentAt) || 0)) : 0;
    const res = await API.getJobMessages(jobId, applicantId, {
      ...(Number.isFinite(chatLive.editsCheckedAt) ? { editsSince: chatLive.editsCheckedAt } : {}),
      ...(newest ? { after: newest } : {})
    });
    if (!isCurrent()) return;
    if (!res.ok) {
      if (res.reason === 'JOB_EXPIRED' || String(res.code).endsWith('not-found')) {
        chatLive.messages = []; chatLive.nextBefore = null; chatLive.chat = { open: false, reason: 'deleted' }; onChange();
      }
      return;
    }
    if (Number(res.chat?.deletedBefore) > Number(chatLive.deletedBefore || 0)) {
      chatLive.messages = []; chatLive.nextBefore = null; chatLive.historyInitialized = false;
    }
    if (['deleted', 'job_removed'].includes(res.chat?.reason)) {
      chatLive.messages = []; chatLive.nextBefore = null; chatLive.historyInitialized = true;
    }
    chatLive.deletedBefore = Number(res.chat?.deletedBefore) || 0;
    const loadedIds = new Set(chatLive.messages.map(message => message.id));
    mergeChatMessages(res.messages);
    mergeChatMessages((res.changedMessages || []).filter(message => loadedIds.has(message.id)));
    chatLive.editsCheckedAt = res.editsCheckedAt;
    if (!chatLive.historyInitialized) {
      chatLive.nextBefore = res.nextBefore;
      chatLive.historyInitialized = true;
    }
    chatLive.chat = res.chat;
    onChange();
  };
  const startPolling = () => {
    if (!isCurrent() || chatLive.poll) return;
    poll();
    // Fallback while live chat is unavailable: every 10 s, only while the tab is visible.
    chatLive.poll = setInterval(() => { if (!document.hidden) poll(); }, 10000);
  };

  chatLive.fallbackTimer = setTimeout(() => { if (!chatLive.gotLive) startPolling(); }, 5000);
  poll();
  // While live updates work, only the chat's status (open, closed, blocked) is checked, once a
  // minute and only while the tab is visible: a few reads, no messages (cost plan).
  const pollState = async () => {
    if (!isCurrent() || document.hidden) return;
    const res = await API.getJobMessages(jobId, applicantId, { stateOnly: true });
    if (!isCurrent() || !res.ok || !res.chat) return;
    const changed = JSON.stringify(res.chat) !== JSON.stringify(chatLive.chat);
    chatLive.chat = res.chat;
    if (changed) onChange();
  };
  chatLive.statePoll = setInterval(() => { if (!chatLive.poll) pollState(); }, 60000);

  API.watchJobMessages(jobId, applicantId,
    (messages, metadata) => {
      if (!isCurrent()) return;
      if (Number(metadata?.deletedBefore) > Number(chatLive.deletedBefore || 0)) chatLive.messages = [];
      if (metadata) chatLive.deletedBefore = metadata.deletedBefore;
      chatLive.gotLive = true;
      mergeChatMessages(messages);
      onChange();
    },
    error => {
      if (!isCurrent()) return;
      console.warn('Live chat unavailable, refreshing every 10 seconds instead:', error?.code || error);
      startPolling();
    }
  ).then(stop => {
    if (isCurrent()) chatLive.stop = stop; else stop();
  }).catch(error => {
    console.warn('Live chat could not start, refreshing every 10 seconds instead:', error);
    startPolling();
  });
}

function renderChatView(main) {
  if (!chatContext) {
    main.innerHTML = `<div class="detail-empty">${ICONS.message}<span>No active chat context.</span></div>`;
    return;
  }

  const { jobId, applicationId } = chatContext;
  const app = (STATE.applications || []).find(a => a.id === applicationId);
  // Closed jobs may be absent from the open-job feed; retain the application label
  // until the server returns the current job and chat state.
  const job = (STATE.jobs || []).find(j => j.id === jobId) ||
    (app ? { id: jobId, title: app.jobTitle || 'Job posting', posterId: app.posterId, removed: true } : null);
  const user = me();

  if (!job || !app) {
    main.innerHTML = `<div class="detail-empty">${ICONS.message}<span>Chat not found.</span></div>`;
    return;
  }

  const isPoster = (job.posterId === user.id);
  const otherUserId = isPoster ? app.applicantId : job.posterId;
  // The poster sees the applicant's name; the applicant sees "Job poster" (no contact details).
  const otherHandle = isPoster ? (app.applicantName || 'Applicant') : 'Job poster';

  // Block and mute state for the ⋮ menu (loaded once per sign-in).
  if (myPeopleList.uid !== user.id) loadMyPeopleList().then(() => {
    if (main.isConnected && (currentView === 'chat' || (currentView === 'jobs' && jobsSegment === 'dms' && chatContext?.embeddedDM)) && document.getElementById('chat-menu')) redrawKeepingFocus(() => renderChatView(main));
  });

  const key = `${jobId}_${app.applicantId}`;
  if (chatLive.key !== key) {
    stopChatLive();
    chatLive.key = key;
    startChatLive(key, jobId, app.applicantId, () => {
      // Redraw everything if the server says the chat closed meanwhile; else just the messages.
      const container = document.getElementById('chat-messages-container');
      if (!container || !container.isConnected) { stopChatLive(); return; }
      const shownOpen = Boolean(document.getElementById('chat-input'));
      const serverOpen = chatLive.chat ? chatLive.chat.open !== false : shownOpen;
      if (serverOpen !== shownOpen) renderChatView(main);
      else drawChatMessages(user.id, emptyText);
    });
  }

  const local = localChatState(job, app);
  const state = chatLive.chat || local;
  const isReadOnly = !state.open;
  const chatNotice = readOnlyChatNotice(state.reason, (chatLive.chat && chatLive.chat.deleteAfter) || app.chatDeleteAfter, otherHandle);
  const emptyText = state.reason === 'deleted' ? 'No messages are retained for this chat.' : 'No messages yet. Send a message to start!';

  main.innerHTML = `
  <div class="chat-pane" style="flex:1;height:100%">
    <div class="chat-header">
      <button class="btn-icon" id="chat-back-btn" aria-label="Back">${ICONS.back}</button>
      <div class="avatar avatar-primary" style="width:34px;height:34px">
        ${escHtml(otherHandle.slice(0, 2).toUpperCase())}
      </div>
      <div class="job-chat-heading">
        <div style="font-weight:700">${escHtml(otherHandle)}</div>
        <div class="text-xs text-muted">Re: ${jobLabelHtml(job)}</div>
      </div>
      <div class="chat-menu-wrap">
        <button class="btn-icon" id="chat-menu-btn" aria-label="More options" title="More options" aria-haspopup="true">${ICONS.more}</button>
        <div class="chat-menu" id="chat-menu" hidden role="menu">
          <button role="menuitem" id="chat-menu-pin">Pin chat</button>
          <button role="menuitem" id="chat-menu-mute">${chatLive.key === `${jobId}_${app.applicantId}` && chatLive.chat?.muted ? 'Unmute notifications' : 'Mute notifications'}</button>
          <button role="menuitem" id="chat-menu-block">${isBlockedPerson(otherUserId) ? 'Unblock' : 'Block'}</button>
          <button role="menuitem" id="chat-menu-delete" class="danger">Delete my chat</button>
          ${isBlockedPerson(otherUserId) ? '' : '<button role="menuitem" id="chat-menu-block-delete" class="danger">Block and delete</button>'}
        </div>
      </div>
    </div>

    <div class="chat-messages" id="chat-messages-container"></div>

    ${isReadOnly ? `
      <div class="chat-readonly-notice">
        ${escHtml(chatNotice)}
        ${state.reason === 'you_blocked' ? '<button class="btn btn-sm btn-ghost" id="chat-unblock-btn" style="margin-left:8px;">Unblock</button>' : ''}
      </div>
    ` : `
      <div class="chat-composer">
        <div class="chat-composer-row">
          <textarea class="input auto-grow" id="chat-input" rows="1" maxlength="${POST_MAX_CHARS}" placeholder="Type a message…">${escHtml(chatDrafts[`${jobId}_${app.applicantId}`] || '')}</textarea>
          <button class="btn-round" id="chat-send-btn" aria-label="Send message">${ICONS.send}</button>
        </div>
        <div class="chat-counter" id="chat-char-counter">0 / ${POST_MAX_CHARS}</div>
      </div>
    `}
  </div>`;

  drawChatMessages(user.id, emptyText);
  const msgContainer = document.getElementById('chat-messages-container');
  if (msgContainer) msgContainer.scrollTop = msgContainer.scrollHeight;

  // ⋮ menu: pin, mute, block, delete, block and delete (owner rule: chats cannot be reported;
  // a real problem is reported on the job).
  const menu = document.getElementById('chat-menu');
  document.getElementById('chat-menu-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (menu) menu.hidden = !menu.hidden;
  });
  if (window.__chatMenuCloser) document.removeEventListener('click', window.__chatMenuCloser);
  window.__chatMenuCloser = () => { if (menu && menu.isConnected) menu.hidden = true; };
  document.addEventListener('click', window.__chatMenuCloser);
  const reopenChat = () => { chatLive.chat = null; stopChatLive(); renderChatView(main); };
  document.getElementById('chat-menu-pin')?.addEventListener('click', async () => {
    const result = await API.setJobChatPreference(jobId, app.applicantId, { pinned: !chatLive.chat?.pinned });
    if (!result.ok) { toast(result.error, 'error'); return; }
    reopenChat();
  });
  document.getElementById('chat-menu-delete')?.addEventListener('click', () => deleteMyChat(jobId, app.applicantId, () => {
    chatContext = null; currentView = 'jobs'; jobsSegment = 'dms'; render();
  }));
  document.getElementById('chat-menu-mute')?.addEventListener('click', async () => {
    const muting = !chatLive.chat?.muted;
    const res = await API.setJobChatPreference(jobId, app.applicantId, { muted: muting });
    if (!res.ok) { toast(res.error, 'error'); return; }
    toast(muting ? 'Chat notifications muted' : 'Chat notifications unmuted', 'info');
    reopenChat();
  });
  const toggleBlock = () => {
    const blocking = !isBlockedPerson(otherUserId);
    const go = async () => {
      const res = await API.setBlocked(otherUserId, blocking);
      if (!res.ok) { toast(res.error, 'error'); return; }
      setPersonFlag(otherUserId, 'blocked', blocking, otherHandle);
      toast(blocking ? 'Blocked. Your chats with this person are closed.' : 'Unblocked', 'info');
      reopenChat();
    };
    if (!blocking) { go(); return; }
    showModal({
      title: `Block ${escHtml(otherHandle)}?`,
      body: 'All your chats with this person become read-only until you unblock them. They will see that you blocked them. You can unblock any time from Me.',
      actions: [
        { id: 'block', label: 'Block', cls: 'btn-danger', fn: go },
        { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
      ]
    });
  };
  document.getElementById('chat-menu-block')?.addEventListener('click', toggleBlock);
  document.getElementById('chat-unblock-btn')?.addEventListener('click', toggleBlock);
  document.getElementById('chat-menu-block-delete')?.addEventListener('click', () => blockAndDeleteChat(jobId, app.applicantId, otherUserId, otherHandle, () => {
    chatContext = null; currentView = 'jobs'; jobsSegment = 'dms'; render();
  }));

  document.getElementById('chat-back-btn')?.addEventListener('click', () => {
    if (chatContext?.embeddedDM && closeDmSelection) { closeDmSelection(); return; }
    currentView = chatContext?.returnToDMs ? 'jobs' : isPoster ? 'postings' : 'applications';
    if (chatContext?.returnToDMs) jobsSegment = 'dms';
    chatContext = null;
    render();
  });

  const chatInp = document.getElementById('chat-input');
  const counter = document.getElementById('chat-char-counter');
  if (chatInp && chatInp.value) { fitTextBox(chatInp); }
  chatInp?.addEventListener('input', () => {
    chatDrafts[`${jobId}_${app.applicantId}`] = chatInp.value;
    const len = chatInp.value.length;
    if (counter) {
      counter.textContent = `${len} / ${POST_MAX_CHARS}`;
      counter.className = 'chat-counter' + (len >= POST_MAX_CHARS - 100 ? ' near' : '');
    }
  });

  const sendBtn = document.getElementById('chat-send-btn');
  const doSendMsg = async () => {
    if (chatSending) return;
    const submittedDraft = chatInp?.value || '';
    const txt = submittedDraft.trim();
    if (!txt) return;
    if (txt.length > POST_MAX_CHARS) {
      toast(`Message exceeds maximum limit of ${POST_MAX_CHARS} characters`, 'error');
      return;
    }

    if (sendBtn) sendBtn.disabled = true;
    chatSending = true;
    const res = await API.sendJobMessage(jobId, app.applicantId, txt);
    chatSending = false;
    if (sendBtn) sendBtn.disabled = false;

    if (!res.ok) {
      toast(res.error, 'error');
      // The server says the chat is read-only now: show that.
      if (res.reason) {
        chatLive.chat = { open: false, reason: res.reason, deleteAfter: null };
        renderChatView(main);
      }
      return;
    }

    // Messages are free and do not count as job activity (owner decision).
    if (chatInp.value === submittedDraft) {
      chatInp.value = '';
      delete chatDrafts[`${jobId}_${app.applicantId}`];
    }
    fitTextBox(chatInp);
    if (counter) counter.textContent = `${chatInp.value.length} / ${POST_MAX_CHARS}`;
    mergeChatMessages([res.message]);
    drawChatMessages(user.id, emptyText);
    const box = document.getElementById('chat-messages-container');
    if (box) box.scrollTop = box.scrollHeight;
  };

  sendBtn?.addEventListener('click', doSendMsg);
  chatInp?.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      doSendMsg();
    }
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// DRIVE SCREEN (SECTION 4: ONLY ROUND '+' BUTTON DIRECT TO FILE CHOOSER)
// Remove "Upload file" button everywhere. No dropdown menu. No "app storage".
// ═══════════════════════════════════════════════════════════════════════════════
// Owner decision: every user has their own 10 MB drive in total.
const DRIVE_QUOTA_BYTES = 10 * 1024 * 1024;

function renderDriveView(main) {
  const user = me();
  const files = (STATE.driveFiles || []).filter(f => f.ownerId === user.id && !f.hidden);
  const usedBytes = files.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
  const usedPct = Math.min(100, Math.round((usedBytes / DRIVE_QUOTA_BYTES) * 100));

  main.innerHTML = `
  <div class="list-pane" style="flex:1;min-width:0;width:auto;max-width:none;border-right:none">
    <div class="list-pane-header" style="padding:16px 20px">
      <span class="list-pane-title">Drive</span>
      <!-- ONLY the round '+' button at the top right -->
      <button class="btn-round" id="drive-add-device-btn" aria-label="Add file from device" title="Add file from device">
        ${ICONS.plus}
      </button>
    </div>
    <div style="padding:4px 20px 10px">
      <div class="text-xs text-muted" style="margin-bottom:4px">${(usedBytes / 1048576).toFixed(1)} MB of 10 MB used</div>
      <div style="height:6px;border-radius:3px;background:var(--surface2);overflow:hidden">
        <div style="height:100%;width:${usedPct}%;background:${usedPct >= 90 ? 'var(--bad)' : 'var(--primary)'}"></div>
      </div>
    </div>
    <div id="drive-upload-error" class="hidden" style="margin:8px 16px">
      <div class="auth-error" id="drive-upload-error-text"></div>
    </div>
    <div class="list-pane-body" style="padding:8px 0">
      ${files.length === 0
        ? `<div class="detail-empty" style="height:220px">
            ${ICONS.folder}
            <span>Tap + to add a file from this device.</span>
          </div>`
        : files.map(f => {
            const usedCount = (STATE.applications || []).filter(a => a.fileId === f.id && a.applicantId === user.id).length;
            const meta = usedCount > 0 ? `Used in ${usedCount} application${usedCount === 1 ? '' : 's'}` : 'Not used yet';
            return `
            <div class="drive-row">
              <div class="pdf-icon">PDF</div>
              <div style="flex:1;min-width:0">
                <div style="font-weight:600;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escHtml(f.name)}</div>
                <div class="text-xs text-muted">${fmtFileSize(f.size)} · ${meta}</div>
              </div>
              <button class="btn btn-sm btn-ghost delete-file-btn" data-fid="${f.id}" style="font-size:clamp(11px, 1.8vw, 12px); padding:clamp(3px, 0.8vw, 5px) clamp(8px, 1.8vw, 10px); color:var(--bad);">Delete</button>
            </div>`;
          }).join('')}
    </div>
  </div>
  <!-- Hidden browser file chooser accepting PDF, JPG, PNG, DOC, DOCX -->
  <input type="file" id="drive-file-input" class="sr-only" accept=".pdf,.jpg,.jpeg,.png,.doc,.docx">`;

  const fileInput = document.getElementById('drive-file-input');

  main.querySelectorAll('.delete-file-btn').forEach(btn => {
    btn.addEventListener('click', () => deleteDriveFile(btn.dataset.fid, main));
  });

  // Tapping '+' immediately opens browser file chooser directly with no menu
  document.getElementById('drive-add-device-btn')?.addEventListener('click', () => {
    fileInput?.click();
  });

  
  fileInput?.addEventListener('change', async e => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Reset the chooser so the same file can be selected again.
    fileInput.value = '';

    if (file.size > UPLOAD_MAX_BYTES) {
      showDriveError('File exceeds 10 MB limit. Please select a smaller file.');
      return;
    }
    // Check the space left before uploading (the server checks again).
    if (usedBytes + file.size > DRIVE_QUOTA_BYTES) {
      showDriveError(`Not enough space: ${(usedBytes / 1048576).toFixed(1)} MB of 10 MB used. Delete a file to make space.`);
      return;
    }

    hideDriveError();

    const addButton = document.getElementById('drive-add-device-btn');
    if (addButton) {
      addButton.disabled = true;
      addButton.style.opacity = '0.5';
    }

    toast('Uploading file to your private Drive...', 'primary');

    try {
      const result = await API.uploadDriveFile(file);

      if (!result.ok) {
        throw new Error(result.error || 'Upload failed.');
      }

      // Avoid adding the same file twice to local state.
      STATE.driveFiles = STATE.driveFiles || [];

      const existingIndex = STATE.driveFiles.findIndex(
        f => f.id === result.file.id
      );

      if (existingIndex >= 0) {
        STATE.driveFiles[existingIndex] = result.file;
      } else {
        STATE.driveFiles.push(result.file);
      }

      saveState();

      toast(`"${file.name}" uploaded successfully!`, 'success');
      renderDriveView(main);

    } catch (error) {
      console.error('Drive upload error:', error);
      showDriveError(error.message || 'Could not upload the file.');
      toast('File upload failed.', 'error');

      if (addButton) {
        addButton.disabled = false;
        addButton.style.opacity = '';
      }
    }
  });
}

function showDriveError(msg) {
  const wrap = document.getElementById('drive-upload-error');
  const text = document.getElementById('drive-upload-error-text');
  if (wrap && text) { text.textContent = msg; wrap.classList.remove('hidden'); }
}

function hideDriveError() {
  document.getElementById('drive-upload-error')?.classList.add('hidden');
}

// Deletes a resume through the server. If open applications use it, warn first; if the
// person confirms, those applications are withdrawn and then the file is deleted.
async function deleteDriveFile(fid, main) {
  const f = (STATE.driveFiles || []).find(x => x.id === fid);
  if (!f) return;

  const finish = async (withdraw) => {
    const res = await API.deleteDriveFile(fid, withdraw);
    if (!res.ok) {
      if (res.inUse) return askToWithdraw(res.inUse);
      toast(res.error, 'error');
      return;
    }
    STATE.driveFiles = (STATE.driveFiles || []).filter(x => x.id !== fid);
    if (res.withdrawn) {
      const applications = await API.getApplications();
      if (Array.isArray(applications)) STATE.applications = applications;
    }
    saveState();
    toast(res.withdrawn
      ? `File deleted. ${res.withdrawn} application${res.withdrawn === 1 ? ' was' : 's were'} withdrawn.`
      : 'File deleted from Drive', 'primary');
    if (main && main.isConnected) renderDriveView(main);
  };

  const askToWithdraw = (inUse) => {
    const list = inUse.map(a =>
      `<li><b>${jobLabelHtml(a, a.jobId)}</b> (${a.status === 'accepted' ? 'accepted' : 'under review'})</li>`).join('');
    showModal({
      title: 'This resume is in use',
      body: `
        <div style="line-height:1.5">"${escHtml(f.name)}" is attached to ${inUse.length === 1 ? 'an application' : 'applications'} that ${inUse.length === 1 ? 'is' : 'are'} still open:</div>
        <ul style="margin:8px 0 8px 18px;line-height:1.6">${list}</ul>
        <div style="line-height:1.5">Deleting it will <b>withdraw ${inUse.length === 1 ? 'this application' : 'these applications'}</b>.
          The poster will be told, an accepted place will be given up, and the chat becomes read-only.
          This cannot be undone.</div>`,
      actions: [
        { id: 'withdraw-delete', label: 'Withdraw and delete', cls: 'btn-danger', fn: () => { finish(true); } },
        { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
      ]
    });
  };

  showModal({
    title: 'Delete file',
    body: `Delete "${escHtml(f.name)}" from your drive?`,
    actions: [
      { id: 'delete', label: 'Delete', cls: 'btn-danger', fn: () => { finish(false); } },
      { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
    ]
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// ADMIN'S "STAFF" ITEM (INSIDE USER APP - SECTION 2)
// Sub-tabs: Overview, Groups, Jobs, Audit log, Users, Roles, Coins.
// Users, Roles, Coins are locked for Admin with "Permission denied".
// ═══════════════════════════════════════════════════════════════════════════════
function renderAdminStaffView(main) {
  const user = me();
  if (!isAdmin(user)) {
    main.innerHTML = `<div class="detail-empty">${ICONS.lock}<span>Permission denied</span></div>`;
    return;
  }

  // Ensure default subtab is permitted
  if (!['overview', 'groups', 'jobs', 'audit', 'reports', 'users', 'roles', 'coins'].includes(staffSubTab)) {
    staffSubTab = 'overview';
  }

  main.innerHTML = `
  <div style="flex:1;display:flex;flex-direction:column;overflow:hidden;background:var(--bg)">
    <!-- Sub-tabs Bar -->
    <div class="staff-subtabs">
      <button class="staff-tab-btn ${staffSubTab === 'overview' ? 'active' : ''}" data-admin-sub="overview">${ICONS.overview} Overview</button>
      <button class="staff-tab-btn ${staffSubTab === 'groups' ? 'active' : ''}" data-admin-sub="groups">${ICONS.users} Groups</button>
      <button class="staff-tab-btn ${staffSubTab === 'jobs' ? 'active' : ''}" data-admin-sub="jobs">${ICONS.briefcase} Jobs</button>
      <button class="staff-tab-btn ${staffSubTab === 'reports' ? 'active' : ''}" data-admin-sub="reports">🚩 Reports</button>
      <button class="staff-tab-btn ${staffSubTab === 'audit' ? 'active' : ''}" data-admin-sub="audit">${ICONS.log} Audit log</button>
      <!-- Locked for Admin -->
      <button class="staff-tab-btn locked ${staffSubTab === 'users' ? 'active' : ''}" data-admin-sub="users">${ICONS.lock} Users</button>
      <button class="staff-tab-btn locked ${staffSubTab === 'roles' ? 'active' : ''}" data-admin-sub="roles">${ICONS.lock} Roles</button>
      <button class="staff-tab-btn locked ${staffSubTab === 'coins' ? 'active' : ''}" data-admin-sub="coins">${ICONS.lock} Coins</button>
    </div>

    <!-- Sub-tab Content Area -->
    <div id="admin-staff-sub-content" style="flex:1;overflow-y:auto;padding:24px"></div>
  </div>`;

  main.querySelectorAll('.staff-tab-btn[data-admin-sub]').forEach(btn => {
    btn.addEventListener('click', () => {
      const sub = btn.dataset.adminSub;
      if (['users', 'roles', 'coins'].includes(sub)) {
        toast('Only a super-admin can use this.', 'error');
        return;
      }
      staffSubTab = sub;
      staffSelectedGroupId = null;
      staffSelectedJobId = null;
      renderAdminStaffView(main);
    });
  });

  renderAdminStaffSubContent();
}

function renderAdminStaffSubContent() {
  const mount = document.getElementById('admin-staff-sub-content');
  if (!mount) return;

  renderScreenSafely(mount, `AdminStaff:${staffSubTab}`, () => {
    if (['users', 'roles', 'coins'].includes(staffSubTab)) {
      mount.innerHTML = `
      <div class="auth-error" style="max-width:480px">
        <strong>Permission denied</strong><br>
        You do not have permission to access ${staffSubTab}. Only super-admins can manage this section.
      </div>`;
      return;
    }

    if (staffSubTab === 'overview') {
      renderStaffOverviewView(mount);
    } else if (staffSubTab === 'groups') {
      renderStaffGroupsView(mount);
    } else if (staffSubTab === 'jobs') {
      renderStaffJobsView(mount);
    } else if (staffSubTab === 'trainings') {
      renderTrainingsOrDetailView(mount);
    } else if (staffSubTab === 'reports') {
      renderStaffReportsView(mount);
    } else if (staffSubTab === 'audit') {
      renderStaffAuditView(mount);
    }
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// SHARED STAFF SUB-VIEWS (OVERVIEW, GROUPS, JOBS, AUDIT)
// Both Admin and Super-Admin share these exact implementations.
// ═══════════════════════════════════════════════════════════════════════════════

// One audit entry as text, for the Overview and Audit log screens.
const AUDIT_ACTION_LABEL = {
  grantCoins: 'Granted coins', removeJob: 'Removed a job', adminDeleteAccount: 'Deleted an account',
  deleteAccount: 'Account deleted', dailyCleanup: 'Daily clean-up', createGroup: 'Created a group',
  updateGroupInfo: 'Edited group info', approveTrainingRequest: 'Approved a training',
  rejectTrainingRequest: 'Rejected a training', createTraining: 'Published a training',
  setTrainingLink: 'Set a session link', resolveReport: 'Closed a report', viewReportedChat: 'Read a reported chat',
  createStaffAccount: 'Created a staff account', setUserDisabled: 'Disabled / enabled an account', disableUser: 'Disabled an account', enableUser: 'Re-enabled an account'
};
function auditDetailText(detail) {
  return Object.entries(detail || {})
    .filter(([, v]) => v !== '' && v !== null && v !== undefined)
    .map(([k, v]) => `${k}: ${v}`).join(' · ');
}
function auditRowHtml(e) {
  const when = e.at ? new Date(e.at) : null;
  return `
    <tr>
      <td style="color:var(--muted);font-size:12px;white-space:nowrap">${when ? `${when.toLocaleDateString()} ${when.toLocaleTimeString()}` : ''}</td>
      <td style="color:var(--primary);font-weight:700">${escHtml(e.actorEmail || e.actorRole || '—')}</td>
      <td>${escHtml(AUDIT_ACTION_LABEL[e.action] || e.action)}${e.targetType ? `<div class="text-xs text-muted">${escHtml(e.targetType)} ${escHtml(e.targetId || '')}</div>` : ''}</td>
      <td style="color:var(--muted);font-size:12px">${escHtml(auditDetailText(e.detail))}</td>
    </tr>`;
}
const AUDIT_TABLE_HEAD = '<thead><tr><th>Time</th><th>Who</th><th>Action</th><th>Details</th></tr></thead>';

// 1. Staff Overview: counts and the last 5 audit lines, from the server.
async function renderStaffOverviewView(mount) {
  mount.innerHTML = '<div class="list-pane-title" style="margin-bottom:16px">Overview</div><div class="text-sm text-muted">Loading…</div>';
  const res = await API.getStaffOverview();
  if (!mount.isConnected) return;
  if (!res.ok) { mount.innerHTML = `<div class="list-pane-title" style="margin-bottom:16px">Overview</div><div class="auth-error">${escHtml(res.error)}</div>`; return; }
  const c = res.counts;
  const stat = (label, val) => `
  <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-card);padding:20px;box-shadow:var(--shadow)">
    <div style="font-size:28px;font-weight:800;color:var(--primary)">${Number(val) || 0}</div>
    <div style="font-size:13px;color:var(--muted);margin-top:4px">${label}</div>
  </div>`;
  mount.innerHTML = `
  <div class="list-pane-title" style="margin-bottom:16px">Overview</div>
  <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:14px;margin-bottom:28px">
    ${stat('Users', c.users)}
    ${stat('Open jobs', c.openJobs)}
    ${stat('Groups', c.groups)}
    ${stat('Open reports', c.openReports)}
    ${stat('Training requests waiting', c.waitingRequests)}
    ${stat('Trainings listed', c.trainings)}
    ${stat('Removed jobs (deleted after 5 days)', c.removedJobs)}
  </div>
  <div class="section-title">Last 5 audit lines</div>
  <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-card);overflow-x:auto">
    <table class="admin-table">${AUDIT_TABLE_HEAD}<tbody>
      ${res.recentAudit.length ? res.recentAudit.map(auditRowHtml).join('') : '<tr><td colspan="4" style="text-align:center;color:var(--muted);padding:20px">No audit entries yet</td></tr>'}
    </tbody></table>
  </div>`;
}

// 2. Staff Groups: list of all groups with post counts and "New group" button.
// Opening a group shows its posts exactly as users see them, read-only (no composer, no apply link),
// and each post has a "Remove" action asking for a reason, removes the job, notifies poster & applicants, adds audit line.
function renderStaffGroupsView(mount) {
  const groups = STATE.groups || [];

  if (staffSelectedGroupId) {
    const group = groups.find(g => g.id === staffSelectedGroupId);
    if (!group) {
      staffSelectedGroupId = null;
      renderStaffGroupsView(mount);
      return;
    }

    // Screen unchanged; behind it, the group's posts now come from the server feed.
    const staffFeed = listCache.groupFeeds[group.id];
    if ((!staffFeed || !isFresh(staffFeed.at, LIST_CACHE_MS.jobs)) && !groupFeedErrors[group.id]) {
      ensureGroupFeed(group.id).then(changed => {
        if (changed && mount.isConnected && staffSelectedGroupId === group.id) renderStaffGroupsView(mount);
      });
    }
    // The posts the server sent for this group, newest first, plus older pages on request.
    const feedIds = staffFeed ? staffFeed.ids : [];
    const jobsById = new Map((STATE.jobs || []).map(j => [j.id, j]));
    const groupJobs = feedIds.map(id => jobsById.get(id)).filter(j => j && !j.removed)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const feedError = !staffFeed && groupFeedErrors[group.id];

    const postBubbles = groupJobs.map(j => {
      const posterHandle = posterNameOf(j);
      const spotsFilled = j.spotsFilled || 0;
      const spotsTotal = j.spotsTotal || 1;
      const appsCount = Number(j.applicantCount) || 0;

      let contentHtml = '';
      if (j.postType === 'template') {
        contentHtml = `<div class="bubble-template-text">${escHtml(j.template.slice(0, 160))}${j.template.length > 160 ? '…' : ''}</div>`;
      } else {
        const skillsHtml = (j.skills || []).map(s => `<span class="chip skill">${escHtml(s)}</span>`).join('');
        contentHtml = `
        <div class="bubble-skills">${skillsHtml}</div>
        <div class="bubble-meta-line">${escHtml(j.location || 'Remote')} · ${spotsText(j)}</div>`;
      }

      return `
      <div class="bubble-wrap theirs">
        <div class="bubble-card" style="width:100%;max-width:640px">
          <div class="bubble-header">
            <span class="bubble-handle">${escHtml(posterHandle)}</span>
            <div style="display:flex;align-items:center;gap:10px">
              <span class="bubble-time">${timeAgo(j.createdAt)}</span>
              <!-- Staff Remove Action -->
              <button class="staff-remove-badge staff-post-rm-btn" data-jid="${j.id}">Remove</button>
            </div>
          </div>
          <div class="bubble-title">${jobLabelHtml(j)}</div>
          ${contentHtml}
          <!-- Read-only footer: NO apply link! -->
          <div class="bubble-footer">
            <span class="text-xs text-muted">${spotsText(j)}</span>
            <span class="bubble-footer-meta">${appsCount} applied · ${timeAgoShort(j.createdAt)}</span>
          </div>
        </div>
      </div>`;
    }).join('');

    mount.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px;flex-wrap:wrap;gap:8px">
      <div style="display:flex;align-items:center;gap:8px">
        <button class="chat-inline-back-btn" id="staff-group-back-btn" aria-label="Back to groups list" title="Back to groups list">
          ${ICONS.back}
        </button>
        <span class="list-pane-title">${escHtml(group.name)}</span>
        <span class="chip">${escHtml(group.type)}</span>
        <span class="text-xs text-muted">${Number(group.postCount) || 0} posts · Read-only moderation view</span>
      </div>
    </div>

    <!-- Read-only feed (NO composer at bottom) -->
    <div class="group-feed" style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-card);padding:20px;max-width:700px">
      ${feedError ? `<div class="text-sm text-muted" style="text-align:center;padding:30px 0">${escHtml(feedError)}<div style="margin-top:10px"><button class="btn btn-ghost btn-sm" id="staff-group-retry">Try again</button></div></div>`
        : !staffFeed ? '<div class="text-sm text-muted" style="text-align:center;padding:30px 0">Loading posts…</div>'
        : groupJobs.length === 0 ? '<div class="text-sm text-muted" style="text-align:center;padding:30px 0">No postings in this group.</div>' : postBubbles}
      ${staffFeed && staffFeed.nextCursor ? '<div style="text-align:center;padding:10px 0"><button class="btn btn-ghost btn-sm" id="staff-group-older-btn">Load older posts</button></div>' : ''}
    </div>`;

    document.getElementById('staff-group-older-btn')?.addEventListener('click', async (e) => {
      e.currentTarget.disabled = true;
      e.currentTarget.textContent = 'Loading…';
      await loadOlderGroupPosts(group.id);
      if (mount.isConnected) renderStaffGroupsView(mount);
    });
    document.getElementById('staff-group-retry')?.addEventListener('click', () => {
      delete groupFeedErrors[group.id];
      renderStaffGroupsView(mount);
      ensureGroupFeed(group.id, { force: true }).then(() => { if (mount.isConnected) renderStaffGroupsView(mount); });
    });

    document.getElementById('staff-group-back-btn')?.addEventListener('click', () => {
      staffSelectedGroupId = null;
      updateImmersiveMode();
      renderStaffGroupsView(mount);
    });

    mount.querySelectorAll('.staff-post-rm-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        staffRemoveJobPrompt(btn.dataset.jid, () => renderStaffGroupsView(mount));
      });
    });
    return;
  }

  // Groups list
  mount.innerHTML = `
  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px">
    <span class="list-pane-title">Groups</span>
    <button class="btn btn-sm btn-primary" id="staff-new-group-btn" style="font-size:clamp(11.5px, 2vw, 12.5px); padding:clamp(5px, 1.2vw, 7px) clamp(10px, 2.5vw, 14px);">
      ${ICONS.plus} New group
    </button>
  </div>
  <div class="text-xs text-muted" style="margin-bottom:14px">Opening a group shows its posts read-only with moderation controls.</div>

  <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-card);overflow-x:auto">
    <table class="admin-table">
      <thead><tr><th>Name</th><th>Type</th><th>Postings</th><th style="text-align:right"></th></tr></thead>
      <tbody>
        ${groups.map(g => {
          const count = Number(g.postCount) || 0;
          return `
          <tr class="staff-group-row-item" data-gid="${g.id}" style="cursor:pointer">
            <td style="font-weight:700;color:var(--text)">${escHtml(g.name)}</td>
            <td><span class="chip">${escHtml(g.type)}</span></td>
            <td>${count} posts</td>
            <td style="text-align:right"><span class="text-xs text-primary" style="font-weight:600">Open posts &rarr;</span></td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>
  </div>`;

  mount.querySelectorAll('.staff-group-row-item').forEach(row => {
    row.addEventListener('click', () => {
      staffSelectedGroupId = row.dataset.gid;
      updateImmersiveMode();
      renderStaffGroupsView(mount);
    });
  });

  document.getElementById('staff-new-group-btn')?.addEventListener('click', () => {
    showModal({
      title: 'New group',
      body: `
        <div style="display:flex;flex-direction:column;gap:10px">
          <div>
            <label class="auth-label">Group name *</label>
            <input class="input" id="new-grp-name" placeholder="e.g. AI & Machine Learning">
          </div>
          <div>
            <label class="auth-label">Group type</label>
            <select class="input" id="new-grp-type">
              <option value="technical">Technical</option>
              <option value="non-technical">Non-technical</option>
            </select>
          </div>
          <div>
            <label class="auth-label">Description (optional, up to 500 characters)</label>
            <textarea class="input auto-grow" id="new-grp-desc" rows="2" maxlength="500"></textarea>
          </div>
          <div>
            <label class="auth-label">Icon (optional, JPG or PNG, up to 1 MB)</label>
            <input class="input" type="file" id="new-grp-icon" accept="image/jpeg,image/png">
          </div>
        </div>`,
      actions: [
        {
          id: 'create',
          label: 'Create group',
          cls: 'btn-primary',
          fn: async () => {
            const name = document.getElementById('new-grp-name')?.value.trim();
            const type = document.getElementById('new-grp-type')?.value;
            const description = document.getElementById('new-grp-desc')?.value.trim() || '';
            const iconFile = document.getElementById('new-grp-icon')?.files?.[0] || null;
            if (!name) { toast('Group name is required', 'error'); return false; }
            if (iconFile && (!['image/jpeg', 'image/png'].includes(iconFile.type) || iconFile.size > 1024 * 1024)) {
              toast('The icon must be a JPG or PNG of at most 1 MB.', 'error');
              return false;
            }
            if (!window.API || typeof API.createGroup !== 'function') {
              toast('Backend connection is not ready. Please refresh and try again.', 'error');
              return false;
            }
            const result = await API.createGroup({ name, type, description });
            if (!result?.ok) {
              toast(result?.error || 'Group creation failed.', 'error');
              return false;
            }
            // The icon needs the new group's ID, so it is uploaded right after creating it.
            if (iconFile) {
              const iconRes = await API.updateGroupInfo(result.group.id, { iconFile });
              if (iconRes.ok) Object.assign(result.group, iconRes.group);
              else toast(`Group created, but the icon was not saved: ${iconRes.error}`, 'error');
            }
            // The server list is cached for 2 minutes, so add the new group here at once.
            STATE.groups = [result.group, ...(STATE.groups || []).filter(g => g.id !== result.group.id)];
            saveListCache();
            saveState();
            toast('Group created successfully', 'success');
            renderStaffGroupsView(mount);
          }
        },
        { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
      ]
    });
  });
}

// 3. Staff Jobs: all jobs with search and filters (group, mode).
// Detail shows the job and ONLY the counts "N applied, M accepted".
// Staff can NEVER see applicant names, resumes or chats (private between poster and applicant).
// "Remove job" with a required reason.
let staffSelectedJobId = null;

// Staff Jobs: the open jobs list (refreshed like the Jobs page), "Load next 10", and older
// pages loaded while searching, so staff can find any job to moderate.
let staffJobsLoading = false;
// While staff search, older pages load too (up to this many jobs).
const JOB_SEARCH_MAX = 200;
async function staffLoadJobsForSearch(mount) {
  if (staffJobsLoading) return;
  staffJobsLoading = true;
  try {
    while (staffJobSearch.trim() && listCache.jobsPage?.nextCursor && listCache.jobsPage.ids.length < JOB_SEARCH_MAX) {
      const before = listCache.jobsPage.ids.length;
      await loadMoreJobs();
      if (!listCache.jobsPage || listCache.jobsPage.ids.length === before) break;
    }
  } finally { staffJobsLoading = false; }
  if (mount.isConnected) redrawKeepingFocus(() => renderStaffJobsView(mount));
}

function renderStaffJobsView(mount) {
  const page = listCache.jobsPage;
  if ((!page || !isFresh(page.at, LIST_CACHE_MS.jobs)) && !jobsRefreshing && !(jobsPageError && !page)) {
    jobsRefreshing = true;
    ensureJobsPage({ force: true }).then(changed => {
      jobsRefreshing = false;
      if (changed && mount.isConnected) redrawKeepingFocus(() => renderStaffJobsView(mount));
    });
  }
  if (staffJobSearch.trim() && page && page.nextCursor && page.ids.length < JOB_SEARCH_MAX && !staffJobsLoading) {
    staffLoadJobsForSearch(mount);
  }
  const jobsById = new Map((STATE.jobs || []).map(j => [j.id, j]));
  const jobs = (page ? page.ids : []).map(id => jobsById.get(id)).filter(j => j && !j.removed && !j.closed)
    .sort((a, b) => b.createdAt - a.createdAt);

  const filtered = jobs.filter(j => {
    const group = (STATE.groups || []).find(g => g.id === j.groupId);
    if (staffJobGroupFilter === 'technical' && group?.type !== 'technical') return false;
    if (staffJobGroupFilter === 'non-technical' && group?.type !== 'non-technical') return false;

    const isRemote = (j.location || '').toLowerCase().includes('remote');
    if (staffJobModeFilter === 'remote' && !isRemote) return false;
    if (staffJobModeFilter === 'offline' && isRemote) return false;

    if (staffJobSearch.trim() && !matchesSearch(staffJobSearch, [
      j.id, j.title, j.template, j.location, j.pay, posterNameOf(j), j.onBehalf?.name, group?.name, ...(j.skills || [])
    ])) return false;
    return true;
  });

  // Selected job detail
  const selectedJob = filtered.find(j => j.id === staffSelectedJobId);
  let detailHtml = '';

  if (selectedJob) {
    const group = (STATE.groups || []).find(g => g.id === selectedJob.groupId);
    const poster = getUser(selectedJob.posterId);
    // Counts are kept on the job by the server (staff never load other people's applications).
    const appliedCount = Number(selectedJob.applicantCount) || 0;
    const acceptedCount = Number(selectedJob.spotsFilled) || 0;

    detailHtml = `
    <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-card);padding:24px;flex:1">
      <div style="font-size:18px;font-weight:700;margin-bottom:6px">${escHtml(selectedJob.title)}</div>
      <div class="text-xs text-muted" style="margin-bottom:16px">
        ${escHtml(group?.name || 'Group')} · Mode: ${escHtml(selectedJob.location || 'Remote')} · Posted ${timeAgo(selectedJob.createdAt)}
      </div>

      <div style="background:var(--surface2);border-radius:12px;padding:14px;margin-bottom:20px">
        <div class="section-title">Applicant stats (Private)</div>
        <div style="font-size:15px;font-weight:700;color:var(--text)">
          ${appliedCount} applied, ${acceptedCount} accepted${selectedJob.closed ? ' · closed' : ''}
        </div>
        <div class="text-xs text-muted" style="margin-top:4px">
          Staff cannot see applicant names, resumes or chats (strictly private between poster and applicant).
        </div>
      </div>

      ${selectedJob.skills && selectedJob.skills.length > 0 ? `
      <div class="section-title">Required skills</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:16px">
        ${selectedJob.skills.map(s => `<span class="chip skill">${escHtml(s)}</span>`).join('')}
      </div>` : ''}

      ${selectedJob.template ? `
      <div class="section-title">Job template / requirements</div>
      <div style="white-space:pre-wrap;background:var(--surface2);padding:12px;border-radius:10px;font-size:13px;line-height:1.6;margin-bottom:20px">
        ${escHtml(selectedJob.template)}
      </div>` : ''}

      <div class="section-title">Poster</div>
      <div class="text-sm" style="font-weight:600;margin-bottom:24px">${escHtml(posterNameOf(selectedJob))}</div>

      <div>
        <button class="btn btn-danger" id="staff-remove-this-job-btn">Remove job</button>
      </div>
    </div>`;
  } else {
    detailHtml = `<div class="detail-empty" style="flex:1">${ICONS.briefcase}<span>Select a job to view moderation details</span></div>`;
  }

  mount.innerHTML = `
  <div style="margin-bottom:14px">
    <span class="list-pane-title">Jobs Moderation</span>
  </div>

  <!-- Search & Filters -->
  <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:16px">
    <div class="search-wrap" style="flex:1;min-width:200px">
      ${ICONS.search}
      <input class="input" type="text" id="staff-job-search" placeholder="Search by title, skill, poster, group…" value="${escHtml(staffJobSearch)}">
    </div>
    <select class="input" id="staff-job-group-filter" style="width:auto">
      <option value="all" ${staffJobGroupFilter === 'all' ? 'selected' : ''}>All Groups</option>
      <option value="technical" ${staffJobGroupFilter === 'technical' ? 'selected' : ''}>Technical</option>
      <option value="non-technical" ${staffJobGroupFilter === 'non-technical' ? 'selected' : ''}>Non-technical</option>
    </select>
    <select class="input" id="staff-job-mode-filter" style="width:auto">
      <option value="all" ${staffJobModeFilter === 'all' ? 'selected' : ''}>All Modes</option>
      <option value="remote" ${staffJobModeFilter === 'remote' ? 'selected' : ''}>Remote</option>
      <option value="offline" ${staffJobModeFilter === 'offline' ? 'selected' : ''}>Offline / In-person</option>
    </select>
  </div>

  <div style="display:flex;gap:16px;align-items:flex-start;flex-wrap:wrap">
    <!-- List of Jobs -->
    <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-card);overflow-x:auto;flex:1;min-width:280px">
      <table class="admin-table">
        <thead>
          <tr><th>Title</th><th>Group</th><th>Mode</th><th>Posted</th></tr>
        </thead>
        <tbody>
          ${!page && jobsPageError ? `<tr><td colspan="4" style="text-align:center;padding:20px">${escHtml(jobsPageError)} <button class="btn btn-ghost btn-sm" id="staff-jobs-retry">Try again</button></td></tr>`
            : !page ? '<tr><td colspan="4" style="text-align:center;padding:20px">Loading jobs…</td></tr>'
            : filtered.length === 0 ? '<tr><td colspan="4" style="text-align:center;color:var(--muted);padding:20px">No jobs found</td></tr>' : ''}
          ${filtered.map(j => `
          <tr class="staff-job-tr ${j.id === staffSelectedJobId ? 'selected' : ''}" data-jid="${j.id}" style="cursor:pointer">
            <td style="font-weight:600;color:var(--text)">${jobLabelHtml(j)}</td>
            <td><span class="chip">${escHtml((STATE.groups || []).find(group => group.id === j.groupId)?.name || '—')}</span></td>
            <td style="color:var(--muted)">${escHtml(j.location || 'Remote')}</td>
            <td style="color:var(--muted);font-size:12px">${timeAgo(j.createdAt)}</td>
          </tr>`).join('')}
        </tbody>
      </table>
      ${staffJobsLoading ? '<div class="text-xs text-muted" style="padding:10px;text-align:center">Searching older jobs too…</div>'
        : page && page.nextCursor ? '<div style="padding:10px;text-align:center"><button class="btn btn-ghost btn-sm" id="staff-jobs-more-btn">Load next 10 jobs</button></div>' : ''}
    </div>

    <!-- Detail Pane showing ONLY counts "N applied, M accepted" -->
    ${detailHtml || `
    <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-card);padding:32px 24px;flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;color:var(--muted);text-align:center;min-height:220px">
      <div style="margin-bottom:12px;opacity:0.6">${ICONS.briefcase}</div>
      <div style="font-size:14px;font-weight:600;color:var(--text);margin-bottom:4px">No job selected</div>
      <div style="font-size:12px;max-width:280px">Select a job from the table to view details, applicant counts, and moderation actions.</div>
    </div>`}
  </div>`;

  document.getElementById('staff-job-search')?.addEventListener('input', (e) => {
    staffJobSearch = e.target.value;
    redrawKeepingFocus(() => renderStaffJobsView(mount));
  });

  document.getElementById('staff-job-group-filter')?.addEventListener('change', (e) => {
    staffJobGroupFilter = e.target.value;
    renderStaffJobsView(mount);
  });

  document.getElementById('staff-job-mode-filter')?.addEventListener('change', (e) => {
    staffJobModeFilter = e.target.value;
    renderStaffJobsView(mount);
  });

  document.getElementById('staff-jobs-more-btn')?.addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    e.currentTarget.textContent = 'Loading…';
    await loadMoreJobs();
    if (mount.isConnected) renderStaffJobsView(mount);
  });
  document.getElementById('staff-jobs-retry')?.addEventListener('click', () => {
    jobsPageError = '';
    renderStaffJobsView(mount);
  });

  mount.querySelectorAll('.staff-job-tr').forEach(tr => {
    tr.addEventListener('click', () => {
      staffSelectedJobId = tr.dataset.jid;
      renderStaffJobsView(mount);
    });
  });

  document.getElementById('staff-remove-this-job-btn')?.addEventListener('click', () => {
    if (staffSelectedJobId) {
      staffRemoveJobPrompt(staffSelectedJobId, () => {
        staffSelectedJobId = null;
        renderStaffJobsView(mount);
      });
    }
  });
}

function staffRemoveJobPrompt(jid, onDone) {
  showModal({
    title: 'Remove job',
    body: `
      <div>Provide a required reason for removing this job. The poster and applicants will be notified.</div>
      <div style="margin-top:10px">
        <textarea class="input" id="staff-rm-reason-txt" rows="3" placeholder="Reason for removal (required)…"></textarea>
      </div>`,
    actions: [
      {
        id: 'remove',
        label: 'Remove job',
        cls: 'btn-danger',
        fn: async () => {
          const reason = document.getElementById('staff-rm-reason-txt')?.value.trim();
          if (!reason) {
            toast('A reason is required to remove a job posting.', 'error');
            return false;
          }
          const job = (STATE.jobs || []).find(j => j.id === jid);
          if (!job) return;
          // The server removes it, notifies people and writes the audit log entry.
          const res = await API.removeJob(jid, reason);
          if (!res.ok) {
            toast(res.error, 'error');
            return false;
          }
          Object.assign(job, res.job);

          saveState();
          toast('Job and related data deleted. Notifications sent.', 'success');
          if (onDone) onDone();
          else render();
        }
      },
      { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
    ]
  });
}

// 4. Staff Audit Log: time, who, action, details
// ═══════════════════════════════════════════════════════════════════════════════
// STAFF MODERATION: REPORTS VIEW (PART 3)
// Shared by Admin and Super-Admin
// ═══════════════════════════════════════════════════════════════════════════════
async function renderStaffReportsView(mount) {
  mount.innerHTML = '<div style="padding:40px; text-align:center; color:var(--muted);">Loading reports…</div>';
  const res = await API.getReports();
  if (!res.ok) {
    mount.innerHTML = `<div style="padding:40px; text-align:center; color:var(--muted);">${escHtml(res.error)}</div>`;
    return;
  }
  let reports = res.reports;
  let nextReportsCursor = res.nextCursor;
  let currentFilter = 'open';
  const OUTCOME_LABEL = { job_removed: 'Job removed', chat_closed: 'Chat closed', no_action: 'No action' };

  function draw() {
    const openCount = reports.filter(r => r.status === 'open').length;
    const filtered = reports.filter(r => currentFilter === 'all' || r.status === currentFilter);
    mount.innerHTML = `
      <div style="max-width:1000px; margin:0 auto; width:100%; box-sizing:border-box;">
        <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:16px; flex-wrap:wrap; gap:10px;">
          <div>
            <h2 style="font-size:20px; font-weight:800; color:var(--text); margin:0;">Reports</h2>
            <div style="font-size:12px; color:var(--muted); margin-top:2px;">Reported job posts and chats (${openCount} open)</div>
          </div>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <button class="btn btn-sm ${currentFilter === 'open' ? 'btn-primary' : 'btn-ghost'}" data-rf="open">Open (${openCount})</button>
            <button class="btn btn-sm ${currentFilter === 'closed' ? 'btn-primary' : 'btn-ghost'}" data-rf="closed">Closed</button>
            <button class="btn btn-sm ${currentFilter === 'all' ? 'btn-primary' : 'btn-ghost'}" data-rf="all">All (${reports.length})</button>
          </div>
        </div>
        ${nextReportsCursor ? '<button class="btn btn-ghost btn-sm" id="reports-more-btn">Load more reports</button>' : ''}
        <div class="reports-list-wrap">
          ${filtered.length === 0 ? `
            <div style="text-align:center; padding:60px 20px; color:var(--muted); font-size:14px; background:var(--surface); border:1px solid var(--border); border-radius:12px;">
              No ${currentFilter === 'all' ? '' : currentFilter} reports.
            </div>` : filtered.map(r => `
            <div class="report-card ${r.status === 'open' ? 'is-open' : ''}" data-rid="${escHtml(r.id)}">
              <div class="report-card-top">
                <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                  <span class="report-badge ${r.status === 'open' ? 'open' : 'resolved'}">${r.status === 'open' ? 'Open' : escHtml(OUTCOME_LABEL[r.outcome] || 'Closed')}</span>
                  <span style="font-weight:700; color:var(--text); font-size:14px;">${r.targetType === 'chat' ? 'Chat (old report)' : 'Job post'}: ${jobLabelHtml(r, r.jobId)}</span>
                </div>
                <div style="font-size:11px; color:var(--muted);">${new Date(r.createdAt).toLocaleString('en-IN')}</div>
              </div>
              <div style="font-size:13px; color:var(--text);"><strong>Reason:</strong> <span style="color:#DC2626; font-weight:600;">${escHtml(r.category)}</span></div>
              <div style="font-size:12px; color:var(--muted);">Reported by ${escHtml(r.reporterName || 'a user')} · about ${escHtml(r.reportedName || 'a user')}</div>
              ${r.details ? `<div style="font-size:12.5px; color:var(--text); background:var(--surface2); padding:8px 12px; border-radius:8px; white-space:pre-wrap;">${escHtml(r.details)}</div>` : ''}
              ${r.status !== 'open' ? `<div style="font-size:12px; color:var(--muted);">Staff note: ${escHtml(r.note || '—')}${r.resolvedAt ? ` · ${new Date(r.resolvedAt).toLocaleString('en-IN')}` : ''}</div>` : `
              <div style="display:flex; gap:8px; flex-wrap:wrap;">
                ${r.targetType === 'chat' ? '' : `<button class="btn btn-sm btn-ghost report-view-job" data-rid="${escHtml(r.id)}">Open the job</button>`}
                <button class="btn btn-sm btn-primary report-resolve" data-rid="${escHtml(r.id)}">Close report</button>
              </div>`}
            </div>`).join('')}
        </div>
      </div>`;

    mount.querySelector('#reports-more-btn')?.addEventListener('click', async e => {
      const btn = e.currentTarget;
      btn.disabled = true;
      const more = await API.getReports(nextReportsCursor);
      if (!mount.isConnected) return;
      if (!more.ok) { btn.disabled = false; toast(more.error, 'error'); return; }
      reports = [...new Map([...reports, ...more.reports].map(r => [r.id, r])).values()];
      nextReportsCursor = more.nextCursor;
      draw();
    });
    mount.querySelectorAll('[data-rf]').forEach(btn => btn.addEventListener('click', () => { currentFilter = btn.dataset.rf; draw(); }));
    mount.querySelectorAll('.report-view-job').forEach(btn => btn.addEventListener('click', async () => {
      btn.disabled = true;
      const res = await API.getReportedJob(btn.dataset.rid);
      btn.disabled = false;
      if (!res.ok) { toast(res.error, 'error'); return; }
      const j = res.job;
      if (!j) { toast('This job no longer exists.', 'info'); return; }
      const group = (STATE.groups || []).find(g => g.id === j.groupId);
      const text = j.template || j.description;
      showModal({
        title: `Reported job: ${jobLabelHtml(j)}`,
        body: `
          <div class="text-xs text-muted" style="margin-bottom:8px">${escHtml(group?.name || 'No group')} · Posted ${j.createdAt ? timeAgo(j.createdAt) : ''} by ${escHtml(j.posterName || 'unknown')}${j.removed ? ' · <strong>removed</strong>' : j.closed ? ' · closed' : ''}</div>
          ${text ? `<div class="bubble-template-text" style="margin-bottom:10px">${readMoreHtml(text)}</div>` : ''}
          ${j.skills.length ? `<div class="bubble-skills" style="margin-bottom:8px">${j.skills.map(sk => `<span class="chip skill">${escHtml(sk)}</span>`).join('')}</div>` : ''}
          ${j.location ? `<div class="text-sm">Location: ${escHtml(j.location)}</div>` : ''}
          ${j.pay ? `<div class="text-sm">Pay: ${escHtml(j.pay)}</div>` : ''}
          ${j.onBehalf ? `<div class="text-sm">Posted on behalf of ${escHtml(j.onBehalf.name || 'someone')}${j.onBehalf.phone ? ' · ' + escHtml(j.onBehalf.phone) : ''}</div>` : ''}
          ${j.attachment && j.attachment.url ? `<div class="text-sm" style="margin-top:6px"><a href="${escHtml(j.attachment.url)}" target="_blank" rel="noopener">Open attachment: ${escHtml(j.attachment.name)}</a></div>` : ''}`,
        actions: [{ id: 'close', label: 'Close', cls: 'btn-ghost' }]
      });
    }));
    mount.querySelectorAll('.report-resolve').forEach(btn => btn.addEventListener('click', () => {
      const report = reports.find(r => r.id === btn.dataset.rid);
      if (report) showResolveReport(report);
    }));
  }

  function showResolveReport(report) {
    const isChat = report.targetType === 'chat';
    showModal({
      title: 'Close report',
      body: `
        <div style="display:flex;flex-direction:column;gap:12px;">
          <div class="text-sm">${isChat ? 'Chat' : 'Job post'}: <strong>${jobLabelHtml(report, report.jobId)}</strong> · ${escHtml(report.category)}</div>
          <div>
            <label class="auth-label">${isChat ? 'What happens to the chat?' : 'What happens to the job?'}</label>
            ${isChat ? `
              <label class="resolve-option"><input type="radio" name="resolve-action" value="read_only" checked> Make the chat read-only (deleted 5 days later)</label>
              <label class="resolve-option"><input type="radio" name="resolve-action" value="leave"> Leave the chat as it is</label>
            ` : `
              <label class="resolve-option"><input type="radio" name="resolve-action" value="keep" checked> Keep the job</label>
              <label class="resolve-option"><input type="radio" name="resolve-action" value="remove"> Remove the job</label>
              <input class="input" id="resolve-remove-reason" placeholder="Reason shown to the poster (required to remove)" maxlength="200" style="margin-top:6px;width:100%;box-sizing:border-box;">
            `}
          </div>
          <div>
            <label class="auth-label">Note for the audit log (required)</label>
            <textarea class="input auto-grow" id="resolve-note" rows="2" maxlength="500" style="width:100%;box-sizing:border-box;"></textarea>
          </div>
          <div class="text-xs text-muted">The reporter is told the outcome (not your note). The reported person is not told about the report.</div>
        </div>`,
      actions: [
        {
          id: 'close-report',
          label: 'Close report',
          cls: 'btn-primary',
          fn: async () => {
            const action = document.querySelector('input[name="resolve-action"]:checked')?.value;
            const note = (document.getElementById('resolve-note')?.value || '').trim();
            const removeReason = (document.getElementById('resolve-remove-reason')?.value || '').trim();
            if (note.length < 3) { toast('Write a note of at least 3 characters.', 'error'); return false; }
            if (action === 'remove' && !removeReason) { toast('Give a reason for removing the job.', 'error'); return false; }
            const choices = isChat ? { note, chatAction: action } : { note, jobAction: action, removeReason };
            const result = await API.resolveReport(report.id, choices);
            if (!result.ok) { toast(result.error, 'error'); return false; }
            Object.assign(report, result.report);
            if (!isChat && action === 'remove') {
              const removedJob = (STATE.jobs || []).find(j => j.id === report.jobId);
              if (removedJob) { removedJob.removed = true; saveListCache(); }
            }
            toast('Report closed', 'success');
            draw();
          }
        },
        { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
      ]
    });
  }

  draw();
}
async function renderStaffAuditView(mount) {
  const entries = [];
  let nextBefore = null;
  const draw = () => {
    mount.innerHTML = `
    <div class="list-pane-title" style="margin-bottom:14px">Audit Log</div>
    <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-card);overflow-x:auto">
      <table class="admin-table">${AUDIT_TABLE_HEAD}<tbody>
        ${entries.length ? entries.map(auditRowHtml).join('') : '<tr><td colspan="4" style="text-align:center;color:var(--muted);padding:24px">No audit entries yet</td></tr>'}
      </tbody></table>
    </div>
    ${nextBefore ? '<div style="text-align:center;padding:14px"><button class="btn btn-ghost btn-sm" id="audit-more-btn">Load older entries</button></div>' : ''}`;
    document.getElementById('audit-more-btn')?.addEventListener('click', load);
  };
  let loading = false;
  async function load() {
    if (loading) return;
    loading = true;
    const btn = document.getElementById('audit-more-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Loading…'; }
    const res = await API.getAuditLog(nextBefore);
    loading = false;
    if (!mount.isConnected) return;
    if (!res.ok) {
      toast(res.error, 'error');
      if (!entries.length) {
        mount.innerHTML = `<div class="list-pane-title" style="margin-bottom:14px">Audit Log</div><div class="text-sm text-muted">${escHtml(res.error)} <button class="btn btn-ghost btn-sm" id="audit-retry-btn">Try again</button></div>`;
        document.getElementById('audit-retry-btn')?.addEventListener('click', load);
      } else draw();
      return;
    }
    const known = new Set(entries.map(e => e.id));
    entries.push(...res.entries.filter(e => !known.has(e.id)));
    nextBefore = res.nextBefore;
    draw();
  }
  mount.innerHTML = '<div class="list-pane-title" style="margin-bottom:14px">Audit Log</div><div class="text-sm text-muted">Loading…</div>';
  await load();
}

// ═══════════════════════════════════════════════════════════════════════════════
// SUPER-ADMIN EXCLUSIVE VIEWS (USERS, ROLES, COINS, PROFILE)
// ═══════════════════════════════════════════════════════════════════════════════

// 5. Super-Admin Users (owner decision, 20 Dec 2026): every user account from the server.
// "Delete account" deletes it at once (same deletion as Delete account, without the 7-day wait).
// Staff accounts are managed on the Roles page (disable), never deleted here.
async function renderSuperAdminUsersView(mount) {
  let accounts = [];
  let search = '';
  const draw = () => {
    const q = search.trim().toLowerCase();
    const rows = accounts.filter(a => (a.role || 'user') === 'user')
      .filter(a => !q || (a.email || '').toLowerCase().includes(q) || (a.displayName || '').toLowerCase().includes(q));
    const body = document.getElementById('users-table-body');
    if (!body) return;
    body.innerHTML = rows.length ? rows.map(a => `
      <tr>
        <td style="font-weight:700">${escHtml(a.displayName || '—')}</td>
        <td>${escHtml(a.email || '')}</td>
        <td class="text-xs text-muted">${a.creationTime ? new Date(a.creationTime).toLocaleDateString() : ''}</td>
        <td><span class="badge ${a.disabled ? 'badge-neutral' : 'badge-green'}">${a.disabled ? 'Disabled' : 'Active'}</span></td>
        <td style="text-align:right">
          <button class="btn btn-sm btn-danger staff-del-user-btn" data-uid="${escHtml(a.uid)}">Delete account</button>
        </td>
      </tr>`).join('') : '<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:20px">No users found</td></tr>';
    body.querySelectorAll('.staff-del-user-btn').forEach(btn => btn.addEventListener('click', () => {
      const target = accounts.find(a => a.uid === btn.dataset.uid);
      if (target) confirmAdminDelete(target);
    }));
  };
  const confirmAdminDelete = (target) => {
    showModal({
      title: 'Delete account',
      body: `
        <p>Delete <strong>${escHtml(target.displayName || target.email)}</strong> (${escHtml(target.email)}) now? This cannot be undone.</p>
        <ul class="delete-acct-info" style="font-size:13px;color:var(--muted);padding-left:18px;margin:0 0 12px">
          <li style="list-style:disc">Their jobs are removed and applicants are told.</li>
          <li style="list-style:disc">Their applications are withdrawn; posters are told.</li>
          <li style="list-style:disc">Their files, coins, notifications and sign-in are deleted.</li>
        </ul>
        <label class="auth-label" for="admin-del-reason">Reason (kept in the audit log) *</label>
        <input class="input" id="admin-del-reason" maxlength="300" style="width:100%;box-sizing:border-box;margin-bottom:10px">
        <label class="auth-label" for="admin-del-confirm">Type DELETE to confirm</label>
        <input class="input" id="admin-del-confirm" autocomplete="off" style="width:100%;box-sizing:border-box;">`,
      actions: [
        { id: 'del', label: 'Delete account', cls: 'btn-danger', fn: async () => {
          const reason = (document.getElementById('admin-del-reason')?.value || '').trim();
          if (reason.length < 3) { toast('Give a reason.', 'error'); return false; }
          if ((document.getElementById('admin-del-confirm')?.value || '').trim() !== 'DELETE') { toast('Type DELETE in capital letters.', 'error'); return false; }
          const res = await API.adminDeleteAccount(target.uid, reason);
          if (!res.ok) { toast(res.error, 'error'); return false; }
          accounts = accounts.filter(a => a.uid !== target.uid);
          toast('Account deleted', 'success');
          draw();
        } },
        { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
      ]
    });
  };

  mount.innerHTML = `
  <div class="list-pane-title" style="margin-bottom:8px">Users</div>
  <p class="text-xs text-muted" style="margin-bottom:12px">Every user account. Staff accounts are on the Roles page.</p>
  <input class="input" id="users-search" placeholder="Search by name or email" style="max-width:360px;margin-bottom:12px">
  <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-card);overflow-x:auto">
    <table class="admin-table">
      <thead><tr><th>Name</th><th>Email</th><th>Joined</th><th>Status</th><th style="text-align:right">Action</th></tr></thead>
      <tbody id="users-table-body"><tr><td colspan="5" style="text-align:center;color:var(--muted);padding:20px">Loading…</td></tr></tbody>
    </table>
  </div>`;
  document.getElementById('users-search')?.addEventListener('input', e => { search = e.target.value; draw(); });
  const res = await API.listAccounts();
  if (!mount.isConnected) return;
  if (!res.ok) {
    const body = document.getElementById('users-table-body');
    if (body) body.innerHTML = `<tr><td colspan="5" style="color:var(--bad);padding:20px">${escHtml(res.error)}</td></tr>`;
    return;
  }
  accounts = res.users;
  draw();
}


/**
 * Super-admin role management using real Firebase Authentication accounts.
 */
async function renderSuperAdminRolesView(mount) {
  mount.innerHTML = `
    <div class="list-pane-title" style="margin-bottom:8px">
      Staff accounts
    </div>
    <p class="text-xs text-muted" style="margin-bottom:16px">
      People are never moved between roles. Create a new admin or super-admin account with an
      email that has never been used on HireTrainers. To remove someone's access, disable the
      account (it is not deleted).
    </p>

    <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-card);
      padding:16px;margin-bottom:20px;max-width:700px">
      <div style="font-weight:700;margin-bottom:10px">Add an admin or super-admin</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <input class="input" id="new-staff-name" placeholder="Full name" maxlength="100">
        <input class="input" id="new-staff-email" type="email" placeholder="Email (never used here before)">
        <select class="input" id="new-staff-role">
          <option value="admin">Admin</option>
          <option value="super-admin">Super-admin</option>
        </select>
        <button class="btn btn-primary" id="new-staff-create">Create account</button>
      </div>
      <div class="text-xs text-muted" style="margin-top:8px">
        They will get an email to set their password, then verify their email on first sign-in.
      </div>
    </div>
    <div style="display:flex;gap:10px;margin-bottom:16px;max-width:700px">
      <input class="input" id="firebase-account-search"
        placeholder="Search by email, name, or UID..." style="flex:1">
      <button class="btn btn-primary" id="firebase-account-refresh">
        Refresh
      </button>
    </div>
    <div id="firebase-accounts-status" class="text-xs text-muted"
      style="margin-bottom:12px">Loading Firebase accounts…</div>
    <div style="background:var(--surface);border:1px solid var(--border);
      border-radius:var(--radius-card);overflow-x:auto">
      <table class="admin-table" style="min-width:900px">
        <thead>
          <tr>
            <th>Account</th>
            <th>UID</th>
            <th>Role</th>
            <th>Status</th>
            <th>Last sign-in</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody id="firebase-accounts-body">
          <tr><td colspan="6">Loading…</td></tr>
        </tbody>
      </table>
    </div>
  `;

  const status = mount.querySelector('#firebase-accounts-status');
  const body = mount.querySelector('#firebase-accounts-body');
  const search = mount.querySelector('#firebase-account-search');
  const refresh = mount.querySelector('#firebase-account-refresh');

  let accounts = [];
  let currentUid = null;

  function renderRows() {
    const query = (search.value || '').trim().toLowerCase();

    const filtered = accounts.filter(account =>
      [account.email, account.displayName, account.uid]
        .some(value => (value || '').toLowerCase().includes(query))
    );

    if (!filtered.length) {
      body.innerHTML = `
        <tr><td colspan="6" style="padding:20px">
          No matching Firebase accounts found.
        </td></tr>`;
      return;
    }

    body.innerHTML = filtered.map(account => {
      const isSelf = account.uid === currentUid;
      const role = ['user', 'admin', 'super-admin'].includes(account.role)
        ? account.role
        : 'user';

      const lastSignIn = account.lastSignInTime
        ? new Date(account.lastSignInTime).toLocaleString()
        : 'Never';

      return `
        <tr>
          <td>
            <div style="font-weight:700">
              ${escHtml(account.displayName || 'Unnamed user')}
            </div>
            <div class="text-xs text-muted">
              ${escHtml(account.email || 'No email')}
            </div>
          </td>
          <td>
            <code style="font-size:11px">${escHtml(account.uid)}</code>
          </td>
          <td>
            <span class="role-pill ${
              role === 'super-admin' ? 'superadmin' :
              role === 'admin' ? 'admin' : ''
            }">${escHtml(role)}</span>
          </td>
          <td>
            <span class="badge ${
              account.disabled ? 'badge-neutral' : 'badge-green'
            }">${account.disabled ? 'Disabled' : 'Enabled'}</span>
          </td>
          <td style="font-size:12px">${escHtml(lastSignIn)}</td>
          <td>
            <div style="display:flex;flex-direction:column;gap:6px;
              min-width:150px">
              <button class="btn btn-ghost firebase-toggle-account"
                data-uid="${escHtml(account.uid)}"
                data-disabled="${account.disabled ? 'true' : 'false'}"
                ${isSelf ? 'disabled' : ''}>
                ${account.disabled ? 'Re-enable account' : 'Disable account'}
              </button>
            </div>
          </td>
        </tr>`;
    }).join('');

    body.querySelectorAll('.firebase-toggle-account').forEach(button => {
      button.addEventListener('click', async () => {
        const uid = button.dataset.uid;
        const currentlyDisabled = button.dataset.disabled === 'true';
        const nextDisabled = !currentlyDisabled;

        const confirmed = window.confirm(
          nextDisabled
            ? 'Disable this Firebase account? The account will not be deleted.'
            : 'Re-enable this Firebase account?'
        );

        if (!confirmed) return;

        button.disabled = true;

        try {
          const { auth } = await getFirebaseAuthModules();
          const { getFunctions, httpsCallable } = await import(
            'https://www.gstatic.com/firebasejs/11.10.0/firebase-functions.js'
          );

          const functions = getFunctions(auth.app, 'asia-south1');
          const setUserDisabled = httpsCallable(
            functions, 'setUserDisabled'
          );

          await setUserDisabled({ uid, disabled: nextDisabled });

          toast(
            nextDisabled ? 'Account disabled.' : 'Account re-enabled.',
            'success'
          );

          await loadAccounts();
        } catch (error) {
          console.error('Could not update Firebase account:', error);
          toast(
            error?.message || 'Could not update account status.',
            'error'
          );
        } finally {
          button.disabled = false;
        }
      });
    });
  }

  // Create a new staff account. A super-admin needs a second, explicit confirmation.
  async function createStaff(confirmSuperAdmin) {
    const displayName = mount.querySelector('#new-staff-name').value.trim();
    const email = mount.querySelector('#new-staff-email').value.trim();
    const role = mount.querySelector('#new-staff-role').value;
    const button = mount.querySelector('#new-staff-create');
    button.disabled = true;
    try {
      const { auth, sendPasswordResetEmail } = await getFirebaseAuthModules();
      const { getFunctions, httpsCallable } = await import(
        'https://www.gstatic.com/firebasejs/11.10.0/firebase-functions.js'
      );
      const createStaffAccount = httpsCallable(getFunctions(auth.app, 'asia-south1'), 'createStaffAccount');
      const result = await createStaffAccount({ displayName, email, role, confirmSuperAdmin });

      // Firebase's own "set your password" email; no email service needed.
      let mailed = true;
      try { await sendPasswordResetEmail(auth, result.data.email); } catch (e) { mailed = false; console.error(e); }

      toast(mailed
        ? `${role === 'super-admin' ? 'Super-admin' : 'Admin'} account created. A set-password email was sent to ${result.data.email}.`
        : `Account created, but the set-password email could not be sent. Ask them to use "Forgot password" on the sign-in page.`,
        mailed ? 'success' : 'error');
      mount.querySelector('#new-staff-name').value = '';
      mount.querySelector('#new-staff-email').value = '';
      mount.querySelector('#new-staff-role').value = 'admin';
      await loadAccounts();
    } catch (error) {
      console.error('Could not create staff account:', error);
      toast(error?.message || 'Could not create the account.', 'error');
    } finally {
      button.disabled = false;
    }
  }

  mount.querySelector('#new-staff-create').addEventListener('click', () => {
    const displayName = mount.querySelector('#new-staff-name').value.trim();
    const email = mount.querySelector('#new-staff-email').value.trim();
    const role = mount.querySelector('#new-staff-role').value;
    if (displayName.length < 2) { toast('Enter the person\'s full name.', 'error'); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { toast('Enter a valid email address.', 'error'); return; }

    if (role !== 'super-admin') { createStaff(false); return; }

    showModal({
      title: 'Create a super-admin?',
      body: `
        <div style="line-height:1.5">
          <b>${escHtml(displayName)}</b> (${escHtml(email)}) will get <b>full control</b> of HireTrainers:
          creating admins and super-admins, disabling accounts, granting coins and refunds.
        </div>
        <div style="margin-top:10px;line-height:1.5">
          This cannot be changed into a normal account later; it can only be disabled.
          Only continue if you are sure.
        </div>`,
      actions: [
        { id: 'create-sa', label: 'Yes, create super-admin', cls: 'btn-danger', fn: () => { createStaff(true); } },
        { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
      ]
    });
  });

  async function loadAccounts() {
    status.textContent = 'Loading real Firebase accounts…';
    refresh.disabled = true;

    try {
      const { auth } = await getFirebaseAuthModules();
      const { getFunctions, httpsCallable } = await import(
        'https://www.gstatic.com/firebasejs/11.10.0/firebase-functions.js'
      );

      if (!auth.currentUser) {
        throw new Error('Please sign in again.');
      }

      currentUid = auth.currentUser.uid;

      // Refresh the caller's token so newly assigned claims are checked.
      const token = await auth.currentUser.getIdTokenResult(true);

      if (token.claims.role !== 'super-admin') {
        throw new Error(
          'This account is not a Firebase super-admin. ' +
          'Sign in with the account that has the super-admin claim.'
        );
      }

      const functions = getFunctions(auth.app, 'asia-south1');
      const listAuthUsers = httpsCallable(functions, 'listAuthUsers');
      const response = await listAuthUsers({});

      accounts = response.data.users || [];
      status.textContent = `${accounts.length} Firebase account(s) loaded.`;
      renderRows();
    } catch (error) {
      console.error('Could not load Firebase accounts:', error);
      status.textContent =
        error?.message || 'Could not load accounts. Check deployment and permissions.';
      body.innerHTML = `
        <tr><td colspan="6" style="padding:20px;color:var(--danger)">
          Firebase account list could not be loaded.
        </td></tr>`;
    } finally {
      refresh.disabled = false;
    }
  }

  search.addEventListener('input', renderRows);
  refresh.addEventListener('click', loadAccounts);

  await loadAccounts();
}


// 7. Super-Admin Coins: grant coins to a user by handle with an amount (1-10000) and a reason.
// This is the ONLY place coins appear for the super-admin.
function renderSuperAdminCoinsView(mount) {
  // Owner decision (20 Dec 2026): coins are granted on the server, found by the person's email.
  let requestId = null;   // the same grant keeps its ID until it succeeds, so a retry never pays twice
  mount.innerHTML = `
  <div class="list-pane-title" style="margin-bottom:8px">Grant Coins</div>
  <div class="text-xs text-muted" style="margin-bottom:16px">Grant coins to a user by their email, with an amount (1–10000) and a reason. The user is told in the bell.</div>

  <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-card);padding:20px;max-width:460px;margin-bottom:24px">
    <div style="display:flex;flex-direction:column;gap:12px">
      <div>
        <label class="auth-label">User email</label>
        <input class="input" id="grant-by-email-inp" type="email" placeholder="e.g. priya@example.com">
      </div>
      <div>
        <label class="auth-label">Amount (1 - 10000)</label>
        <input class="input" type="number" id="grant-by-amount-inp" min="1" max="10000" value="10">
      </div>
      <div>
        <label class="auth-label">Reason *</label>
        <input class="input" id="grant-by-reason-inp" maxlength="200" placeholder="e.g. Community promotion award">
      </div>
      <button class="btn btn-primary" id="do-grant-by-email-btn">Grant coins</button>
    </div>
  </div>`;

  ['grant-by-email-inp', 'grant-by-amount-inp', 'grant-by-reason-inp'].forEach(id =>
    document.getElementById(id)?.addEventListener('input', () => { requestId = null; }));

  document.getElementById('do-grant-by-email-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const email = document.getElementById('grant-by-email-inp')?.value.trim();
    const amount = parseInt(document.getElementById('grant-by-amount-inp')?.value, 10);
    const reason = document.getElementById('grant-by-reason-inp')?.value.trim();
    if (!email) { toast('User email is required', 'error'); return; }
    if (isNaN(amount) || amount < 1 || amount > 10000) { toast('Amount must be between 1 and 10000', 'error'); return; }
    if (!reason) { toast('Reason is required', 'error'); return; }
    if (!requestId) requestId = newRequestId();
    btn.disabled = true;
    const res = await API.grantCoinsByEmail(email, amount, reason, requestId);
    btn.disabled = false;
    if (!res.ok) { toast(res.error, 'error'); return; }
    requestId = null;
    toast(`Granted ${amount} coins to ${email}. Their balance is now ${res.coins}.`, 'success');
    document.getElementById('grant-by-email-inp').value = '';
    document.getElementById('grant-by-reason-inp').value = '';
  });
}

// 8. Super-Admin Profile (pinned at bottom of rail): email, role, sign out. Nothing else.
function renderSuperAdminProfileView(mount) {
  const user = me();

  mount.innerHTML = `
  <div style="max-width:440px">
    <div class="list-pane-title" style="margin-bottom:16px">Staff Profile</div>
    <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-card);padding:24px;margin-bottom:20px;box-shadow:var(--shadow)">
      <div style="font-size:16px;font-weight:700;margin-bottom:6px">${escHtml(user.email)}</div>
      <div style="display:flex;align-items:center;gap:8px">
        <span class="role-pill superadmin">${user.role}</span>
        <span class="text-xs text-muted">Handle: ${escHtml(user.handle)}</span>
      </div>
    </div>
    <button class="btn btn-ghost w-full" id="superadmin-profile-signout">Sign out</button>
  </div>`;

  document.getElementById('superadmin-profile-signout')?.addEventListener('click', doSignOut);
}

// ═══════════════════════════════════════════════════════════════════════════════
// PROFILE SCREEN FOR ALL THREE ROLES (USER, ADMIN, SUPER-ADMIN)
// ═══════════════════════════════════════════════════════════════════════════════
function maskPhone(phone) {
  if (!phone) return 'Not provided';
  const digits = String(phone).replace(/\D/g, '');
  const clean = (digits.length === 12 && digits.startsWith('91')) ? digits.slice(2) : digits;
  if (clean.length === 10) {
    return `+91 ${clean.slice(0, 2)}XXXXXX${clean.slice(8)}`;
  }
  return phone;
}

function renderProfileView(main) {
  const user = me();
  if (!user) { render(); return; }

  const isSA = isSuperAdmin(user);
  const initials = (user.displayName || 'HT').split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase();
  // Owner decision: staff have no wallet, coins, KYC, enrolments, referral or account deletion,
  // so in the app their Me and Profile pages are one page.
  const staffMode = isStaff(user);

  if (isSA && !superAdminInApp) {
    main.innerHTML = `
      <div class="profile-view-wrap">
        <div style="display:flex; align-items:center; gap:8px; margin-bottom:16px;">
          <button class="chat-inline-back-btn" id="profile-back-btn" aria-label="Back" title="Back">
            ${ICONS.back}
          </button>
          <div class="list-pane-title" style="margin-bottom:0;">Staff Profile</div>
        </div>

        <div class="profile-card">
          <div class="profile-avatar-row">
            <div class="profile-avatar-large">
              ${user.photo ? `<img src="${escHtml(user.photo)}" alt="Avatar">` : initials}
            </div>
            <div>
              <div style="font-size:18px; font-weight:800; color:var(--text);">${escHtml(user.displayName)}</div>
              <div style="font-size:13px; color:var(--muted); margin-top:2px;">${escHtml(user.email)}</div>
              <div style="margin-top:6px;">
                <span class="role-pill superadmin">Super-admin</span>
              </div>
            </div>
          </div>
          <div style="font-size:13px; color:var(--muted); line-height:1.5; border-top:1px solid var(--border); padding-top:12px;">
            Staff accounts are verified by the owner team.
          </div>
        </div>

        <div class="profile-card" style="display:flex; flex-direction:column; gap:10px;">
          <button class="btn btn-ghost w-full" id="profile-sa-theme-btn" style="display:flex; align-items:center; justify-content:center; gap:8px;">
            ${currentTheme === 'dark' ? ICONS.sun : ICONS.moon}
            <span>Switch Theme (${currentTheme === 'dark' ? 'Light mode' : 'Dark mode'})</span>
          </button>
          <button class="btn btn-ghost w-full" id="profile-sa-signout-btn" style="color:#EF4444; display:flex; align-items:center; justify-content:center; gap:8px;">
            ${ICONS.back}
            <span>Sign Out</span>
          </button>
        </div>
      </div>
    `;

    document.getElementById('profile-back-btn')?.addEventListener('click', () => {
      staffSubTab = 'me';
      navigateTo('#/me');
    });
    document.getElementById('profile-sa-theme-btn')?.addEventListener('click', toggleTheme);
    document.getElementById('profile-sa-signout-btn')?.addEventListener('click', doSignOut);
    return;
  }

  // Normal User or Admin
  const userIsAdmin = isAdmin(user);
  const enrolCount = (STATE.trainings || []).filter(t => isEnrolled(t.id, user.id)).length;
  const kycStatus = user.kycStatus || (user.kycVerified ? 'Verified' : 'Not verified');
  const kycStatusCls = kycStatus === 'Verified' ? 'verified' : kycStatus === 'Pending' ? 'pending' : kycStatus === 'Failed' ? 'failed' : 'not-verified';

  let isEditing = false;

  function renderContent() {
    main.innerHTML = `
      <div class="profile-view-wrap">
        <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:16px;">
          <div style="display:flex; align-items:center; gap:8px;">
            ${staffMode ? '' : `<button class="chat-inline-back-btn" id="profile-back-btn" aria-label="Back" title="Back">
              ${ICONS.back}
            </button>`}
            <div class="list-pane-title" style="margin-bottom:0;">${staffMode ? 'My account' : 'Profile'}</div>
          </div>
          ${!isEditing ? `
            <button class="btn btn-sm btn-ghost" id="profile-edit-btn" style="font-size:clamp(11.5px, 2vw, 12px); font-weight:700; padding:clamp(4px, 1vw, 6px) clamp(8px, 2vw, 12px);">Edit Profile</button>
          ` : ''}
        </div>

        ${!staffMode ? renderReferAndEarnCard(user) : ''}

        ${isEditing ? `
          <!-- Edit Profile Form Card -->
          <div class="profile-card">
            <div style="font-size:15px; font-weight:800; color:var(--text); margin-bottom:14px;">Edit Profile Information</div>
            
            <div style="margin-bottom:14px;">
              <label style="display:block; font-size:12px; font-weight:700; color:var(--muted); margin-bottom:4px;">Full Name (2-60 chars)</label>
              <input type="text" id="edit-profile-name" class="input" value="${escHtml(user.displayName)}" maxlength="60" style="width:100%; box-sizing:border-box;">
              <div id="edit-name-err" style="color:#EF4444; font-size:11px; margin-top:4px; display:none;"></div>
            </div>

            <div style="margin-bottom:14px;">
              <label style="display:block; font-size:12px; font-weight:700; color:var(--muted); margin-bottom:4px;">Mobile Phone (10 digits Indian)</label>
              <input type="text" id="edit-profile-phone" class="input" value="${escHtml(user.phone || '')}" placeholder="e.g. 9876543210" maxlength="14" style="width:100%; box-sizing:border-box;">
              <div id="edit-phone-err" style="color:#EF4444; font-size:11px; margin-top:4px; display:none;"></div>
            </div>

            <div style="margin-bottom:18px;">
              <label style="display:block; font-size:12px; font-weight:700; color:var(--muted); margin-bottom:4px;">Avatar Image URL (optional)</label>
              <input type="url" id="edit-profile-photo" class="input" value="${escHtml(user.photo || '')}" placeholder="https://..." style="width:100%; box-sizing:border-box;">
            </div>

            <div style="display:flex; gap:10px;">
              <button class="btn btn-primary" id="save-profile-btn" style="flex:1;">Save changes</button>
              <button class="btn btn-ghost" id="cancel-edit-profile-btn" style="flex:1;">Cancel</button>
            </div>
          </div>
        ` : `
          <!-- Normal View Cards -->
          <div class="profile-card">
            <div class="profile-avatar-row">
              <div class="profile-avatar-large">
                ${user.photo ? `<img src="${escHtml(user.photo)}" alt="Avatar">` : initials}
              </div>
              <div style="flex:1; min-width:0;">
                <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                  <span style="font-size:18px; font-weight:800; color:var(--text);">${escHtml(user.displayName)}${verifiedTick(user)}</span>
                  ${isSA ? `<span class="role-pill superadmin">Super-admin</span>` : userIsAdmin ? `<span class="role-pill admin">Admin</span>` : `<span class="role-pill user">User</span>`}
                </div>
                <div style="font-size:13px; color:var(--muted); margin-top:2px;">${escHtml(user.email)}</div>
                <div style="font-size:12px; color:var(--text); margin-top:4px; font-weight:600;">Phone: ${escHtml(maskPhone(user.phone))}</div>

                ${isSA ? `
                  <button class="btn btn-sm btn-ghost" id="profile-console-btn" style="margin-top:10px; font-size:clamp(11.5px, 2vw, 12.5px); color:var(--primary); padding:clamp(4px, 1vw, 6px) clamp(8px, 2vw, 12px); display:inline-flex; align-items:center; gap:6px;">
                    ${ICONS.shield}
                    <span>Open super-admin console</span>
                  </button>
                ` : ''}
                ${userIsAdmin ? `
                  <button class="btn btn-sm btn-ghost" id="profile-staff-btn" style="margin-top:10px; font-size:clamp(11.5px, 2vw, 12.5px); color:var(--primary); padding:clamp(4px, 1vw, 6px) clamp(8px, 2vw, 12px); display:inline-flex; align-items:center; gap:6px;">
                    ${ICONS.shield}
                    <span>Staff Moderation & Tools</span>
                  </button>
                ` : ''}
              </div>
            </div>
          </div>

          ${staffMode ? `
          <div class="profile-card" style="font-size:13px; color:var(--muted); line-height:1.5;">
            Staff accounts post jobs for free and do not need KYC. Applying for jobs, joining or requesting trainings, and the drive are for users only.
          </div>
          ` : `
          <!-- KYC Status Card -->
          <div class="profile-card" style="display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap;">
            <div>
              <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">Verified badge (optional)</div>
              <div style="margin-top:4px;">
                <span class="badge-kyc-status ${kycStatusCls}">${kycStatus === 'Verified' ? `${verifiedTick()} Verified` : escHtml(kycStatus)}</span>
              </div>
              <div style="font-size:11.5px; color:var(--muted); margin-top:4px; line-height:1.4;">Verifying is optional. It adds a verified tick next to your name and does not change what you can do.</div>
            </div>
            ${kycStatus === 'Not verified' ? `
              <button class="btn btn-sm btn-primary" id="profile-verify-kyc-btn" style="padding:clamp(5px, 1.2vw, 7px) clamp(10px, 2.5vw, 14px); font-size:clamp(11.5px, 2vw, 12.5px);">Get verified</button>
            ` : ''}
          </div>

          <!-- Coins Balance Card -->
          <div class="profile-card" style="display:flex; align-items:center; justify-content:space-between; gap:12px;">
            <div>
              <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">Wallet Balance</div>
              <div style="font-size:22px; font-weight:800; color:var(--text); display:flex; align-items:center; gap:6px; margin-top:2px;">
                ${ICONS.coin}
                <span>${user.coins || 0} Coins</span>
              </div>
            </div>
            <button class="btn btn-sm btn-primary" id="profile-buy-coins-btn" style="padding:clamp(5px, 1.2vw, 7px) clamp(10px, 2.5vw, 14px); font-size:clamp(11.5px, 2vw, 12.5px);">Buy coins</button>
          </div>

          <!-- My Enrolments Card -->
          <div class="profile-card" style="display:flex; align-items:center; justify-content:space-between; gap:12px;">
            <div>
              <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase;">My Enrolments</div>
              <div style="font-size:16px; font-weight:800; color:var(--text); margin-top:2px;">
                ${enrolCount} course${enrolCount === 1 ? '' : 's'} enrolled
              </div>
            </div>
            <button class="btn btn-sm btn-ghost" id="profile-view-learning-btn" style="padding:clamp(5px, 1.2vw, 7px) clamp(10px, 2.5vw, 14px); font-size:clamp(11.5px, 2vw, 12.5px);">View Learning</button>
          </div>

          `}

          <!-- Settings & Actions Card -->
          <div class="profile-card" style="display:flex; flex-direction:column; gap:10px;">
            ${staffMode ? `<button class="btn btn-ghost w-full" id="profile-blocked-btn" style="display:flex; align-items:center; justify-content:center; gap:8px;">${ICONS.shield}<span>Blocked and muted people</span></button>` : ''}
            <button class="btn btn-ghost w-full" id="profile-theme-toggle-btn" style="display:flex; align-items:center; justify-content:center; gap:8px;">
              ${currentTheme === 'dark' ? ICONS.sun : ICONS.moon}
              <span>Switch Theme (${currentTheme === 'dark' ? 'Light mode' : 'Dark mode'})</span>
            </button>
            <button class="btn btn-ghost w-full" id="profile-signout-btn" style="color:var(--text); display:flex; align-items:center; justify-content:center; gap:8px;">
              ${ICONS.back}
              <span>Sign Out</span>
            </button>
          </div>

          <!-- Danger Zone Card -->
          ${staffMode ? '' : `<div class="danger-zone-card">
            <div style="font-size:14px; font-weight:800; color:#EF4444; margin-bottom:4px;">Danger Zone</div>
            <div style="font-size:12px; color:var(--muted); margin-bottom:12px; line-height:1.4;">
              Delete your account. It is locked at once and deleted after 7 days; sign in before then to keep it.
            </div>
            <button class="btn btn-danger" id="profile-delete-acct-btn" style="font-size:clamp(12px, 2vw, 13px); padding:clamp(6px, 1.5vw, 8px) clamp(12px, 2.5vw, 16px);">Delete account</button>
          </div>`}
        `}
      </div>
    `;

    // Attach listeners
    document.getElementById('profile-back-btn')?.addEventListener('click', () => {
      currentView = 'me';
      navigateTo('#/me');
    });

    bindReferCardEvents(user);

    document.getElementById('profile-edit-btn')?.addEventListener('click', () => {
      isEditing = true;
      renderContent();
    });

    document.getElementById('cancel-edit-profile-btn')?.addEventListener('click', () => {
      isEditing = false;
      renderContent();
    });

    document.getElementById('save-profile-btn')?.addEventListener('click', async () => {
      const nameInp = document.getElementById('edit-profile-name');
      const phoneInp = document.getElementById('edit-profile-phone');
      const photoInp = document.getElementById('edit-profile-photo');
      const nameErr = document.getElementById('edit-name-err');
      const phoneErr = document.getElementById('edit-phone-err');

      if (nameErr) nameErr.style.display = 'none';
      if (phoneErr) phoneErr.style.display = 'none';

      const cleanName = (nameInp?.value || '').trim();
      const phoneVal = (phoneInp?.value || '').replace(/\D/g, '');
      const cleanPhone = (phoneVal.length === 12 && phoneVal.startsWith('91')) ? phoneVal.slice(2) : phoneVal;
      const cleanPhoto = (photoInp?.value || '').trim();

      let hasErr = false;
      if (cleanName.length < 2 || cleanName.length > 60) {
        if (nameErr) {
          nameErr.textContent = 'Name must be between 2 and 60 characters.';
          nameErr.style.display = 'block';
        }
        hasErr = true;
      }

      if ((!isStaff(user) || user.phone || cleanPhone) && !/^[6-9]\d{9}$/.test(cleanPhone)) {
        if (phoneErr) {
          phoneErr.textContent = 'Please enter a valid 10-digit Indian mobile number (starts with 6-9).';
          phoneErr.style.display = 'block';
        }
        hasErr = true;
      }

      if (cleanPhoto && !/^https:\/\//i.test(cleanPhoto)) {
        toast('Use an HTTPS image URL for your profile photo.', 'error');
        return;
      }

      if (hasErr) return;

      const saveBtn = document.getElementById('save-profile-btn');
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving...';
      }

      const res = await API.updateProfile(user.id, {
        displayName: cleanName,
        phone: cleanPhone || undefined,
        photo: cleanPhoto || null
      });

      if (res && res.ok) {
        user.displayName = res.user.displayName;
        user.phone = res.user.phone;
        user.photo = res.user.photo;
        const stateUser = (STATE.users || []).find(u => u.id === user.id);
        if (stateUser) {
          stateUser.displayName = res.user.displayName;
          stateUser.phone = res.user.phone;
          stateUser.photo = res.user.photo;
        }
        saveState();
        toast('Profile updated successfully', 'success');
        isEditing = false;
        renderContent();
      } else {
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.textContent = 'Save changes';
        }
        if (nameErr) {
          nameErr.textContent = res?.error || 'Failed to update profile.';
          nameErr.style.display = 'block';
        }
      }
    });

    document.getElementById('profile-console-btn')?.addEventListener('click', () => {
      superAdminInApp = false;
      staffSubTab = 'overview';
      navigateTo('#/overview');
    });

    document.getElementById('profile-staff-btn')?.addEventListener('click', () => {
      currentView = 'staff';
      navigateTo('#/staff');
    });

    document.getElementById('profile-verify-kyc-btn')?.addEventListener('click', () => {
      showKycEnrollSheet();
    });

    document.getElementById('profile-buy-coins-btn')?.addEventListener('click', showBuyCoinsModal);

    document.getElementById('profile-view-learning-btn')?.addEventListener('click', () => {
      currentView = 'learning';
      navigateTo('#/learning');
    });

    document.getElementById('profile-blocked-btn')?.addEventListener('click', showBlockListModal);
    document.getElementById('profile-theme-toggle-btn')?.addEventListener('click', toggleTheme);

    document.getElementById('profile-signout-btn')?.addEventListener('click', doSignOut);

    document.getElementById('profile-delete-acct-btn')?.addEventListener('click', () => {
      showModal({
        title: 'Delete account',
        body: `
          <div class="delete-acct-info">
            <p>Your account is locked now and <strong>deleted for good after 7 days</strong>. Sign in during those 7 days if you change your mind.</p>
            <ul>
              <li>Jobs you posted are removed, and their applicants are told.</li>
              <li>Your applications are withdrawn, and your name and resume are taken off them.</li>
              <li>Your resume drive, coins, notifications and My Learning are deleted.</li>
              <li>Your chats become read-only and are deleted 5 days later.</li>
              <li>If you sign up again later, you start a new account.</li>
            </ul>
            <label class="auth-label" for="delete-acct-confirm">Type DELETE to confirm</label>
            <input class="input" id="delete-acct-confirm" autocomplete="off" autocapitalize="characters" style="width:100%;box-sizing:border-box;">
          </div>`,
        actions: [
          {
            id: 'confirm_del_acct',
            label: 'Delete my account',
            cls: 'btn-danger',
            fn: async () => {
              const typed = (document.getElementById('delete-acct-confirm')?.value || '').trim();
              if (typed !== 'DELETE') { toast('Type DELETE in capital letters to confirm.', 'error'); return false; }
              const res = await API.requestAccountDeletion(typed);
              if (!res.ok) { toast(res.error, 'error'); return false; }
              toast(`Your account will be deleted on ${new Date(res.deleteAfter).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}. Sign in before then to keep it.`, 'info');
              await doSignOut();
            }
          },
          { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
        ]
      });
    });
  }

  renderContent();
}

// ═══════════════════════════════════════════════════════════════════════════════
// KYC SCREEN (MOCK IDENTITY VERIFICATION)
// ═══════════════════════════════════════════════════════════════════════════════
function renderKycView(main) {
  const user = me();

  main.innerHTML = `
  <div style="flex:1;padding:24px;max-width:500px;overflow-y:auto">
    <div class="list-pane-title" style="margin-bottom:12px">Identity Verification</div>
    <div class="auth-info" style="margin-bottom:20px">
      Identity verification is optional for posting jobs and applying with a resume.
    </div>

    <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-card);padding:20px;display:flex;flex-direction:column;gap:14px">
      <div>
        <label class="auth-label">Full legal name</label>
        <input class="input" id="kyc-name" value="${escHtml(user.displayName)}">
      </div>
      <div>
        <label class="auth-label">Phone number</label>
        <input class="input" id="kyc-phone" placeholder="+91 98765 43210">
      </div>
      <div>
        <label class="auth-label">Government ID Number</label>
        <input class="input" id="kyc-id" placeholder="XXXX-XXXX-XXXX">
      </div>
      <button class="btn btn-primary" id="kyc-submit-btn" style="margin-top:6px">Complete verification</button>
    </div>
  </div>`;

  document.getElementById('kyc-submit-btn')?.addEventListener('click', async () => {
    const btn = document.getElementById('kyc-submit-btn');
    setLoading(btn, true, 'Complete verification');
    if (window.API) {
      const res = await API.verifyKyc(user.id, { docType: document.getElementById('kyc-id')?.value || 'Aadhaar' });
      if (res.ok) {
        user.verified = true;
        user.kycVerified = true;
      }
    } else {
      await fakeDelay(500);
      user.verified = true;
      user.kycVerified = true;
    }
    setLoading(btn, false, 'Complete verification');
    toast('Account verified successfully!', 'success');
    currentView = 'groups';
    render();
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// BOOTSTRAP
// ═══════════════════════════════════════════════════════════════════════════════
document.addEventListener('DOMContentLoaded', async () => {
  initTheme();
  loadState();
  if (window.API) await syncStateFromApi();
  if (window.location.hash) {
    handleHashRoute();
  } else {
    render();
  }
});


// ═══════════════════════════════════════════════════════════════════════════════
// FEATURE MODULES: TRAININGS, MY LEARNING, JOBS SEGMENTS, ME, ENROLL FLOW
// ═══════════════════════════════════════════════════════════════════════════════

// ── 1. JOBS CONTAINER (Browse | Applied | Posted) ────────────────────────────
function renderJobsContainerView(main) {
  if (typeof stopDmInbox === 'function') stopDmInbox();
  const user = me();
  // Staff never apply, so they have no "Applied" tab.
  if (isStaff(user) && jobsSegment === 'applied') jobsSegment = 'dms';
  const unreadMsgCount = (STATE.applications || [])
    .filter(a => {
      const job = (STATE.jobs || []).find(j => j.id === a.jobId);
      return job && job.posterId === user.id && isNewApplication(a, user);
    }).length;
  const appliedCount = (STATE.applications || [])
    .filter(a => a.applicantId === user.id).length;

  main.innerHTML = `
    <div style="flex:1; display:flex; flex-direction:column; min-width:0; height:100%; overflow:hidden;">
      <div class="jobs-segmented-wrap">
        <div class="jobs-segmented-nav" role="tablist">
          <button class="jobs-segment-btn ${jobsSegment === 'dms' ? 'active' : ''}" data-segment="dms" role="tab" aria-selected="${jobsSegment === 'dms'}">
            DMs
          </button>
          ${!isStaff(user) ? `<button class="jobs-segment-btn ${jobsSegment === 'applied' ? 'active' : ''}" data-segment="applied" role="tab" aria-selected="${jobsSegment === 'applied'}">
            Applied ${appliedCount > 0 ? `<span class="jobs-segment-badge">${appliedCount}</span>` : ''}
          </button>` : ''}
          <button class="jobs-segment-btn ${jobsSegment === 'posted' ? 'active' : ''}" data-segment="posted" role="tab" aria-selected="${jobsSegment === 'posted'}">
            Posted ${unreadMsgCount > 0 ? `<span class="jobs-segment-badge">${unreadMsgCount}</span>` : ''}
          </button>
        </div>
      </div>
      <div id="jobs-segment-mount" style="flex:1; display:flex; min-height:0; overflow:hidden;"></div>
    </div>
  `;

  const mount = document.getElementById('jobs-segment-mount');
  if (jobsSegment !== 'dms') {
    Promise.all([ensureApplications(), jobsSegment === 'posted' ? ensureMyJobs() : false]).then(([a, j]) => {
      if ((a || j) && currentView === 'jobs' && main.isConnected) redrawKeepingFocus(() => render());
    });
  }
  if (jobsSegment === 'dms') renderDmsInbox(mount);
  else if (jobsSegment === 'applied') renderMyApplicationsView(mount);
  else if (jobsSegment === 'posted') renderMyPostingsView(mount);

  main.querySelectorAll('.jobs-segment-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      jobsSegment = btn.dataset.segment;
      selectedJobId = null;
      selectedAppId = null;
      selectedPostingId = null;
      navigateTo('#/jobs/' + jobsSegment);
    });
  });
}

// ── 2. TRAININGS DISPATCHER ──────────────────────────────────────────────────
function renderTrainingsOrDetailView(main) {
  if (selectedTrainingId) {
    renderTrainingDescriptionView(main, selectedTrainingId);
  } else {
    renderTrainingsView(main);
  }
}

// ── 3. TRAININGS TAB (GRID, FILTERS, SEARCH, SKELETON) ────────────────────────
function renderTrainingsView(main) {
  const user = me();
  const userIsStaff = isAdmin(user) || isSuperAdmin(user);

  let allTrainings = (STATE.trainings || []).filter(t => {
    if (userIsStaff) return true; // staff sees published and hidden
    return t.status === 'published';
  });

  // Filter chips
  if (trainingsFilter === 'upcoming') {
    const now = Date.now();
    allTrainings = allTrainings.filter(t => {
      const next = getNextUpcomingSession(t);
      return next && (next.endAt || next.startAt + 2 * 3600000) > now;
    });
  } else if (trainingsFilter === 'free') {
    allTrainings = allTrainings.filter(t => t.priceInr === 0);
  } else if (trainingsFilter === 'enrolled') {
    allTrainings = allTrainings.filter(t => isEnrolled(t.id, user.id));
  }

  // Search
  if (trainingsSearch.trim()) {
    const q = trainingsSearch.trim().toLowerCase();
    allTrainings = allTrainings.filter(t => {
      const matchTitle = (t.title || '').toLowerCase().includes(q);
      const matchTrainer = (t.trainer?.name || '').toLowerCase().includes(q);
      const matchSkills = (t.trainer?.skills || []).some(s => s.toLowerCase().includes(q));
      return matchTitle || matchTrainer || matchSkills;
    });
  }

  main.innerHTML = `
    <div class="trainings-container">
      <!-- Top controls bar -->
      <div class="trainings-top-bar">
        <div class="trainings-search-wrap">
          ${ICONS.search}
          <input type="text" class="trainings-search-input" id="trainings-search-inp" value="${escHtml(trainingsSearch)}" placeholder="Search by title, trainer or skill...">
        </div>

        <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
          <div class="trainings-filter-chips" role="tablist">
            <button class="training-filter-chip ${trainingsFilter === 'all' ? 'active' : ''}" data-filter="all">All</button>
            <button class="training-filter-chip ${trainingsFilter === 'upcoming' ? 'active' : ''}" data-filter="upcoming">Upcoming</button>
            <button class="training-filter-chip ${trainingsFilter === 'free' ? 'active' : ''}" data-filter="free">Free</button>
            <button class="training-filter-chip ${trainingsFilter === 'enrolled' ? 'active' : ''}" data-filter="enrolled">Enrolled</button>
          </div>

          ${userIsStaff ? `
            <button class="btn btn-sm btn-ghost" id="btn-training-requests">Requests</button>
          ` : `
            <button class="btn btn-sm btn-ghost" id="btn-my-training-requests">My requests</button>
            <button class="btn btn-sm btn-primary" id="btn-request-training">Request a training</button>
          `}
          ${userIsStaff ? `
            <button class="btn btn-sm btn-primary" id="btn-create-training" style="display:inline-flex; align-items:center; gap:6px; min-height:clamp(30px, 4.5vw, 36px); padding:clamp(5px, 1.2vw, 7px) clamp(10px, 2.5vw, 14px); font-size:clamp(12px, 2vw, 13px);">
              ${ICONS.plus}
              <span>New training</span>
            </button>
          ` : ''}
        </div>
      </div>

      <!-- Training Cards Mount -->
      <div id="trainings-grid-mount"></div>
    </div>
  `;

  // Attach search event
  const searchInp = document.getElementById('trainings-search-inp');
  searchInp?.addEventListener('input', e => {
    trainingsSearch = e.target.value;
    renderTrainingsCardsOnly();
  });

  // Attach filter events
  main.querySelectorAll('.training-filter-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      trainingsFilter = btn.dataset.filter;
      main.querySelectorAll('.training-filter-chip').forEach(b => b.classList.toggle('active', b === btn));
      renderTrainingsCardsOnly();
    });
  });

  document.getElementById('btn-training-requests')?.addEventListener('click', showStaffTrainingRequests);
  document.getElementById('btn-my-training-requests')?.addEventListener('click', showMyTrainingRequests);
  document.getElementById('btn-request-training')?.addEventListener('click', showTrainingRequestForm);

  // Create training button
  document.getElementById('btn-create-training')?.addEventListener('click', () => {
    editingTrainingId = null;
    approvingTrainingRequest = null;
    currentView = 'post_training';
    if (isSuperAdmin(user)) staffSubTab = 'post_training';
    render();
  });

  activeRefreshTrainingsGrid = renderTrainingsCardsOnly;

  function renderTrainingsCardsOnly() {
    const mount = document.getElementById('trainings-grid-mount');
    if (!mount) return;

    let list = (STATE.trainings || []).filter(t => {
      if (userIsStaff) return true; // staff sees published, draft, and hidden
      return t.status === 'published';
    });

    if (trainingsFilter === 'upcoming') {
      const now = Date.now();
      list = list.filter(t => {
        const next = getNextUpcomingSession(t);
        return next && (next.endAt || next.startAt + 2 * 3600000) > now;
      });
    } else if (trainingsFilter === 'free') {
      list = list.filter(t => t.priceInr === 0);
    } else if (trainingsFilter === 'enrolled') {
      list = list.filter(t => isEnrolled(t.id, user.id));
    }

    if (trainingsSearch.trim()) {
      const q = trainingsSearch.trim().toLowerCase();
      list = list.filter(t => {
        const matchTitle = (t.title || '').toLowerCase().includes(q);
        const matchTrainer = (t.trainer?.name || '').toLowerCase().includes(q);
        const matchSkills = (t.trainer?.skills || []).some(s => s.toLowerCase().includes(q));
        return matchTitle || matchTrainer || matchSkills;
      });
    }

    if (list.length === 0) {
      mount.innerHTML = `
        <div style="text-align:center; padding:60px 20px; color:var(--muted);">
          <div style="font-size:36px; margin-bottom:12px;">🎓</div>
          <div style="font-size:16px; font-weight:700; color:var(--text); margin-bottom:6px;">No trainings found</div>
          <div style="font-size:13px; max-width:340px; margin:0 auto 16px;">There are no online trainings matching your search or filters.</div>
          <button class="btn btn-ghost" id="clear-training-filters-btn">Clear filters</button>
        </div>
      `;
      document.getElementById('clear-training-filters-btn')?.addEventListener('click', () => {
        trainingsFilter = 'all';
        trainingsSearch = '';
        renderTrainingsView(main);
      });
      return;
    }

    mount.innerHTML = `
      <div class="trainings-grid">
        ${list.map(t => renderTrainingCardHTML(t, user)).join('')}
      </div>
    `;

    // Attach card event listeners: clicking anywhere on the card opens description/detail view
    mount.querySelectorAll('.training-card[data-id]').forEach(card => {
      card.addEventListener('click', (e) => {
        // Exclude explicit action buttons (Enroll, LinkedIn, Card Menu for staff, etc.)
        if (e.target.closest('.btn-enroll-card') || 
            e.target.closest('.btn-linkedin') || 
            e.target.closest('.card-menu-btn') ||
            e.target.closest('.badge-enrolled') ||
            e.target.closest('.btn-sold-out')) {
          return;
        }
        const tid = card.dataset.id;
        if (tid) navigateTo('#/trainings/' + tid);
      });
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          if (e.target.closest('.btn-enroll-card') || 
              e.target.closest('.btn-linkedin') || 
              e.target.closest('.card-menu-btn')) {
            return;
          }
          e.preventDefault();
          const tid = card.dataset.id;
          if (tid) navigateTo('#/trainings/' + tid);
        }
      });
    });

    mount.querySelectorAll('.btn-enroll-card').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const tid = btn.dataset.id;
        startEnrollFlow(tid);
      });
    });

    // Card manage menu for staff
    mount.querySelectorAll('.card-menu-btn').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const tid = btn.dataset.id;
        showTrainingActionMenu(tid, btn);
      });
    });
  }

  renderTrainingsCardsOnly();
}

let activeRefreshTrainingsGrid = null;
let currentActiveTrainingMenu = null;

function closeTrainingCardMenu() {
  if (!currentActiveTrainingMenu) return;
  const { el, backdrop, triggerEl, onScroll, onKeyDown, onPointerDown } = currentActiveTrainingMenu;
  if (triggerEl) triggerEl.setAttribute('aria-expanded', 'false');
  if (el && el.parentNode) el.parentNode.removeChild(el);
  if (backdrop && backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
  window.removeEventListener('scroll', onScroll, true);
  window.removeEventListener('keydown', onKeyDown, true);
  document.removeEventListener('pointerdown', onPointerDown, true);
  currentActiveTrainingMenu = null;
}

function showLearnerPreviewModal(training) {
  const priceDisplay = training.priceInr === 0 ? '<span class="training-price-free">Free</span>' : '₹' + training.priceInr.toLocaleString('en-IN');
  const skills = training.trainer?.skills || [];
  
  showModal({
    title: 'Learner Preview Mode',
    body: `<div style="text-align:left;">
      <div style="background:rgba(22, 163, 74, 0.1); border:1px solid rgba(22, 163, 74, 0.3); border-radius:10px; padding:8px 12px; margin-bottom:14px; font-size:12px; color:#16A34A; font-weight:700;">
        Viewing training as a regular learner (staff controls hidden)
      </div>
      <div style="font-size:16px; font-weight:800; color:var(--text); margin-bottom:4px;">${escHtml(training.title)}</div>
      <div style="font-size:13px; font-weight:600; color:var(--primary); margin-bottom:4px;">${escHtml(training.trainer?.name || 'Instructor')}${training.trainer?.role ? ` · ${escHtml(training.trainer.role)}` : ''}</div>
      ${training.trainer?.company || training.trainer?.years ? `<div style="font-size:12px; color:var(--muted); margin-bottom:10px;">${[training.trainer?.company, training.trainer?.years ? `${training.trainer.years} years experience` : ''].filter(Boolean).map(escHtml).join(' · ')}</div>` : ''}
      <div style="font-size:12px; color:var(--text); line-height:1.5; margin-bottom:12px;">${escHtml(training.trainer?.bio || training.summary || '')}</div>
      <div style="display:flex; flex-wrap:wrap; gap:4px; margin-bottom:14px;">
        ${skills.map(s => `<span class="training-skill-chip">${escHtml(s)}</span>`).join('')}
      </div>
      <div style="display:flex; align-items:center; justify-content:space-between; padding:12px 14px; background:var(--surface2); border:1px solid var(--border); border-radius:10px;">
        <span style="font-size:18px; font-weight:800; color:var(--text);">${priceDisplay}</span>
        <button class="btn btn-green" style="padding:clamp(6px, 1.5vw, 8px) clamp(12px, 3vw, 16px); font-size:clamp(12px, 2vw, 13px); min-height:clamp(32px, 5vw, 36px);" onclick="toast('Enrollment action simulated in preview mode', 'info')">Enroll</button>
      </div>
    </div>`,
    actions: [
      { id: 'close', label: 'Close Preview', cls: 'btn-primary' }
    ]
  });
}

function showTypeDeleteModal(training, onConfirm) {
  const count = training.enrolledCount || 0;
  const overlay = document.createElement('div');
  overlay.className = 'modal-backdrop';
  overlay.style.zIndex = '999999';
  overlay.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" style="max-width:440px; padding:24px;">
      <div style="display:flex; align-items:center; gap:8px; margin-bottom:12px;">
        <div style="color:#EF4444; font-size:20px;">⚠️</div>
        <div style="font-size:18px; font-weight:800; color:var(--text);">Delete Training</div>
      </div>
      <div style="background:rgba(239, 68, 68, 0.1); border:1px solid rgba(239, 68, 68, 0.25); border-radius:10px; padding:10px 14px; margin-bottom:14px; font-size:13px; font-weight:700; color:#EF4444;">
        ${count} learner${count === 1 ? ' is' : 's are'} enrolled in this training.
      </div>
      <div style="font-size:13px; color:var(--text); line-height:1.5; margin-bottom:14px;">
        Deleting <strong>${escHtml(training.title)}</strong> cannot be undone.<br><br>
        To confirm deletion, please type <strong>DELETE</strong> below:
      </div>
      <input type="text" id="type-delete-input" class="input" placeholder="Type DELETE" style="margin-bottom:16px; width:100%; box-sizing:border-box;">
      <div style="display:flex; gap:10px; justify-content:flex-end;">
        <button class="btn btn-ghost" id="type-delete-cancel">Cancel</button>
        <button class="btn btn-danger" id="type-delete-confirm" disabled style="opacity:0.5; cursor:not-allowed;">Delete Training</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const inp = overlay.querySelector('#type-delete-input');
  const confirmBtn = overlay.querySelector('#type-delete-confirm');
  const cancelBtn = overlay.querySelector('#type-delete-cancel');

  inp?.focus();
  inp?.addEventListener('input', () => {
    if (inp.value.trim() === 'DELETE') {
      confirmBtn.disabled = false;
      confirmBtn.style.opacity = '1';
      confirmBtn.style.cursor = 'pointer';
    } else {
      confirmBtn.disabled = true;
      confirmBtn.style.opacity = '0.5';
      confirmBtn.style.cursor = 'not-allowed';
    }
  });

  cancelBtn?.addEventListener('click', () => {
    overlay.remove();
  });

  confirmBtn?.addEventListener('click', async () => {
    if (inp?.value.trim() === 'DELETE') {
      overlay.remove();
      await onConfirm();
    }
  });
}

function renderTrainingCardHTML(t, user) {
  const userIsStaff = isAdmin(user) || isSuperAdmin(user);
  const enrolled = isEnrolled(t.id, user.id);
  const isCapped = Boolean(t.seats);
  const seatsLeft = isCapped ? Math.max(0, t.seats - (t.enrolledCount || 0)) : null;
  const isSoldOut = isCapped && seatsLeft <= 0;
  const nextSession = getNextUpcomingSession(t);
  const dateStr = nextSession ? formatISTDate(nextSession.startAt) : (t.sessions?.length ? 'Course ended' : 'Schedule TBA');

  const initials = ((t.trainer?.name || 'HT').split(' ').map(n => n[0]).join('').slice(0, 2)).toUpperCase();
  const skills = t.trainer?.skills || [];
  const displaySkills = skills.slice(0, 6);
  const overflowCount = skills.length - 6;
  const priceDisplay = t.priceInr === 0 ? '<span class="training-price-free">Free</span>' : '₹' + t.priceInr.toLocaleString('en-IN');
  const hasPhoto = Boolean(t.trainer?.photoUrl && !t.trainer.photoUrl.startsWith('data:image/svg+xml'));

  return `
    <div class="training-card ${t.status === 'hidden' ? 'is-hidden' : ''}" data-id="${t.id}" role="button" tabindex="0" aria-label="${escHtml(t.title)}">
      <!-- 1. Photo Container with grey tile placeholder -->
      <div class="training-photo-wrap">
        ${hasPhoto ? `
          <img class="training-photo-img" src="${escHtml(t.trainer.photoUrl)}" alt="${escHtml(t.trainer?.name || 'Trainer')}" loading="lazy" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';">
          <div class="training-photo-placeholder" style="display:none;">${escHtml(initials)}</div>
        ` : `
          <div class="training-photo-placeholder">${escHtml(initials)}</div>
        `}

        <div class="training-meta-badge-row">
          <div>
            ${t.status === 'hidden' ? '<span class="badge-hidden-card">Hidden</span>' : ''}
            ${!isSoldOut && isCapped && seatsLeft <= 10 && !enrolled ? `<span class="badge-seats-left">${seatsLeft} seats left</span>` : ''}
            ${isSoldOut && !enrolled ? `<span class="badge-sold-out">Sold out</span>` : ''}
          </div>

          ${userIsStaff ? `
            <button class="card-menu-btn" data-id="${t.id}" aria-label="Training options" aria-haspopup="menu" aria-expanded="false" title="Training options">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px; height:18px; flex-shrink:0;"><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/><circle cx="5" cy="12" r="1.5"/></svg>
            </button>
          ` : ''}
        </div>
      </div>

      <!-- 2. Trainer Name -->
      <div class="training-trainer-name">${escHtml(t.trainer?.name || 'Instructor')}</div>

      <!-- 3. Trainer Role -->
      ${t.trainer?.role ? `<div class="training-trainer-role">${escHtml(t.trainer.role)}</div>` : ''}

      <!-- 4. Company and Experience -->
      ${t.trainer?.company || t.trainer?.years ? `<div class="training-trainer-company">${[t.trainer?.company, t.trainer?.years ? `${t.trainer.years} years experience` : ''].filter(Boolean).map(escHtml).join(' · ')}</div>` : ''}

      <!-- 5. Bio (clamped 3 lines) -->
      <div class="training-card-bio">${escHtml(t.trainer?.bio || t.summary || '')}</div>

      <!-- 6. Skill chips (max 6, +N overflow) -->
      <div class="training-card-skills">
        ${displaySkills.map(s => `<span class="training-skill-chip">${escHtml(s)}</span>`).join('')}
        ${overflowCount > 0 ? `<span class="training-skill-chip more">+${overflowCount}</span>` : ''}
      </div>

      <!-- 7. Training title -->
      <div class="training-title-header">${escHtml(t.title)}</div>

      <!-- 8. Price and Next date on ONE row with 16px icon -->
      <div class="training-price-date-row">
        <span class="training-price-line">${priceDisplay}</span>
        <span class="training-date-line">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" style="width:16px; height:16px; flex-shrink:0;"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21l4-4 4 4"/><path d="M12 17v4"/></svg>
          <span>Next: ${dateStr}</span>
        </span>
      </div>

      <!-- 9. Action buttons pinned to bottom in a single sleek row -->
      <div class="training-card-actions">
        ${t.trainer?.linkedinUrl ? `
          <a href="${escHtml(t.trainer.linkedinUrl)}" target="_blank" rel="noopener noreferrer" class="btn-linkedin" onclick="event.stopPropagation();" title="LinkedIn Profile" aria-label="LinkedIn Profile">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style="width:14px; height:14px; flex-shrink:0;"><path d="M19 0h-14c-2.761 0-5 2.239-5 5v14c0 2.761 2.239 5 5 5h14c2.762 0 5-2.239 5-5v-14c0-2.761-2.238-5-5-5zm-11 19h-3v-11h3v11zm-1.5-12.268c-.966 0-1.75-.79-1.75-1.764s.784-1.764 1.75-1.764 1.75.79 1.75 1.764-.783 1.764-1.75 1.764zm13.5 12.268h-3v-5.604c0-3.368-4-3.113-4 0v5.604h-3v-11h3v1.765c1.396-2.586 7-2.777 7 2.476v6.759z"/></svg>
            <span class="btn-linkedin-text">LinkedIn</span>
          </a>
        ` : ''}

        ${enrolled ? `
          <span class="badge-enrolled" onclick="event.stopPropagation();"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:14px; height:14px; flex-shrink:0;"><polyline points="20 6 9 17 4 12"/></svg> Enrolled</span>
        ` : isSoldOut ? `
          <button class="btn-sold-out" onclick="event.stopPropagation();" disabled>Sold out</button>
        ` : !isStaff(user) ? `
          <button class="btn-enroll btn-enroll-card" data-id="${t.id}" onclick="event.stopPropagation();">Enroll</button>
        ` : ''}
      </div>
    </div>
  `;
}

// ── 4. TRAINING ACTION MENU (POPOVER FOR DESKTOP, BOTTOM SHEET FOR MOBILE) ───
function showTrainingActionMenu(tid) {
  if (!isStaff(me())) return;
  // Editing, hiding and deleting trainings are not on the server yet; the session link is.
  showTrainingLinkEditor(tid);
}

function renderTrainingDescriptionView(main, tid) {
  const user = me();
  const training = (STATE.trainings || []).find(t => t.id === tid);

  if (!training) {
    main.innerHTML = `
      <div style="padding:40px; text-align:center;">
        <div style="font-size:18px; font-weight:700; color:var(--text); margin-bottom:8px;">Training not found</div>
        <button class="btn btn-primary" onclick="selectedTrainingId=null; updateImmersiveMode(); navigateTo('#/trainings');">Back to Trainings</button>
      </div>
    `;
    return;
  }
  updateImmersiveMode();

  const enrolled = isEnrolled(training.id, user.id);
  const isTrainer = training.trainerId === user.id;
  refreshTrainingDetailLink(training, user, main);
  const isCapped = Boolean(training.seats);
  const seatsLeft = isCapped ? Math.max(0, training.seats - (training.enrolledCount || 0)) : null;
  const isSoldOut = isCapped && seatsLeft <= 0;
  const nextSession = getNextUpcomingSession(training);
  const initials = ((training.trainer?.name || 'HT').split(' ').map(n => n[0]).join('').slice(0, 2)).toUpperCase();
  const nextDateStr = nextSession ? `${formatISTDate(nextSession.startAt)} at ${nextSession.startStr || formatISTTime(nextSession.startAt)} IST` : (training.sessions?.length ? 'Course ended' : 'TBA');
  const priceDisplay = training.priceInr === 0 ? '<span class="training-price-free">Free</span>' : '₹' + training.priceInr.toLocaleString('en-IN');
  const userIsStaff = isAdmin(user) || isSuperAdmin(user);
  const isLiveOrUpcoming = isSessionLiveOrUpcoming15m(training);

  // STRICT RULE: read private link ONLY when enrolled
  const realLink = getTrainingPrivateLink(training.id, user.id);

  // Sticky Bar HTML
  let stickyBarHTML = '';
  if (!enrolled && !isTrainer) {
    if (!isStaff(user)) {
      stickyBarHTML = `
        <div class="training-sticky-bar">
          <div>
            <div class="training-sticky-price">${priceDisplay}</div>
            <div class="training-sticky-sub">${training.seats ? `${seatsLeft} seats left` : 'Open enrolment'}</div>
          </div>
          ${isSoldOut ? `
            <button class="btn btn-sold-out" disabled style="max-width:min(100%, 180px); min-height:clamp(34px, 5vw, 40px); font-size:clamp(12px, 2vw, 13px); padding:clamp(6px, 1.5vw, 10px) clamp(12px, 3vw, 18px);">Sold out</button>
          ` : `
            <button class="btn btn-enroll" id="sticky-enroll-btn" style="max-width:min(100%, 180px); min-height:clamp(34px, 5vw, 40px); font-size:clamp(12px, 2vw, 13px); padding:clamp(6px, 1.5vw, 10px) clamp(12px, 3vw, 18px);">Enroll now</button>
          `}
        </div>
      `;
    }
  } else {
    // When enrolled: Enroll button is removed. Show Join session ONLY if session is within 15 min or live!
    if (isLiveOrUpcoming && realLink) {
      stickyBarHTML = `
        <div class="training-sticky-bar">
          <div style="display:flex; align-items:center; gap:8px;">
            ${(training.sessions || []).some(x => Date.now() >= x.startAt && Date.now() <= x.endAt)
              ? '<span class="chip-status-live">Live</span><span style="font-size:13px; font-weight:700; color:var(--text);">Session in progress</span>'
              : '<span class="chip-status-upcoming">Soon</span><span style="font-size:13px; font-weight:700; color:var(--text);">Session starts in a few minutes</span>'}
          </div>
          <a href="${escHtml(realLink)}" target="_blank" rel="noopener noreferrer" class="btn btn-green" style="text-decoration:none; display:inline-flex; align-items:center; gap:6px; padding:clamp(8px, 1.8vw, 10px) clamp(14px, 3.5vw, 20px); font-size:clamp(12px, 2vw, 13px); min-height:clamp(34px, 5vw, 40px);">
            ${ICONS.externalLink}
            <span>Join session</span>
          </a>
        </div>
      `;
    }
  }

  main.innerHTML = `
    <div class="training-detail-wrap">
      <!-- Admin Toolbar if Staff -->
      ${userIsStaff ? `
        <div style="display:flex; align-items:center; justify-content:space-between; background:var(--surface2); border:1px solid var(--border); border-radius:12px; padding:10px 16px; margin-bottom:16px;">
          <div style="display:flex; align-items:center; gap:8px;">
            <span style="font-size:12px; font-weight:700; color:var(--muted); text-transform:uppercase;">Staff Controls:</span>
            <span style="font-size:12px; font-weight:700; color:var(--text);">${training.enrolledCount || 0} Learners Enrolled</span>
            ${training.status === 'hidden' ? '<span class="badge-hidden-card">Hidden</span>' : ''}
          </div>
          <div style="display:flex; align-items:center; gap:8px;">
            <button class="card-menu-btn" id="detail-training-menu-btn" data-id="${training.id}" aria-label="Training options" aria-haspopup="menu" aria-expanded="false" title="Training options" style="margin-left:0;">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px; height:18px; flex-shrink:0;"><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/><circle cx="5" cy="12" r="1.5"/></svg>
            </button>
          </div>
        </div>
      ` : ''}

      <!-- a. Hero Section -->
      <div class="training-hero-card">
        <div class="training-hero-body">
          <div class="training-hero-badges">
            ${enrolled ? `<span class="badge-enrolled">${ICONS.check} You are enrolled</span>` : ''}
            ${!isSoldOut && isCapped && seatsLeft <= 10 && !enrolled ? `<span class="badge-seats-left">${seatsLeft} seats left</span>` : ''}
            ${isSoldOut && !enrolled ? `<span class="badge-sold-out">Sold out</span>` : ''}
            <span class="training-skill-chip" style="font-size:11px;">Live Online Seminar</span>
          </div>

          <div style="display:flex;align-items:flex-start;gap:8px;margin-bottom:8px">
            <button class="chat-inline-back-btn" id="training-detail-back" aria-label="Back to Trainings" title="Back to Trainings" style="margin-top:2px;flex-shrink:0;">
              ${ICONS.back}
            </button>
            <h1 class="training-hero-title" style="margin-bottom:0;">${escHtml(training.title)}</h1>
          </div>
          <div class="training-hero-trainer">Taught by <strong>${escHtml(training.trainer?.name || 'Instructor')}</strong>${training.trainer?.role ? ` · ${escHtml(training.trainer.role)}${training.trainer?.company ? ` at ${escHtml(training.trainer.company)}` : ''}` : ''}</div>

          <div class="training-hero-details-row">
            <div class="training-hero-stat-item">
              <span class="training-hero-stat-label">Tuition</span>
              <span class="training-hero-stat-val">${priceDisplay}</span>
            </div>
            <div class="training-hero-stat-item">
              <span class="training-hero-stat-label">Next Session</span>
              <span class="training-hero-stat-val" style="font-size:14px;">${nextDateStr}</span>
            </div>
            <div class="training-hero-stat-item">
              <span class="training-hero-stat-label">Seats</span>
              <span class="training-hero-stat-val" style="font-size:14px;">${training.seats ? `${seatsLeft} of ${training.seats} left` : 'Unlimited'}</span>
            </div>
            <div class="training-hero-stat-item">
              <span class="training-hero-stat-label">Format</span>
              <span class="training-hero-stat-val" style="font-size:14px;">Interactive Live Cohort</span>
            </div>
          </div>
        </div>
      </div>

      <!-- b. About this training -->
      <div class="training-sec-block">
        <h2 class="training-sec-title">About this training</h2>
        <div class="training-sec-content">${escHtml(training.description)}</div>
      </div>

      <!-- c. What you will learn -->
      ${training.outcomes && training.outcomes.length > 0 ? `
        <div class="training-sec-block">
          <h2 class="training-sec-title">What you will learn</h2>
          <ul class="outcomes-list">
            ${training.outcomes.map(item => `
              <li class="outcome-item">
                ${ICONS.check}
                <span>${escHtml(item)}</span>
              </li>
            `).join('')}
          </ul>
        </div>
      ` : ''}

      <!-- d. Who it is for & Prerequisites -->
      ${training.audience || training.prerequisites ? `<div class="training-sec-block">
        <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap:20px;">
          ${training.audience ? `
            <div>
              <h3 style="font-size:15px; font-weight:700; color:var(--text); margin-bottom:8px;">Who it is for</h3>
              <p style="font-size:13px; color:var(--muted); line-height:1.5;">${escHtml(training.audience)}</p>
            </div>
          ` : ''}
          ${training.prerequisites ? `
            <div>
              <h3 style="font-size:15px; font-weight:700; color:var(--text); margin-bottom:8px;">Prerequisites</h3>
              <p style="font-size:13px; color:var(--muted); line-height:1.5;">${escHtml(training.prerequisites)}</p>
            </div>
          ` : ''}
        </div>
      </div>` : ''}

      <!-- e. Session schedule timeline -->
      <div class="training-sec-block">
        <h2 class="training-sec-title">Session Schedule</h2>
        <div class="session-timeline">
          ${!training.schedule?.length && (training.sessions || []).length > 1 ? `
            <div class="session-timeline-card">
              <div class="session-card-header">
                <span class="session-num-pill">${training.sessions.length} sessions</span>
                <span class="session-title-text">Every day</span>
              </div>
              <div class="session-time-text">
                ${ICONS.presentation}
                <span>${formatISTDate(training.sessions[0].startAt)} to ${formatISTDate(training.sessions[training.sessions.length - 1].startAt)} · ${escHtml(training.startTime || '')} – ${escHtml(training.endTime || '')} IST</span>
              </div>
            </div>` : ''}
          ${((training.sessions || []).length > 1 && !training.schedule?.length ? [] : (training.sessions || [])).map((s, idx) => `
            <div class="session-timeline-card">
              <div class="session-card-header">
                <span class="session-num-pill">Session ${idx + 1}</span>
                <span class="session-title-text">${escHtml(s.title)}</span>
              </div>
              <div class="session-time-text">
                ${ICONS.presentation}
                <span>${formatISTDate(s.startAt)}${s.endDate && s.endDate !== s.date ? ` to ${formatISTDate(s.endAt)}` : ''} · ${s.startStr || formatISTTime(s.startAt)} – ${s.endStr || formatISTTime(s.endAt)} IST</span>
              </div>
              ${s.description ? `<div class="session-plan-text"><strong>Description</strong><div>${readMoreHtml(s.description)}</div></div>` : ''}
              ${s.assignment ? `<div class="session-plan-text"><strong>Assignment</strong><div>${readMoreHtml(s.assignment)}</div></div>` : ''}
              ${s.topics && s.topics.length > 0 ? `
                <div>
                  <button type="button" class="session-topics-toggle" onclick="const list = this.nextElementSibling; const exp = list.style.display !== 'none'; list.style.display = exp ? 'none' : 'block'; this.querySelector('span').textContent = exp ? 'View topics covered' : 'Hide topics';">
                    <span>View topics covered</span>
                    ${ICONS.chevronDown}
                  </button>
                  <ul class="session-topics-list" style="display:none;">
                    ${s.topics.map(tp => `<li>${escHtml(tp)}</li>`).join('')}
                  </ul>
                </div>
              ` : ''}
            </div>
          `).join('')}
        </div>
        <div class="session-footnote">* All times are in Indian Standard Time (IST)</div>
      </div>

      <!-- f. Meet your trainer -->
      <div class="training-sec-block">
        <h2 class="training-sec-title">Meet your trainer</h2>
        <div class="trainer-profile-card">
          ${training.trainer?.photoUrl && !training.trainer.photoUrl.startsWith('data:image/svg+xml') ? `
            <img class="trainer-big-avatar" src="${escHtml(training.trainer.photoUrl)}" alt="${escHtml(training.trainer?.name || 'Trainer')}" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';">
            <div class="trainer-big-avatar" style="display:none; align-items:center; justify-content:center; font-size:32px; font-weight:800; color:var(--muted); background:var(--surface2); user-select:none;">${escHtml(initials)}</div>
          ` : `
            <div class="trainer-big-avatar" style="display:flex; align-items:center; justify-content:center; font-size:32px; font-weight:800; color:var(--muted); background:var(--surface2); user-select:none;">${escHtml(initials)}</div>
          `}
          <div style="flex:1;">
            <div style="font-size:18px; font-weight:800; color:var(--text); margin-bottom:2px;">${escHtml(training.trainer?.name || '')}</div>
            ${training.trainer?.role ? `<div style="font-size:13px; font-weight:600; color:var(--primary); margin-bottom:4px;">${escHtml(training.trainer.role)}${training.trainer?.company ? ` at ${escHtml(training.trainer.company)}` : ''}</div>` : ''}
            ${training.trainer?.years ? `<div style="font-size:12px; color:var(--muted); margin-bottom:12px;">${escHtml(training.trainer.years)} Years Professional Experience</div>` : ''}
            <p style="font-size:13px; color:var(--text); line-height:1.5; margin-bottom:12px;">${escHtml(training.trainer?.bio || '')}</p>

            <div style="display:flex; flex-wrap:wrap; gap:5px; margin-bottom:14px;">
              ${(training.trainer?.skills || []).map(sk => `<span class="training-skill-chip">${escHtml(sk)}</span>`).join('')}
            </div>

            ${training.trainer?.linkedinUrl ? `
              <a href="${escHtml(training.trainer.linkedinUrl)}" target="_blank" rel="noopener noreferrer" class="btn-linkedin" style="max-width:min(100%, 200px); min-height:clamp(34px, 5vw, 38px); font-size:clamp(12px, 2vw, 13px);">
                ${ICONS.linkedin}
                <span>View LinkedIn Profile</span>
              </a>
            ` : ''}
          </div>
        </div>
      </div>

      <!-- g. Demo video (optional link from the trainer) -->
      ${training.demoUrl ? `
      <div class="training-sec-block">
        <h2 class="training-sec-title">Demo video</h2>
        ${youTubeId(training.demoUrl) ? `
        <div class="video-embed-container">
          <iframe src="https://www.youtube-nocookie.com/embed/${youTubeId(training.demoUrl)}" title="${escHtml(training.title)} demo video" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen loading="lazy"></iframe>
        </div>` : ''}
        <div style="margin-top:8px; font-size:13px;">
          <a href="${escHtml(training.demoUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--primary); text-decoration:underline; font-weight:600;">Open the demo video ↗</a>
        </div>
      </div>` : ''}

      <!-- h. SESSION LINK CARD (THE GATED PART). Staff see the link through the menu, never an enrol card. -->
      ${!enrolled && !isTrainer && !isStaff(me()) ? `
        <!-- LOCKED: Real link is NOT in DOM -->
        <div class="session-link-card locked" id="locked-session-card">
          <div class="locked-lock-icon">${ICONS.lock}</div>
          <div style="font-size:17px; font-weight:800; color:var(--text); margin-bottom:6px;">Live Session Link</div>
          <div class="blurred-link-placeholder">https://meet.google.com/••••-••••-••••</div>
          <div style="font-size:13px; color:var(--muted); margin-bottom:16px;">
            Enroll to unlock your session link and join the live sessions.
          </div>
          ${!isStaff(user) ? `
            <button type="button" class="btn btn-green" id="locked-card-enroll-btn" style="display:inline-flex; align-items:center; gap:6px; padding:clamp(8px, 1.8vw, 10px) clamp(14px, 3.5vw, 22px); font-size:clamp(12px, 2.2vw, 14px); min-height:clamp(36px, 5.5vw, 42px);">
              ${ICONS.lock}
              <span>Enroll to unlock your session link</span>
            </button>
          ` : `
            <div style="font-size:12px; color:var(--muted);">Staff preview</div>
          `}
        </div>
      ` : !realLink ? `
        <div class="session-link-card">
          <div style="font-weight:700;">${isTrainer ? 'You are the trainer' : 'You are enrolled'}</div>
          <div class="text-sm text-muted">The session link has not been added yet. Check back later.</div>
        </div>
      ` : `
        <!-- UNLOCKED: Read only from privateLinks for paid enrollment -->
        <div class="session-link-card unlocked" id="unlocked-session-card">
          <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:10px;">
            <div style="display:flex; align-items:center; gap:8px;">
              <span style="color:#16A34A; display:flex;">${ICONS.check}</span>
              <span style="font-size:17px; font-weight:800; color:var(--text);">Your Live Session Link</span>
            </div>
            <span class="badge-enrolled">${ICONS.check} Unlocked</span>
          </div>
          <div style="font-size:13px; color:var(--muted); line-height:1.5; margin-bottom:12px;">
            Here is your session link. Please join on time for all scheduled sessions.
          </div>
          <div class="unlocked-link-row">
            <div class="unlocked-link-box">${escHtml(realLink)}</div>
            <a href="${escHtml(realLink)}" target="_blank" rel="noopener noreferrer" class="btn btn-green" style="display:inline-flex; align-items:center; gap:6px; text-decoration:none; padding:clamp(8px, 1.8vw, 10px) clamp(12px, 3vw, 18px); font-size:clamp(12px, 2vw, 13px); min-height:clamp(34px, 5vw, 40px);">
              ${ICONS.externalLink}
              <span>Join session</span>
            </a>
            <button type="button" class="btn btn-ghost" id="copy-session-link-btn" data-link="${escHtml(realLink)}" style="display:inline-flex; align-items:center; gap:6px; padding:clamp(8px, 1.8vw, 10px) clamp(10px, 2.5vw, 14px); font-size:clamp(12px, 2vw, 13px); min-height:clamp(34px, 5vw, 40px);">
              ${ICONS.copy}
              <span>Copy link</span>
            </button>
          </div>
        </div>
      `}

      <!-- i. Refund policy & FAQ -->
      <div class="training-sec-block">
        <h2 class="training-sec-title">Refund Policy & FAQ</h2>
        <div style="background:var(--surface2); border:1px solid var(--border); border-radius:12px; padding:14px; font-size:13px; color:var(--text); line-height:1.5; margin-bottom:16px;">
          <strong>Refunds:</strong> Payments are final. If HireTrainers cancels this training, everyone who paid is refunded.
        </div>

        <div class="faq-list">
          <div class="faq-item">
            <button class="faq-question" onclick="const a = this.nextElementSibling; const exp = a.style.display !== 'none'; a.style.display = exp ? 'none' : 'block';">
              <span>How do I join the live seminar sessions?</span>
              ${ICONS.chevronDown}
            </button>
            <div class="faq-answer" style="display:none;">
              Session links unlock immediately upon completed enrolment. You can join directly from this description page or from your "My Learning" tab at the scheduled time.
            </div>
          </div>

          <div class="faq-item">
            <button class="faq-question" onclick="const a = this.nextElementSibling; const exp = a.style.display !== 'none'; a.style.display = exp ? 'none' : 'block';">
              <span>What if I miss a live session?</span>
              ${ICONS.chevronDown}
            </button>
            <div class="faq-answer" style="display:none;">
              Recording availability depends on the trainer. Contact the trainer for details.
            </div>
          </div>

          <div class="faq-item">
            <button class="faq-question" onclick="const a = this.nextElementSibling; const exp = a.style.display !== 'none'; a.style.display = exp ? 'none' : 'block';">
              <span>What time zone are session times scheduled in?</span>
              ${ICONS.chevronDown}
            </button>
            <div class="faq-answer" style="display:none;">
              All session times are scheduled in Indian Standard Time (IST / UTC+5:30).
            </div>
          </div>

          <div class="faq-item">
            <button class="faq-question" onclick="const a = this.nextElementSibling; const exp = a.style.display !== 'none'; a.style.display = exp ? 'none' : 'block';">
              <span>Can I get a refund?</span>
              ${ICONS.chevronDown}
            </button>
            <div class="faq-answer" style="display:none;">
              Payments are final. If HireTrainers cancels a training, everyone who paid for it is refunded.
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- j. Sticky bottom bar -->
    ${stickyBarHTML}
  `;

  // Attach back button
  document.getElementById('training-detail-back')?.addEventListener('click', () => {
    selectedTrainingId = null;
    updateImmersiveMode();
    navigateTo('#/trainings');
  });

  // Attach staff actions
  document.getElementById('detail-training-menu-btn')?.addEventListener('click', e => {
    e.stopPropagation();
    showTrainingActionMenu(training.id, e.currentTarget);
  });

  // Attach Enroll triggers
  document.getElementById('sticky-enroll-btn')?.addEventListener('click', () => {
    startEnrollFlow(training.id);
  });
  document.getElementById('locked-card-enroll-btn')?.addEventListener('click', () => {
    startEnrollFlow(training.id);
  });
  document.getElementById('locked-session-card')?.addEventListener('click', e => {
    if (!e.target.closest('#locked-card-enroll-btn')) {
      startEnrollFlow(training.id);
    }
  });

  // Attach Copy button
  document.getElementById('copy-session-link-btn')?.addEventListener('click', e => {
    const link = e.currentTarget.dataset.link;
    if (link) {
      if (navigator.clipboard) {
        navigator.clipboard.writeText(link).catch(() => {});
      }
      toast('Session link copied to clipboard!', 'success');
    }
  });
}

// ── 6. ENROLL FLOW (KYC FIRST -> PAYMENT -> UNLOCK) ──────────────────────────
function startEnrollFlow(trainingId) {
  const user = me();
  if (!user) {
    toast('Please sign in to enroll.', 'error');
    return;
  }

  // Staff (admin and super-admin) never enrol (owner decision)
  if (isStaff(user)) {
    toast('Staff accounts cannot enrol in trainings.', 'info');
    return;
  }

  const training = (STATE.trainings || []).find(t => t.id === trainingId);
  if (!training) return;

  // Never double-enrol
  if (isEnrolled(training.id, user.id)) {
    toast('You are already enrolled in this training.', 'info');
    return;
  }

  // Sold out check
  if (training.seats && training.enrolledCount >= training.seats) {
    toast('Sorry, this training is completely sold out.', 'error');
    return;
  }

  // KYC is optional (owner decision): it never blocks enrolling.

  if (training.trainerId === user.id) {
    toast('This is your own training.', 'info');
    return;
  }
  // Paid trainings open with PhonePe in step 2 (owner decision).
  if (Number(training.priceInr) > 0) {
    toast('Payments for paid trainings open soon. Free trainings can be joined now.', 'info');
    return;
  }
  completeEnrolmentSuccess(training);
}

function showKycEnrollSheet(trainingId) {
  const existing = document.getElementById('enroll-kyc-modal');
  if (existing) existing.remove();

  const modal = document.createElement('div');
  modal.id = 'enroll-kyc-modal';
  modal.className = 'enroll-sheet-overlay';
  modal.innerHTML = `
    <div class="enroll-sheet-card">
      <div style="width:48px; height:48px; border-radius:50%; background:rgba(22, 163, 74, 0.12); color:#16A34A; display:flex; align-items:center; justify-content:center; margin-bottom:14px;">
        ${ICONS.shield}
      </div>
      <div style="font-size:18px; font-weight:800; color:var(--text); margin-bottom:6px;">${trainingId ? 'Verify your identity to enroll' : 'Verify your identity'}</div>
      <div style="font-size:13px; color:var(--muted); line-height:1.5; margin-bottom:20px;">
        ${trainingId ? 'Verify your identity to continue enrollment.' : 'Identity verification is optional and adds a verified badge to your profile.'}
      </div>
      <div id="kyc-action-area">
        <button class="btn btn-green w-full" id="kyc-sheet-verify-btn" style="min-height:clamp(40px, 6vw, 46px); font-size:clamp(13px, 2.2vw, 14px);">
          Verify with Aadhaar / PAN
        </button>
        <div style="text-align:center; margin-top:12px;">
          <button class="btn btn-ghost" id="kyc-sheet-cancel-btn" style="font-size:13px; color:var(--muted);">Not now</button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  document.getElementById('kyc-sheet-cancel-btn')?.addEventListener('click', () => {
    modal.remove();
  });

  document.getElementById('kyc-sheet-verify-btn')?.addEventListener('click', async () => {
    const actionArea = document.getElementById('kyc-action-area');
    if (actionArea) {
      actionArea.innerHTML = `
        <div style="padding:16px 0; text-align:center;">
          <span class="spinner" style="width:24px; height:24px; margin-bottom:8px;"></span>
          <div style="font-size:14px; font-weight:600; color:var(--text);">Verifying identity with DigiLocker...</div>
          <div style="font-size:11px; color:var(--muted); margin-top:4px;">Mock verification (2s)</div>
        </div>
      `;
    }

    await fakeDelay(2000);

    const user = me();
    if (user) {
      if (window.API) {
        const kycRes = await API.verifyKyc(user.id, { docType: 'Aadhaar' });
        if (!kycRes.ok) {
          modal.remove();
          toast(kycRes.error || 'Could not complete verification.', 'error');
          return;
        }
        if (kycRes.ok) {
          user.verified = true;
          user.kycVerified = true;
        }
      } else {
        user.verified = true;
        user.kycVerified = true;
      }
      saveState();
    }

    if (actionArea) {
      actionArea.innerHTML = `
        <div style="padding:16px 0; text-align:center; color:#16A34A;">
          <div style="font-size:28px; margin-bottom:6px;">✓</div>
          <div style="font-size:15px; font-weight:800;">Identity Verified!</div>
          <div style="font-size:12px; color:var(--muted); margin-top:4px;">${trainingId ? 'Proceeding to enrolment...' : 'Your profile has been updated.'}</div>
        </div>
      `;
    }

    await fakeDelay(600);
    modal.remove();
    toast('KYC verified successfully!', 'success');
    if (!trainingId) { render(); return; }

    // Continue straight to payment, remembering which training the user was on
    const training = (STATE.trainings || []).find(t => t.id === trainingId);
    if (training) {
      if (training.priceInr === 0) {
        completeEnrolmentSuccess(training);
      } else {
        showPaymentEnrollSheet(training);
      }
    }
  });
}

function showPaymentEnrollSheet(training) {
  const existing = document.getElementById('enroll-payment-modal');
  if (existing) existing.remove();

  const modal = document.createElement('div');
  modal.id = 'enroll-payment-modal';
  modal.className = 'enroll-sheet-overlay';
  modal.innerHTML = `
    <div class="enroll-sheet-card">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:14px;">
        <div>
          <div style="font-size:11px; font-weight:700; color:var(--primary); text-transform:uppercase; letter-spacing:0.5px;">Enrolment Checkout</div>
          <div style="font-size:17px; font-weight:800; color:var(--text); line-height:1.3; margin-top:2px;">${escHtml(training.title)}</div>
          <div style="font-size:12px; color:var(--muted); margin-top:2px;">Trainer: ${escHtml(training.trainer?.name || 'Lead Trainer')}</div>
        </div>
        <button id="pay-sheet-close-x" style="background:none; border:none; color:var(--muted); font-size:20px; cursor:pointer; padding:0;">✕</button>
      </div>

      <div style="background:var(--surface2); border:1px solid var(--border); border-radius:12px; padding:14px 16px; margin-bottom:16px;">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <span style="font-size:13px; color:var(--muted); font-weight:600;">Tuition Fee</span>
          <span style="font-size:19px; font-weight:800; color:var(--text);">₹${training.priceInr.toLocaleString('en-IN')}</span>
        </div>
        <div style="font-size:11px; color:var(--muted); margin-top:4px;">Prices include 18% GST</div>
      </div>

      <div id="payment-sheet-action-area">
        <button class="btn btn-green w-full" id="btn-pay-now-primary" style="min-height:clamp(40px, 6vw, 46px); font-size:clamp(13px, 2.2vw, 14px); margin-bottom:14px;">
          Pay ₹${training.priceInr.toLocaleString('en-IN')}
        </button>

        <!-- Simulated payment panel -->
        <div class="simulated-payment-panel">
          <div class="simulated-payment-title">Simulated Payment Gateway (Prototype)</div>
          <div class="simulated-payment-btns">
            <button class="btn btn-green" id="sim-pay-succeed-btn" style="flex:1; min-height:clamp(34px, 5vw, 38px); font-size:clamp(11.5px, 2vw, 12.5px);">Succeed</button>
            <button class="btn btn-ghost" id="sim-pay-fail-btn" style="color:#EF4444; border-color:#EF4444; flex:1; min-height:clamp(34px, 5vw, 38px); font-size:clamp(11.5px, 2vw, 12.5px);">Fail</button>
            <button class="btn btn-ghost" id="sim-pay-cancel-btn" style="flex:1; min-height:clamp(34px, 5vw, 38px); font-size:clamp(11.5px, 2vw, 12.5px);">Cancel</button>
          </div>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  const closeModal = () => modal.remove();
  document.getElementById('pay-sheet-close-x')?.addEventListener('click', closeModal);
  document.getElementById('sim-pay-cancel-btn')?.addEventListener('click', closeModal);

  const runPaymentSimulation = async (outcome) => {
    const actionArea = document.getElementById('payment-sheet-action-area');
    if (actionArea) {
      actionArea.innerHTML = `
        <div style="padding:24px 0; text-align:center;">
          <span class="spinner" style="width:26px; height:26px; margin-bottom:10px;"></span>
          <div style="font-size:14px; font-weight:700; color:var(--text);">Processing payment...</div>
          <div style="font-size:11px; color:var(--muted); margin-top:4px;">Connecting to payment gateway (~1.5s)</div>
        </div>
      `;
    }

    await fakeDelay(1500);

    if (outcome === 'succeed') {
      closeModal();
      completeEnrolmentSuccess(training);
    } else {
      closeModal();
      toast('Payment failed. You have not been charged.', 'error');
    }
  };

  document.getElementById('btn-pay-now-primary')?.addEventListener('click', () => runPaymentSimulation('succeed'));
  document.getElementById('sim-pay-succeed-btn')?.addEventListener('click', () => runPaymentSimulation('succeed'));
  document.getElementById('sim-pay-fail-btn')?.addEventListener('click', () => runPaymentSimulation('fail'));
}

let enrolmentInFlight = false;
async function completeEnrolmentSuccess(training) {
  const user = me();
  if (!user || !training || enrolmentInFlight) return;
  enrolmentInFlight = true;
  try {
  const res = await API.enrollTraining(training.id);
  if (!res.ok) { toast(res.error || 'Could not join the training.', 'error'); return; }
  if (!STATE.enrollments) STATE.enrollments = {};
  STATE.enrollments[training.id + '_' + user.id] = { status: 'joined', paidAt: Date.now() };
  if (!res.alreadyJoined) training.enrolledCount = (Number(training.enrolledCount) || 0) + 1;
  const link = await API.getTrainingLink(training.id);
  if (link.ok) { STATE.privateLinks = STATE.privateLinks || {}; STATE.privateLinks[training.id] = link.link; }
  saveState();
  toast('You joined the training. It is in My Learning.', 'success');
  if (currentView === 'trainings' && selectedTrainingId === training.id) render();
  else navigateTo(`#/trainings/${training.id}`);
  } finally {
    enrolmentInFlight = false;
  }
}

// The video ID of a YouTube link (youtube.com/watch?v=, youtu.be/, /embed/, /shorts/), else ''.
function youTubeId(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\.|^m\./, '');
    let id = '';
    if (host === 'youtu.be') id = u.pathname.slice(1);
    else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      id = u.searchParams.get('v') || (u.pathname.match(/^\/(embed|shorts)\/([^/]+)/) || [])[2] || '';
    }
    return /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : '';
  } catch (e) { return ''; }
}

// My Learning (server): which trainings I joined, and their session links.
let learningLoad = null;
let learningLoadedAt = 0;
let learningLoadError = '';
function loadMyLearning() {
  if (!learningLoad) {
    const pending = fetchMyLearning().finally(() => { if (learningLoad === pending) learningLoad = null; });
    learningLoad = pending;
  }
  return learningLoad;
}
async function fetchMyLearning() {
  const session = STATE;
  const user = me();
  if (!user || isStaff(user) || !window.API) return;
  const result = await API.getMyLearning();
  if (STATE !== session || me()?.id !== user.id) return;
  learningLoadedAt = Date.now();
  if (!result || !Array.isArray(result.items)) {
    learningLoadError = 'Could not load My Learning. Please try again.';
    return false;
  }
  learningLoadError = '';
  const items = result.items;
  STATE.learningHistory = result.completed || [];
  STATE.enrollments = STATE.enrollments || {};
  STATE.privateLinks = STATE.privateLinks || {};
  STATE.trainings = STATE.trainings || [];
  items.forEach(t => {
    STATE.enrollments[`${t.id}_${user.id}`] = { status: t.enrollmentStatus || 'joined' };
    if (!STATE.trainings.some(x => x.id === t.id)) STATE.trainings.push(t);
  });
  await Promise.all(items.map(async t => {
    const r = await API.getTrainingLink(t.id);
    if (STATE === session && me()?.id === user.id && r.ok) STATE.privateLinks[t.id] = r.link;
  }));
  return true;
}

// ── Training requests (owner decisions) ───────────────────────────────────────
// The course fields shared by a user's request and a staff post. The trainer's name, email
// and mobile are NOT asked: the server takes them from the account.
function trainingFieldsHtml({ staffPost = false } = {}) {
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  return `
    <div class="training-form">
      ${staffPost ? `<div><label class="auth-label">Trainer name *</label><input class="input" id="tf-trainer" maxlength="80" placeholder="e.g. HireTrainers Team"></div>` : ''}
      <div><label class="auth-label" for="tf-title">Course title *</label><input class="input" id="tf-title" maxlength="120" placeholder="e.g. AWS DevOps"></div>
      <section class="training-calendar" aria-label="Training calendar">
        <fieldset class="training-date-card" data-training-date-draft>
          <legend>New training date</legend>
          <label class="auth-label" for="tf-calendar">Calendar</label>
          <input class="input" id="tf-calendar" type="date" min="${today}" aria-label="Calendar date">
          ${trainingDateFieldsHtml('tf-draft')}
          <button type="button" class="btn btn-ghost" data-add-training-date>Add date</button>
        </fieldset>
        <p class="text-xs text-muted">Fill in each date, then select Add date. Open a saved date to review or edit it. Times are in IST.</p>
        <div data-training-dates class="training-date-list" aria-live="polite"></div>
        <p data-training-empty class="text-sm text-muted">No dates added yet.</p>
      </section>
      <div><label class="auth-label">LinkedIn profile ${staffPost ? '(optional)' : '*'}</label><input class="input" id="tf-linkedin" type="url" placeholder="https://www.linkedin.com/in/your-name"></div>
      <div><label class="auth-label">Demo video link (optional)</label><input class="input" id="tf-demo" type="url" placeholder="https://youtu.be/..."></div>
      <div><label class="auth-label">Course fee in ₹ * (0 = free)</label><input class="input" id="tf-fee" type="number" min="0" max="100000" step="1" placeholder="0"></div>
      ${staffPost ? `<div><label class="auth-label">Private session link (optional, only people who join see it)</label><input class="input" id="tf-link" type="url" placeholder="https://meet.google.com/..."></div>` : ''}
      <div class="text-xs text-muted">Times are India time (IST). Courses can run for up to 366 days.</div>
    </div>`;
}

function trainingDateFieldsHtml(id) {
  return `<label class="auth-label" for="${id}-description">Description *</label>
    <textarea class="input" id="${id}-description" data-session-field="description" rows="3" maxlength="5000" placeholder="What will be covered on this date?"></textarea>
    <label class="auth-label" for="${id}-assignment">Assignment (optional)</label>
    <textarea class="input" id="${id}-assignment" data-session-field="assignment" rows="2" maxlength="2000" placeholder="Assignment for this date"></textarea>
    <div class="auth-label">Time slot (IST) *</div>
    <div class="training-form-row">
      <div><label for="${id}-start">Starts</label><input class="input" id="${id}-start" type="time" data-session-field="startTime"></div>
      <div><label for="${id}-end">Ends</label><input class="input" id="${id}-end" type="time" data-session-field="endTime"></div>
    </div>`;
}

function wireTrainingSchedule(root, initial = []) {
  if (!root) return;
  const list = root.querySelector('[data-training-dates]');
  const picker = root.querySelector('#tf-calendar');
  const draft = root.querySelector('[data-training-date-draft]');
  const updateEmpty = () => { root.querySelector('[data-training-empty]').hidden = list.children.length > 0; };
  const add = item => {
    const date = item.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) { toast('Choose a calendar date first.', 'error'); return; }
    const existing = [...list.children].find(row => row.dataset.date === date);
    if (existing) { toast('This date is already added. Use its existing time slot.', 'error'); existing.open = true; existing.querySelector('textarea')?.focus(); return false; }
    if (list.children.length >= 366) { toast('You can add up to 366 dates.', 'error'); return; }
    const row = document.createElement('details');
    row.className = 'training-saved-date';
    row.dataset.date = date;
    const id = `tf-session-${date}`;
    const label = new Date(`${date}T12:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    row.innerHTML = `<summary>${escHtml(label)}</summary><div class="training-date-card">
      <button type="button" class="btn btn-ghost btn-sm training-date-remove" aria-label="Remove ${escHtml(label)}">Remove date</button>
      ${trainingDateFieldsHtml(id)}</div>`;
    for (const field of ['description', 'assignment', 'startTime', 'endTime']) row.querySelector(`[data-session-field="${field}"]`).value = item[field] || '';
    row.querySelector('button').addEventListener('click', () => { row.remove(); updateEmpty(); });
    const later = [...list.children].find(other => other.dataset.date > date);
    list.insertBefore(row, later || null);
    updateEmpty();
    return true;
  };
  initial.forEach(add);
  root.querySelector('[data-add-training-date]').addEventListener('click', () => {
    if (!picker.value || !picker.checkValidity()) { picker.reportValidity(); toast('Choose a valid date today or later.', 'error'); return; }
    const item = { date: picker.value };
    for (const field of ['description', 'assignment', 'startTime', 'endTime']) item[field] = draft.querySelector(`[data-session-field="${field}"]`).value.trim();
    if (!validTrainingSchedule([item])) return;
    if (!add(item)) return;
    picker.value = '';
    draft.querySelectorAll('[data-session-field]').forEach(input => { input.value = ''; });
  });
  updateEmpty();
}

function validTrainingSchedule(schedule) {
  if (!schedule.length) { toast('Add at least one training date.', 'error'); return false; }
  if (schedule.some(s => !s.description || !s.startTime || !s.endTime || s.endTime <= s.startTime)) {
    toast('Each date needs a description and one time slot with the end after the start.', 'error'); return false;
  }
  return true;
}

function legacyTrainingSchedule(course) {
  if (Array.isArray(course?.schedule)) return course.schedule;
  if (!course?.startDate || !course?.endDate) return [];
  const result = [];
  for (let at = Date.parse(`${course.startDate}T00:00:00Z`); at <= Date.parse(`${course.endDate}T00:00:00Z`) && result.length < 366; at += 86400000) {
    // The old single description goes on the first day only; copying it to every day could
    // make a long course too large to approve.
    result.push({ date: new Date(at).toISOString().slice(0, 10), description: result.length ? 'Continued from day 1.' : course.content || '', assignment: '', startTime: course.startTime, endTime: course.endTime });
  }
  return result;
}

function readTrainingFields(root = document.querySelector('.training-form')) {
  const v = id => (root?.querySelector(`#${id}`)?.value || '').trim();
  const draft = root?.querySelector('[data-training-date-draft]');
  if (v('tf-calendar') || [...(draft?.querySelectorAll('[data-session-field]') || [])].some(input => input.value.trim())) {
    toast('Select Add date to save the date you are entering before submitting.', 'error');
    draft?.querySelector('[data-add-training-date]')?.focus();
    return null;
  }
  const schedule = [...(root?.querySelectorAll('[data-training-dates] > details') || [])].map(row => {
    const item = { date: row.dataset.date };
    for (const field of ['description', 'assignment', 'startTime', 'endTime']) item[field] = row.querySelector(`[data-session-field="${field}"]`).value.trim();
    return item;
  }).sort((a, b) => a.date.localeCompare(b.date));
  return {
    trainerName: v('tf-trainer'),
    title: v('tf-title'),
    linkedinUrl: v('tf-linkedin'),
    demoUrl: v('tf-demo'),
    schedule,
    content: schedule.map(s => `${s.date}: ${s.description}`).join('\n').slice(0, 5000),
    feeInr: v('tf-fee') === '' ? NaN : Number(v('tf-fee')),
    startDate: schedule[0]?.date || '',
    endDate: schedule.at(-1)?.date || '',
    startTime: schedule[0]?.startTime || '',
    endTime: schedule.at(-1)?.endTime || '',
    sessionLink: v('tf-link')
  };
}

function showTrainingRequestForm() {
  const user = me();
  showModal({
    title: 'Request to run a training',
    body: `
      <div class="text-sm text-muted" style="margin-bottom:10px;">Staff review every request. Your account details are included with your request.</div>
      ${trainingFieldsHtml()}`,
    actions: [
      {
        id: 'send',
        label: 'Send request',
        cls: 'btn-primary',
        fn: async () => {
          const f = readTrainingFields(document.querySelector('.modal-overlay:last-of-type .training-form'));
          if (!f) return false;
          if (!validTrainingSchedule(f.schedule)) return false;
          if (!f.title || !f.linkedinUrl || !f.content || Number.isNaN(f.feeInr) || !f.startDate || !f.endDate || !f.startTime || !f.endTime) {
            toast('Please fill in every field marked *.', 'error');
            return false;
          }
          const res = await API.submitTrainingRequest(f);
          if (!res.ok) { toast(res.error, 'error'); return false; }
          toast('Request sent. Staff will review it and you will get a notification.', 'success');
        }
      },
      { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
    ]
  });
  wireTrainingSchedule(document.querySelector('.modal-overlay:last-of-type .training-form'));
}

const TRAINING_REQUEST_STATUS = { pending: 'Waiting for review', approved: 'Approved', rejected: 'Not approved' };

function trainingRequestSummaryHtml(r, { forStaff = false } = {}) {
  if (r.courseDeletedAt) return `<div class="treq-card"><div class="treq-top"><strong>${escHtml(r.title)}</strong><span class="treq-status ${r.status}">${TRAINING_REQUEST_STATUS[r.status] || r.status}</span></div><div class="text-sm text-muted">Course finished. Course content has been removed.</div></div>`;
  return `
    <div class="treq-card">
      <div class="treq-top">
        <strong>${escHtml(r.title)}</strong>
        <span class="treq-status ${r.status}">${TRAINING_REQUEST_STATUS[r.status] || r.status}</span>
      </div>
      ${forStaff ? `<div class="treq-line"><span>Trainer</span>${escHtml(r.trainerName || '—')} · ${escHtml(r.trainerEmail || '—')} · ${escHtml(r.trainerPhone || 'no mobile')}</div>` : ''}
      <div class="treq-line"><span>When</span>${escHtml(r.startDate)} to ${escHtml(r.endDate)}${r.schedule?.length ? ` · ${r.schedule.length} selected dates` : `, ${escHtml(r.startTime)}–${escHtml(r.endTime)} IST`}</div>
      <div class="treq-line"><span>Fee</span>${Number(r.feeInr) > 0 ? `₹${Number(r.feeInr).toLocaleString('en-IN')}` : 'Free'}</div>
      <div class="treq-line"><span>LinkedIn</span>${r.linkedinUrl ? `<a href="${escHtml(r.linkedinUrl)}" target="_blank" rel="noopener noreferrer">${escHtml(r.linkedinUrl)}</a>` : '—'}</div>
      <div class="treq-line"><span>Demo video</span>${r.demoUrl ? `<a href="${escHtml(r.demoUrl)}" target="_blank" rel="noopener noreferrer">${escHtml(r.demoUrl)}</a>` : '—'}</div>
      ${r.schedule?.length ? r.schedule.map(s => `<div class="treq-content"><strong>${escHtml(s.date)} · ${escHtml(s.startTime)}–${escHtml(s.endTime)} IST</strong><div>Description: ${readMoreHtml(s.description)}</div>${s.assignment ? `<div>Assignment: ${readMoreHtml(s.assignment)}</div>` : ''}</div>`).join('') : `<div class="treq-content">${readMoreHtml(r.content)}</div>`}
      ${r.status === 'rejected' && r.rejectReason ? `<div class="treq-line"><span>Reason</span>${escHtml(r.rejectReason)}</div>` : ''}
    </div>`;
}

let requestPanelLoading = false;
async function loadTrainingRequestPanel(fetch) {
  if (requestPanelLoading || [...document.querySelectorAll('.modal-title')].some(el =>
    el.textContent === 'My training requests' || el.textContent.startsWith('Training requests ('))) return null;
  requestPanelLoading = true;
  try { return await fetch(); } finally { requestPanelLoading = false; }
}
async function showMyTrainingRequests() {
  const res = await loadTrainingRequestPanel(() => API.getMyTrainingRequests());
  if (!res) return;
  if (!res.ok) { toast(res.error, 'error'); return; }
  showModal({
    title: 'My training requests',
    body: res.requests.length
      ? res.requests.map(r => trainingRequestSummaryHtml(r)).join('')
      : '<div class="text-sm text-muted">You have not sent any training requests yet.</div>',
    actions: [{ id: 'close', label: 'Close', cls: 'btn-ghost' }]
  });
}

// Staff: review requests. Approve publishes the training; reject needs a reason.
async function showStaffTrainingRequests(previous = [], cursor = null) {
  // This function is also registered directly as a click handler.
  if (!Array.isArray(previous)) previous = [];
  const res = await loadTrainingRequestPanel(() => API.getTrainingRequests(cursor));
  if (!res) return;
  if (!res.ok) { toast(res.error, 'error'); return; }
  const requests = [...new Map([...previous, ...res.requests].map(r => [r.id, r])).values()];
  const waiting = requests.filter(r => r.status === 'pending');
  const done = requests.filter(r => r.status !== 'pending');
  if (previous.length) document.querySelectorAll('.modal-overlay').forEach(o => o.remove());
  showModal({
    title: `Training requests (${waiting.length} waiting)`,
    body: `
      ${waiting.length ? waiting.map(r => `
        ${trainingRequestSummaryHtml(r, { forStaff: true })}
        <div class="treq-actions">
          <button class="btn btn-sm btn-primary treq-approve" data-rid="${escHtml(r.id)}">Approve</button>
          <button class="btn btn-sm btn-ghost treq-reject" data-rid="${escHtml(r.id)}">Reject</button>
        </div>`).join('') : '<div class="text-sm text-muted">No requests are waiting.</div>'}
      ${done.length ? `<div class="group-section-label" style="padding-left:0;">Decided recently</div>${done.map(r => trainingRequestSummaryHtml(r, { forStaff: true })).join('')}` : ''}`,
    actions: [
      ...(res.nextCursor ? [{ id: 'more', label: 'Load more requests', cls: 'btn-ghost', fn: async () => {
        await showStaffTrainingRequests(requests, res.nextCursor);
        return false;
      } }] : []),
      { id: 'close', label: 'Close', cls: 'btn-ghost' }
    ]
  });
  const reopen = () => { document.querySelectorAll('.modal-overlay').forEach(o => o.remove()); showStaffTrainingRequests(); };
  // Approve opens the New training form filled in from the request; staff fill in the rest and publish.
  document.querySelectorAll('.treq-approve').forEach(btn => btn.addEventListener('click', () => {
    const req = waiting.find(r => r.id === btn.dataset.rid);
    if (!req) return;
    document.querySelectorAll('.modal-overlay').forEach(o => o.remove());
    approvingTrainingRequest = req;
    editingTrainingId = null;
    currentView = 'post_training';
    if (isSuperAdmin(me())) staffSubTab = 'post_training';
    updateImmersiveMode();
    render();
  }));
  document.querySelectorAll('.treq-reject').forEach(btn => btn.addEventListener('click', () => {
    showModal({
      title: 'Reject request',
      body: `<label class="auth-label">Reason for the trainer (required)</label>
        <textarea class="input auto-grow" id="treq-reason" rows="2" maxlength="500" style="width:100%;box-sizing:border-box;"></textarea>`,
      actions: [
        { id: 'ok', label: 'Reject', cls: 'btn-danger', fn: async () => {
          const reason = (document.getElementById('treq-reason')?.value || '').trim();
          if (reason.length < 3) { toast('Give the trainer a reason.', 'error'); return false; }
          const r = await API.decideTrainingRequest(btn.dataset.rid, 'reject', { reason });
          if (!r.ok) { toast(r.error, 'error'); return false; }
          toast('Rejected. The trainer was told the reason.', 'info');
          reopen();
        } },
        { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
      ]
    });
  }));
}

// Staff: add or change a training's private session link.
async function showTrainingLinkEditor(tid) {
  const training = (STATE.trainings || []).find(t => t.id === tid);
  if (!training) return;
  // Staff see the link that is saved now (it is not loaded with the trainings list).
  const current = await API.getTrainingLink(tid);
  if (!current.ok && !current.missing) { toast(current.error, 'error'); return; }
  STATE.privateLinks = STATE.privateLinks || {};
  STATE.privateLinks[tid] = current.ok ? current.link : '';
  showModal({
    title: `Session link: ${escHtml(training.title)}`,
    body: `<div class="text-sm text-muted" style="margin-bottom:8px;">Only people who joined, the trainer and staff can see it.</div>
      <input class="input" id="tlink-input" type="url" placeholder="https://meet.google.com/..." value="${escHtml((STATE.privateLinks || {})[tid] || '')}" style="width:100%;box-sizing:border-box;">`,
    actions: [
      { id: 'save', label: 'Save link', cls: 'btn-primary', fn: async () => {
        const link = (document.getElementById('tlink-input')?.value || '').trim();
        const r = await API.setTrainingLink(tid, link);
        if (!r.ok) { toast(r.error, 'error'); return false; }
        STATE.privateLinks = STATE.privateLinks || {};
        STATE.privateLinks[tid] = link;
        toast('Session link saved', 'success');
      } },
      { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
    ]
  });
}

function renderMyLearningView(main) {
  const user = me();
  if ((!learningLoadedAt || Date.now() - learningLoadedAt > 60000) && !learningLoad) {
    loadMyLearning().then(() => {
      if (main.isConnected && currentView === 'learning' && me()?.id === user.id) renderMyLearningView(main);
    });
  }
  if (learningLoadError) {
    main.innerHTML = `<div class="mylearning-container"><h1>My Learning</h1>
      <p class="text-sm text-muted">${escHtml(learningLoadError)}</p>
      <button class="btn btn-ghost" id="learning-retry">Try again</button></div>`;
    document.getElementById('learning-retry')?.addEventListener('click', () => {
      learningLoadedAt = 0;
      renderMyLearningView(main);
    });
    return;
  }

  // Paid trainings for current user
  const paidTrainings = (STATE.trainings || []).filter(t => isEnrolled(t.id, user.id));

  // Filter: Upcoming | Ongoing | Completed
  const now = Date.now();
  let displayed = paidTrainings.filter(t => {
    const next = getNextUpcomingSession(t);
    const isOngoing = (t.sessions || []).some(s => {
      const start = s.startAt;
      const end = s.endAt || (start + 2 * 3600000);
      return now >= start && now <= end;
    });
    const hasUpcoming = next && (next.endAt || next.startAt + 2 * 3600000) > now;
    if (learningFilter === 'ongoing') {
      return isOngoing || t.status === 'ongoing';
    } else if (learningFilter === 'completed') {
      return (!hasUpcoming && !isOngoing) || t.status === 'completed';
    } else { // 'upcoming'
      return hasUpcoming && !isOngoing;
    }
  });

  // Trainings already deleted after their final session: only the
  // title and dates are kept, shown under "Completed" (owner decision).
  const history = learningFilter === 'completed'
    ? (STATE.learningHistory || []).filter(h => !displayed.some(t => t.id === h.trainingId))
    : [];

  main.innerHTML = `
    <div class="mylearning-container">
      <div class="mylearning-header">
        <h1 class="mylearning-title">My Learning</h1>
        <p class="mylearning-desc">Access your enrolled courses, live session links, and schedules.</p>
      </div>

      <div class="mylearning-tabs-wrap">
        <div class="mylearning-tabs-scroll" role="tablist" aria-label="Learning filters">
          <button class="training-filter-chip ${learningFilter === 'upcoming' ? 'active' : ''}" data-lfilter="upcoming" role="tab" aria-selected="${learningFilter === 'upcoming'}">Upcoming</button>
          <button class="training-filter-chip ${learningFilter === 'ongoing' ? 'active' : ''}" data-lfilter="ongoing" role="tab" aria-selected="${learningFilter === 'ongoing'}">Ongoing</button>
          <button class="training-filter-chip ${learningFilter === 'completed' ? 'active' : ''}" data-lfilter="completed" role="tab" aria-selected="${learningFilter === 'completed'}">Completed</button>
        </div>
      </div>

      <div id="mylearning-list-mount">
        ${displayed.length === 0 && history.length === 0 ? `
          <div style="text-align:center; padding:60px 20px; background:var(--surface); border:1px solid var(--border); border-radius:16px;">
            <div style="font-size:36px; margin-bottom:12px;">📚</div>
            <div style="font-size:16px; font-weight:700; color:var(--text); margin-bottom:6px;">${paidTrainings.length || (STATE.learningHistory || []).length ? `No ${learningFilter} courses` : 'You have not enrolled in anything yet'}</div>
            <div style="font-size:13px; color:var(--muted); max-width:320px; margin:0 auto 18px;">
              Explore live seminars by expert trainers and take your cloud & AI engineering skills to the next level.
            </div>
            <button class="btn btn-primary btn-sm" id="btn-browse-trainings-empty">Browse Trainings</button>
          </div>
        ` : displayed.map(t => renderMyLearningCardHTML(t, user)).join('') + history.map(learningHistoryCardHtml).join('')}
      </div>
    </div>
  `;

  // Attach filter toggles
  main.querySelectorAll('.training-filter-chip[data-lfilter]').forEach(btn => {
    btn.addEventListener('click', () => {
      learningFilter = btn.dataset.lfilter;
      renderMyLearningView(main);
    });
  });

  document.getElementById('btn-browse-trainings-empty')?.addEventListener('click', () => {
    navigateTo('#/trainings');
  });

  // Attach card event buttons
  main.querySelectorAll('.btn-learn-desc').forEach(btn => {
    btn.addEventListener('click', () => {
      const tid = btn.dataset.id;
      navigateTo('#/trainings/' + tid);
    });
  });

  main.querySelectorAll('.btn-learn-copy').forEach(btn => {
    btn.addEventListener('click', () => {
      const link = btn.dataset.link;
      if (link) {
        if (navigator.clipboard) navigator.clipboard.writeText(link).catch(() => {});
        toast('Session link copied to clipboard!', 'success');
      }
    });
  });
}

function learningHistoryCardHtml(h) {
  const fmt = d => { const ms = Date.parse(`${d}T00:00:00+05:30`); return Number.isNaN(ms) ? escHtml(d || '') : formatISTDate(ms); };
  const time = h.startTime && h.endTime ? ` · ${escHtml(h.startTime)} – ${escHtml(h.endTime)} IST` : '';
  return `
    <div class="learning-history-card">
      <div class="learning-history-top">
        <div class="learning-history-title">${escHtml(h.title || 'Training')}</div>
        <span class="chip-status-completed">Completed</span>
      </div>
      ${h.trainerName ? `<div class="learning-history-line">Taught by ${escHtml(h.trainerName)}</div>` : ''}
      <div class="learning-history-line">${fmt(h.startDate)} to ${fmt(h.endDate)}${time}</div>
    </div>`;
}

function renderMyLearningCardHTML(t, user) {
  const nextSession = getNextUpcomingSession(t);
  const now = Date.now();
  const nextStart = nextSession ? nextSession.startAt : null;
  const isLive = nextSession && now >= nextStart && now <= (nextSession.endAt || nextStart + 2 * 3600000);
  const isUpcoming = nextSession && now < nextStart;
  const isLiveOrUpcoming15m = nextSession && now >= (nextStart - 15 * 60000) && now <= (nextSession.endAt || nextStart + 2 * 3600000);

  // Status chip
  let statusChip = '<span class="chip-status-completed">Completed</span>';
  if (isLive) {
    statusChip = '<span class="chip-status-live">Live now</span>';
  } else if (isUpcoming) {
    statusChip = '<span class="chip-status-upcoming">Upcoming</span>';
  }

  // Countdown & Progress
  const countdownText = isLive ? 'Live now' : nextSession ? formatSessionCountdown(nextSession.startAt, sessionLength(nextSession)) : 'Course ended';
  const sessions = t.sessions || [];
  const completedCount = sessions.filter(s => (s.endAt || s.startAt + 2 * 3600000) < now).length;
  const totalCount = sessions.length;
  const currentSessionIndex = Math.min(totalCount, completedCount + 1);

  // Private Link
  const realLink = getTrainingPrivateLink(t.id, user.id);
  const initials = ((t.trainer?.name || 'HT').split(' ').map(n => n[0]).join('').slice(0, 2)).toUpperCase();
  const hasPhoto = Boolean(t.trainer?.photoUrl && !t.trainer.photoUrl.startsWith('data:image/svg+xml'));

  const calendarSvg16 = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" style="width:16px; height:16px; flex-shrink:0;"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>`;
  const descSvg16 = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" style="width:16px; height:16px; flex-shrink:0;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
  const joinSvg16 = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" style="width:16px; height:16px; flex-shrink:0;"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`;
  const copySvg16 = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" style="width:16px; height:16px; flex-shrink:0;"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;

  return `
    <div class="learning-card" data-id="${t.id}" data-join-open="${Boolean(isLiveOrUpcoming15m)}">
      <div class="learning-card-top">
        <div class="learning-thumb-wrap">
          ${hasPhoto ? `
            <img class="learning-thumb" src="${escHtml(t.trainer.photoUrl)}" alt="${escHtml(t.title)}" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';">
            <div class="learning-thumb-placeholder" style="display:none;">${escHtml(initials)}</div>
          ` : `
            <div class="learning-thumb-placeholder">${escHtml(initials)}</div>
          `}
        </div>

        <div class="learning-content">
          <div class="learning-title-row">
            <h2 class="learning-title">${escHtml(t.title)}</h2>
            ${statusChip}
          </div>

          <div class="learning-trainer">Trainer: <strong>${escHtml(t.trainer?.name || 'Lead Trainer')}</strong></div>

          ${nextSession ? `
            <div class="learning-next-session-line">
              ${calendarSvg16}
              <span>Next session: ${formatISTDate(nextSession.startAt)}, ${nextSession.startStr || formatISTTime(nextSession.startAt)} IST · <span class="learning-countdown-text">${countdownText}</span></span>
            </div>
          ` : ''}

          <div class="learning-session-progress">Session ${currentSessionIndex} of ${totalCount}</div>

          <!-- Action Buttons -->
          <div class="learning-actions-row">
            <button class="btn btn-ghost btn-learn-desc" data-id="${t.id}">
              ${descSvg16}
              <span>Description</span>
            </button>

            ${realLink ? `
              ${isLiveOrUpcoming15m ? `
                <a href="${escHtml(realLink)}" target="_blank" rel="noopener noreferrer" class="btn btn-green btn-learn-join">
                  ${joinSvg16}
                  <span>Join Session</span>
                </a>
              ` : `
                <button class="btn btn-ghost" disabled style="opacity:0.6; cursor:not-allowed;" title="Link opens 15 minutes before session kickoff">
                  Opens 15m before session
                </button>
              `}

              <button class="btn btn-ghost btn-learn-copy" data-link="${escHtml(realLink)}" title="Copy Session Link">
                ${copySvg16}
                <span>Copy Link</span>
              </button>
            ` : ''}
          </div>
        </div>
      </div>

      <!-- Session Timetable -->
      <div class="learning-timetable-box">
        <div class="timetable-title">Course Timetable</div>
        <div class="timetable-list">
          ${sessions.map((s, idx) => {
            const isPast = (s.endAt || s.startAt + 2 * 3600000) < now;
            return `
              <div class="timetable-row ${isPast ? 'past' : ''}">
                <div class="timetable-session-name">
                  <span class="timetable-num">#${idx + 1}</span>
                  <span class="timetable-title-text">${escHtml(s.title)}</span>
                </div>
                <div class="timetable-session-date">
                  ${calendarSvg16}
                  <span>${formatISTDate(s.startAt)}, ${s.startStr || formatISTTime(s.startAt)} IST</span>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    </div>
  `;
}

// ── 8. ME VIEW (USER HUB) ────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════════
// REFER & EARN PROGRAM (PART 2)
// ═══════════════════════════════════════════════════════════════════════════════
// Owner decisions (20 Dec 2026): a code based on the name, made once by the server; both
// people get 10 coins when the friend's email is verified; at most 20 rewards; counts only.
function renderReferAndEarnCard(user) {
  if (!user || isStaff(user)) return '';
  return `
  <div class="refer-card" id="refer-and-earn-card">
    <div class="refer-card-header">
      <div class="refer-card-title">
        ${ICONS.coin}
        <span>Refer & Earn</span>
      </div>
      <div style="font-size:12px; color:var(--muted);">Invite fellow trainers</div>
    </div>
    <div style="font-size:13px; color:var(--muted); line-height:1.5;" id="refer-rules">
      Share your code. When a friend signs up with it and verifies their email, you both get 10 coins (up to 20 friends).
    </div>

    <div class="refer-code-box">
      <div style="display:flex; flex-direction:column; flex:1; min-width:0;">
        <span style="font-size:10px; font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:0.05em;">Your Referral Code</span>
        <span class="refer-code-val" id="refer-code-display">Loading…</span>
      </div>
      <div style="display:flex; gap:6px; flex-shrink:0;">
        <button type="button" class="btn btn-sm btn-primary" id="refer-copy-code-btn" disabled style="padding:clamp(4px, 1vw, 6px) clamp(8px, 2vw, 12px); font-size:clamp(11px, 1.8vw, 12px); min-height:clamp(28px, 4vw, 32px); min-width:unset;">
          Copy Code
        </button>
        <button type="button" class="btn btn-sm btn-ghost" id="refer-copy-link-btn" disabled style="padding:clamp(4px, 1vw, 6px) clamp(8px, 2vw, 12px); font-size:clamp(11px, 1.8vw, 12px); min-height:clamp(28px, 4vw, 32px); min-width:unset;">
          Copy Link
        </button>
      </div>
    </div>

    <div class="refer-stats-row">
      <div class="refer-stat-cell">
        <div class="refer-stat-num" id="refer-joined-num">–</div>
        <div class="refer-stat-lbl">Friends joined</div>
      </div>
      <div class="refer-stat-cell">
        <div class="refer-stat-num" id="refer-rewarded-num">–</div>
        <div class="refer-stat-lbl">Rewarded</div>
      </div>
      <div class="refer-stat-cell">
        <div class="refer-stat-num" style="color:#16A34A;" id="refer-coins-num">–</div>
        <div class="refer-stat-lbl">Coins earned</div>
      </div>
    </div>
  </div>`;
}

async function bindReferCardEvents(user) {
  if (!user || isStaff(user) || !document.getElementById('refer-and-earn-card')) return;
  const res = await API.getMyReferral();
  const codeEl = document.getElementById('refer-code-display');
  if (!codeEl) return;   // the screen changed meanwhile
  if (!res.ok) { codeEl.textContent = '—'; toast(res.error, 'error'); return; }
  const code = res.code;
  codeEl.textContent = code;
  document.getElementById('refer-joined-num').textContent = res.joined;
  document.getElementById('refer-rewarded-num').textContent = `${res.rewarded}/${res.maxRewards}`;
  document.getElementById('refer-coins-num').textContent = `+${res.coinsEarned}`;
  if (res.rewarded >= res.maxRewards) {
    document.getElementById('refer-rules').textContent =
      `You reached ${res.maxRewards} rewards. Friends who join with your code still get their ${res.bonus} coins.`;
  }

  const copied = (btn, text, message) => {
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).catch(() => {});
    const origHTML = btn.innerHTML;
    btn.innerHTML = `${ICONS.check} Copied!`;
    setTimeout(() => { btn.innerHTML = origHTML; }, 1500);
    toast(message, 'success');
  };
  const codeBtn = document.getElementById('refer-copy-code-btn');
  const linkBtn = document.getElementById('refer-copy-link-btn');
  [codeBtn, linkBtn].forEach(b => { if (b) b.disabled = false; });
  codeBtn?.addEventListener('click', e => copied(e.currentTarget, code, `Referral code ${code} copied`));
  linkBtn?.addEventListener('click', e => copied(e.currentTarget,
    `${window.location.origin}${window.location.pathname}#/auth/signup?ref=${code}`, 'Referral link copied'));
}

// ═══════════════════════════════════════════════════════════════════════════════
// REPORT SYSTEM MODAL (PART 3)
// ═══════════════════════════════════════════════════════════════════════════════
// People I blocked or muted (owner decision), loaded from the server once per sign-in.
let myPeopleList = { uid: null, people: [] };
async function loadMyPeopleList(force = false) {
  const user = me();
  if (!user) return [];
  if (!force && myPeopleList.uid === user.id) return myPeopleList.people;
  const res = await API.getMyBlockList();
  // A failed load is remembered too (failed: true), so screens do not ask again in a loop.
  myPeopleList = res.ok ? { uid: user.id, people: res.people } : { uid: user.id, people: myPeopleList.people || [], failed: true, error: res.error };
  return myPeopleList.people;
}
function personEntry(userId) {
  return myPeopleList.uid === me()?.id ? myPeopleList.people.find(p => p.userId === userId) : null;
}
const isBlockedPerson = userId => Boolean(personEntry(userId)?.blocked);
const isMutedPerson = userId => Boolean(personEntry(userId)?.muted);
function setPersonFlag(userId, flag, on, name) {
  const user = me();
  if (myPeopleList.uid !== user.id) myPeopleList = { uid: user.id, people: [] };
  let entry = myPeopleList.people.find(p => p.userId === userId);
  if (!entry) { entry = { userId, name: name || 'HireTrainers user', blocked: false, muted: false }; myPeopleList.people.push(entry); }
  entry[flag] = on;
  myPeopleList.people = myPeopleList.people.filter(p => p.blocked || p.muted);
}

// Me -> Blocked and muted people.
async function showBlockListModal() {
  const people = await loadMyPeopleList(true);
  if (myPeopleList.failed) {
    showModal({
      title: 'Blocked and muted people',
      body: `<div class="text-sm text-muted">${escHtml(myPeopleList.error || 'Could not load the list.')}</div>`,
      actions: [
        { id: 'retry', label: 'Try again', cls: 'btn-primary', fn: () => { showBlockListModal(); } },
        { id: 'close', label: 'Close', cls: 'btn-ghost' }
      ]
    });
    return;
  }
  const rows = people.map(p => `
    <div class="repost-pick-row">
      <div style="flex:1;min-width:0;">
        <div class="repost-pick-title">${escHtml(p.name)}</div>
        <div class="text-xs text-muted">${[p.blocked ? 'Blocked' : '', p.muted ? 'Muted' : ''].filter(Boolean).join(' · ')}</div>
      </div>
      ${p.muted ? `<button class="btn btn-sm btn-ghost people-unmute" data-uid="${escHtml(p.userId)}">Unmute</button>` : ''}
      ${p.blocked ? `<button class="btn btn-sm btn-primary people-unblock" data-uid="${escHtml(p.userId)}">Unblock</button>` : ''}
    </div>`).join('');
  showModal({
    title: 'Blocked and muted people',
    body: people.length ? rows : '<div class="text-sm text-muted">You have not blocked or muted anyone. You can do this from a chat\'s ⋮ menu.</div>',
    actions: [{ id: 'close', label: 'Close', cls: 'btn-ghost' }]
  });
  document.querySelectorAll('.people-unblock, .people-unmute').forEach(btn => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      const unblock = btn.classList.contains('people-unblock');
      const res = unblock ? await API.setBlocked(btn.dataset.uid, false) : await API.setMuted(btn.dataset.uid, false);
      if (!res.ok) { toast(res.error, 'error'); btn.disabled = false; return; }
      setPersonFlag(btn.dataset.uid, unblock ? 'blocked' : 'muted', false);
      btn.closest('.modal-overlay')?.remove();
      toast(unblock ? 'Unblocked' : 'Unmuted', 'info');
      showBlockListModal();
    });
  });
}

// Jobs only: chats cannot be reported (owner rule, 1 Jan 2027).
function showReportModal({ jobId }) {
  const targetType = 'job';
  const title = 'Report Job Posting';

  const bodyHtml = `
    <div style="font-size:13px; color:var(--muted); margin-bottom:14px; line-height:1.5;">
      Please report postings that contain fraudulent information, suspicious contact requests, or violate community policies.
    </div>

    <div style="margin-bottom:12px;">
      <label style="display:block; font-size:12px; font-weight:700; color:var(--text); margin-bottom:4px;">
        Reason for Report <span style="color:#EF4444;">*</span>
      </label>
      <select id="report-category-select" class="input" style="width:100%; box-sizing:border-box;">
        <option value="">-- Select a reason --</option>
        <option value="Spam or unwanted advertising">Spam or unwanted advertising</option>
        <option value="Harassment or abusive conduct">Harassment or abusive conduct</option>
        <option value="Payment fraud or scam">Payment fraud or scam</option>
        <option value="Misleading job description">Misleading job description</option>
        <option value="Other community violation">Other community violation</option>
      </select>
    </div>

    <div style="margin-bottom:12px;">
      <label style="display:block; font-size:12px; font-weight:700; color:var(--text); margin-bottom:4px;">
        Additional Details (optional)
      </label>
      <textarea id="report-details-input" class="input" rows="3" placeholder="Provide extra details to help staff investigate..." style="width:100%; box-sizing:border-box;"></textarea>
    </div>

  `;

  showModal({
    title,
    body: bodyHtml,
    actions: [
      { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' },
      {
        id: 'submit',
        label: 'Submit Report',
        cls: 'btn-bad',
        fn: async () => {
          const cat = document.getElementById('report-category-select')?.value;
          const det = document.getElementById('report-details-input')?.value.trim();

          if (!cat) {
            toast('Please select a reason for the report', 'error');
            return false;
          }

          const res = await API.submitReport({ targetType, jobId, category: cat, details: det });
          if (!res.ok) {
            toast(res.error || 'Failed to submit report', 'error');
            return false;
          }
          toast(res.alreadyReported
            ? 'You already reported this. Our staff will review it.'
            : 'Report sent. Our staff will review it.', 'success');
        }
      }
    ]
  });
}
function renderMeView(main) {
  const user = me();
  const userIsAdmin = isAdmin(user);
  const initials = (user.displayName || 'HT').split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2);
  const myLedger = (STATE.ledger || []).filter(l => l.userId === user.id).sort((a, b) => b.at - a.at).slice(0, 15);
  const isKycVerified = isKycVerifiedUser(user);

  main.innerHTML = `
    <div class="me-container">
      <!-- User Hero Card -->
      <div class="me-user-hero">
        <div class="me-avatar-circle" id="me-hero-avatar-btn" style="cursor:pointer;" title="Edit Profile & Avatar">
          ${user.photo ? `<img src="${escHtml(user.photo)}" alt="Avatar">` : `<span>${initials}</span>`}
        </div>
        <div style="flex:1;">
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <span style="font-size:18px; font-weight:800; color:var(--text);">${escHtml(user.displayName)}${verifiedTick(user)}</span>
            <span class="role-pill ${user.role || 'user'}">${user.role || 'user'}</span>
          </div>
          <div style="font-size:12px; color:var(--muted); margin-top:2px;">${escHtml(user.email)} · ${escHtml(user.handle)}</div>

          <!-- KYC Verified Status Badge (staff skip KYC) -->
          <div>
            ${isStaff(user) ? '' : isKycVerified ? `
              <span class="me-badge-kyc-verified">${verifiedTick()} Verified</span>
            ` : `
              <button class="me-badge-kyc-unverified" id="me-kyc-start-btn" style="border:none; cursor:pointer;" title="Optional: verify your identity to get the verified badge">
                ${ICONS.shield} Get the verified badge (optional)
              </button>
            `}
          </div>
        </div>
      </div>

      ${!isSuperAdmin(user) ? `
      <!-- Refer & Earn Card (User & Admin Only) -->
      ${renderReferAndEarnCard(user)}

      <!-- Quick Nav Sections -->
      <div class="me-nav-card">
        <button class="me-nav-item" id="me-nav-profile">
          <div class="me-nav-item-left">
            ${ICONS.user}
            <span>Edit Profile & Avatar</span>
          </div>
          <span>&rarr;</span>
        </button>
        <button class="me-nav-item" id="me-nav-blocked">
          <div class="me-nav-item-left">
            ${ICONS.shield}
            <span>Blocked and muted people</span>
          </div>
          <span>&rarr;</span>
        </button>

        ${!isStaff(user) ? `<button class="me-nav-item" id="me-nav-drive">
          <div class="me-nav-item-left">
            ${ICONS.folder}
            <span>Drive (Cloud Resumes & Documents)</span>
          </div>
          <span>&rarr;</span>
        </button>` : ''}

        ${userIsAdmin ? `
          <button class="me-nav-item" id="me-nav-staff" style="color:var(--primary);">
            <div class="me-nav-item-left">
              ${ICONS.shield}
              <span>Staff Moderation & Tools</span>
            </div>
            <span>&rarr;</span>
          </button>
        ` : ''}
      </div>

      <!-- Wallet & Coins Box -->
      <div class="me-nav-card me-wallet-card">
        <div class="me-wallet-top-row">
          <div>
            <div class="me-wallet-label">Wallet Balance</div>
            <div class="me-wallet-balance">
              ${ICONS.coin}
              <span>${user.coins || 0} Coins</span>
            </div>
          </div>
          <button class="btn btn-primary btn-sm me-buy-btn" id="me-buy-coins-btn">Buy coins</button>
        </div>

        <div class="me-trans-header">Recent Transactions</div>
        <div class="me-trans-list">
          ${myLedger.length === 0 ? `
            <div class="me-trans-empty">No coin transactions yet</div>
          ` : myLedger.map(l => `
            <div class="me-trans-item">
              <div>
                <div class="me-trans-title">${escHtml(l.note || l.type)}</div>
                <div class="me-trans-date">${formatISTDate(l.at)}</div>
              </div>
              <div class="me-trans-amount ${l.amount > 0 ? 'positive' : ''}">
                ${l.amount > 0 ? '+' : ''}${l.amount}
              </div>
            </div>
          `).join('')}
        </div>
      </div>
      ` : `
      <!-- Super-Admin Settings (No wallet, no coins, no drive) -->
      <div class="me-nav-card">
        <div style="padding:16px; font-size:13px; color:var(--muted); line-height:1.5;">
          Super-Admin account has system-wide governance access. Personal file drive, financial wallet, and coin balances are disabled for this administrative role.
        </div>
      </div>
      `}

      <!-- Settings, Demo Reset & Sign Out -->
      <div class="me-nav-card">
        <button class="me-nav-item" id="me-toggle-theme-item">
          <div class="me-nav-item-left">
            ${currentTheme === 'dark' ? ICONS.sun : ICONS.moon}
            <span>Switch Theme (${currentTheme === 'dark' ? 'Light mode' : 'Dark mode'})</span>
          </div>
          <span>&rarr;</span>
        </button>

        <button class="me-nav-item" id="me-signout-item" style="color:#EF4444;">
          <div class="me-nav-item-left">
            ${ICONS.back}
            <span>Sign Out</span>
          </div>
          <span>&rarr;</span>
        </button>
      </div>
    </div>
  `;

  // Attach Me handlers
  bindReferCardEvents(user);

  document.getElementById('me-kyc-start-btn')?.addEventListener('click', () => {
    showKycEnrollSheet();
  });
  document.getElementById('me-nav-blocked')?.addEventListener('click', showBlockListModal);
  document.getElementById('me-nav-profile')?.addEventListener('click', () => {
    currentView = 'profile';
    navigateTo('#/me/profile');
  });
  document.getElementById('me-hero-avatar-btn')?.addEventListener('click', () => {
    currentView = 'profile';
    navigateTo('#/me/profile');
  });
  document.getElementById('me-nav-drive')?.addEventListener('click', () => {
    currentView = 'drive';
    navigateTo('#/drive');
  });
  document.getElementById('me-nav-staff')?.addEventListener('click', () => {
    currentView = 'staff';
    navigateTo('#/staff');
  });
  document.getElementById('me-buy-coins-btn')?.addEventListener('click', showWalletSheet);
  document.getElementById('me-toggle-theme-item')?.addEventListener('click', toggleTheme);
  document.getElementById('me-signout-item')?.addEventListener('click', doSignOut);
}

// ── 9. SUPER-ADMIN ME VIEW ───────────────────────────────────────────────────
function renderSuperAdminMeView(mount) {
  const user = me();
  mount.innerHTML = `
    <div style="padding:24px; max-width:540px; margin:0 auto;">
      <div class="list-pane-title" style="margin-bottom:8px;">Staff Account</div>
      <div id="sa-hero-avatar-card" style="background:var(--surface); border:1px solid var(--border); border-radius:16px; padding:20px; margin-bottom:18px; cursor:pointer;" title="Staff Profile Details">
        <div style="font-size:18px; font-weight:800; color:var(--text);">${escHtml(user.displayName)}</div>
        <div style="font-size:12px; color:var(--muted); margin-top:2px;">${escHtml(user.email)} · ${escHtml(user.handle)}</div>
        <div style="margin-top:10px;">
          <span class="role-pill superadmin">Super-admin</span>
        </div>
      </div>

      <!-- Quick moderation access (especially handy on mobile 5-tab bar) -->
      <div class="me-nav-card" style="margin-bottom:14px;">
        <div style="font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase; padding:10px 16px 4px;">Super-Admin Controls</div>
        <button class="me-nav-item" id="sa-nav-profile-item">
          <div class="me-nav-item-left">
            ${ICONS.user}
            <span>Staff Profile & Details</span>
          </div>
          <span>&rarr;</span>
        </button>
        <button class="me-nav-item" data-sa-tab="users">
          <div class="me-nav-item-left">
            ${ICONS.user}
            <span>Users</span>
          </div>
          <span>&rarr;</span>
        </button>
        <button class="me-nav-item" data-sa-tab="roles">
          <div class="me-nav-item-left">
            ${ICONS.shield}
            <span>Staff accounts</span>
          </div>
          <span>&rarr;</span>
        </button>
        <button class="me-nav-item" data-sa-tab="coins">
          <div class="me-nav-item-left">
            ${ICONS.coin}
            <span>Grant coins</span>
          </div>
          <span>&rarr;</span>
        </button>
        <button class="me-nav-item" data-sa-tab="reports">
          <div class="me-nav-item-left">
            <span style="font-size:15px;">🚩</span>
            <span>Reports</span>
          </div>
          <span>&rarr;</span>
        </button>
        <button class="me-nav-item" data-sa-tab="audit">
          <div class="me-nav-item-left">
            ${ICONS.log}
            <span>Audit Log</span>
          </div>
          <span>&rarr;</span>
        </button>
      </div>

      <div class="me-nav-card">
        <button class="me-nav-item" id="sa-theme-toggle">
          <div class="me-nav-item-left">
            ${currentTheme === 'dark' ? ICONS.sun : ICONS.moon}
            <span>Toggle Theme (${currentTheme})</span>
          </div>
          <span>&rarr;</span>
        </button>
        <button class="me-nav-item" id="sa-signout" style="color:#EF4444;">
          <div class="me-nav-item-left">
            ${ICONS.back}
            <span>Sign Out</span>
          </div>
          <span>&rarr;</span>
        </button>
      </div>
    </div>
  `;

  mount.querySelectorAll('.me-nav-item[data-sa-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.saTab;
      staffSubTab = tab;
      navigateTo('#/' + tab);
    });
  });

  document.getElementById('sa-hero-avatar-card')?.addEventListener('click', () => {
    staffSubTab = 'profile';
    navigateTo('#/me/profile');
  });
  document.getElementById('sa-nav-profile-item')?.addEventListener('click', () => {
    staffSubTab = 'profile';
    navigateTo('#/me/profile');
  });
  document.getElementById('sa-theme-toggle')?.addEventListener('click', toggleTheme);
  document.getElementById('sa-signout')?.addEventListener('click', doSignOut);
}

// ── 10. POST / EDIT TRAINING (FORM & PASTE-TEMPLATE PATHS) ───────────────────
function renderPostTrainingView(main) {
  const user = me();
  const req = approvingTrainingRequest;
  main.innerHTML = `
    <div style="flex:1; overflow-y:auto; padding:24px; max-width:720px; margin:0 auto; box-sizing:border-box; width:100%;">
      <div style="display:flex; align-items:center; gap:8px; margin-bottom:18px;">
        <button class="chat-inline-back-btn" id="post-training-back-btn" aria-label="Back to Trainings" title="Back to Trainings">${ICONS.back}</button>
        <div>
          <h1 style="font-size:clamp(18px, 3.5vw, 22px); font-weight:800; color:var(--text); margin:0;">${req ? 'Approve and publish' : 'Publish a training'}</h1>
          <div style="font-size:13px; color:var(--muted);">${req
            ? `Filled in from ${escHtml(req.trainerName || 'the trainer')}'s request. Check it, add the rest and publish. The trainer is told when it is live.`
            : 'Staff can publish directly. Users send requests instead.'}</div>
        </div>
      </div>
      <div class="profile-card">${trainingFieldsHtml({ staffPost: true })}
        <button class="btn btn-primary" id="post-training-save" style="margin-top:14px;">${req ? 'Approve and publish' : 'Publish training'}</button>
      </div>
    </div>`;
  if (req) {
    const put = (id, value) => { const el = document.getElementById(id); if (el) el.value = value ?? ''; };
    put('tf-trainer', req.trainerName);
    const trainerInput = document.getElementById('tf-trainer');
    if (trainerInput) { trainerInput.readOnly = true; trainerInput.title = "From the trainer's account"; }
    put('tf-title', req.title);
    put('tf-linkedin', req.linkedinUrl);
    put('tf-demo', req.demoUrl);
    put('tf-fee', String(Number(req.feeInr) || 0));
    document.querySelectorAll('.training-form textarea.auto-grow').forEach(t => t.dispatchEvent(new Event('input')));
    document.getElementById('tf-link')?.focus();
  }
  wireTrainingSchedule(main.querySelector('.training-form'), req ? legacyTrainingSchedule(req) : []);
  const back = () => {
    approvingTrainingRequest = null;
    currentView = 'trainings';
    if (isSuperAdmin(user)) staffSubTab = 'trainings';
    updateImmersiveMode();
    navigateTo('#/trainings');
  };
  document.getElementById('post-training-back-btn')?.addEventListener('click', back);
  document.getElementById('post-training-save')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const f = readTrainingFields(main.querySelector('.training-form'));
    if (!f) return;
    if (!validTrainingSchedule(f.schedule)) return;
    if (!f.trainerName || !f.title || !f.content || Number.isNaN(f.feeInr) || !f.startDate || !f.endDate || !f.startTime || !f.endTime) {
      toast('Please fill in every field marked *.', 'error');
      return;
    }
    btn.disabled = true;
    if (req) {
      const { trainerName, sessionLink, ...course } = f;
      const r = await API.decideTrainingRequest(req.id, 'approve', { sessionLink, course });
      if (!r.ok) { btn.disabled = false; toast(r.error, 'error'); return; }
      const trainings = await API.getTrainings();
      if (Array.isArray(trainings)) STATE.trainings = trainings;
      if (sessionLink && r.trainingId) { STATE.privateLinks = STATE.privateLinks || {}; STATE.privateLinks[r.trainingId] = sessionLink; }
      btn.disabled = false;
      toast('Approved. The training is listed and the trainer was told.', 'success');
      back();
      return;
    }
    const res = await API.createTraining(f);
    btn.disabled = false;
    if (!res.ok) { toast(res.error, 'error'); return; }
    STATE.trainings = [...(STATE.trainings || []).filter(t => t.id !== res.training.id), res.training];
    if (f.sessionLink) { STATE.privateLinks = STATE.privateLinks || {}; STATE.privateLinks[res.training.id] = f.sessionLink; }
    toast('Training published', 'success');
    back();
  });
}

// Redraws without moving a reader who scrolled up in a group (new posts arrive at the bottom,
// so the same scroll position still shows the same posts). Near the bottom it follows new posts.
function keepGroupFeedScroll(redraw) {
  const before = document.getElementById('group-feed-container');
  const keep = before && before.scrollHeight - before.scrollTop - before.clientHeight > 80 ? before.scrollTop : null;
  redraw();
  const after = document.getElementById('group-feed-container');
  if (keep !== null && after) after.scrollTop = keep;
}

// ── Smart refresh (owner rule, 1 Jan 2027; docs/COST-PLAN-2027-01-01.md) ────────────────────
// Only the screen the person is looking at refreshes, and only while the browser tab is visible.
// Each screen has its own interval; when the person comes back to the tab or the screen after
// that interval has passed, it refreshes at once (otherwise it waits the remaining time).
// - Group feed: every 60 s; every 2 min after three quiet checks, back to 60 s on a new post
//   or when the person scrolls or types in the group. Shared server cache, so busy groups cost
//   the same per viewer however many posts arrive.
// - Groups list ("New" dots): every 3 min from the shared cache.
// - Applied / Posted / chat lists: only when this person's own "lists changed" marker moves
//   (applications, accept/reject, interviews; not chat messages), at most every 30 s. If the
//   live marker is unavailable, every 3 min instead.
// - My Learning and the staff Jobs list: every 3 min.
const SMART_REFRESH = { groupFeed: 60000, groupFeedQuiet: 120000, quietAfter: 3, interactionHold: 120000, groupsList: 180000, personalGap: 30000, personalFallback: 180000, learning: 180000, staffJobs: 180000 };
const smartRefresh = { quietChecks: 0, interactedAt: 0, personalDirty: false, personalAt: 0, listsChangedAt: 0, signalLive: false, learningAt: 0, busy: false, pendingRender: false };

function noteGroupInteraction() { smartRefresh.interactedAt = Date.now(); }
function groupFeedInterval() {
  const quiet = smartRefresh.quietChecks >= SMART_REFRESH.quietAfter && Date.now() - smartRefresh.interactedAt > SMART_REFRESH.interactionHold;
  return quiet ? SMART_REFRESH.groupFeedQuiet : SMART_REFRESH.groupFeed;
}
// The bell's live document carries listsChangedAt; a newer value marks this person's lists stale.
function noteListsChanged(at) {
  smartRefresh.signalLive = true;
  if (!at || at <= smartRefresh.listsChangedAt) return;
  const first = smartRefresh.listsChangedAt === 0;
  smartRefresh.listsChangedAt = at;
  if (first) return;                       // the first value only sets the starting point
  smartRefresh.personalDirty = true;
  applicationsAt = 0; listCache.myJobsAt = 0;   // the next visit loads fresh
  smartRefreshTick();
}

// What the current screen needs: [name, due?, refresh()] entries.
function smartScreenTasks(now) {
  const view = currentView, staffView = view === 'staff' ? staffSubTab : view, tasks = [];
  if (staffView === 'groups') {
    tasks.push(['groupsList', now - (listCache.groupsAt || 0) >= SMART_REFRESH.groupsList, () => ensureGroups({ force: true })]);
    const gid = view === 'staff' ? staffSelectedGroupId : selectedGroupId;
    const searching = typeof groupSearch !== 'undefined' && groupSearch;
    if (gid && !searching) {
      const at = listCache.groupFeeds[gid]?.at || 0;
      tasks.push(['groupFeed', now - at >= groupFeedInterval(), async () => {
        const changed = await ensureGroupFeed(gid, { force: true });
        smartRefresh.quietChecks = changed ? 0 : smartRefresh.quietChecks + 1;
        return changed;
      }]);
    }
  } else if (view === 'staff' && staffSubTab === 'jobs') {
    tasks.push(['staffJobs', now - (listCache.jobsPage?.at || 0) >= SMART_REFRESH.staffJobs, () => ensureJobsPage({ force: true })]);
  } else if ((view === 'jobs' && jobsSegment !== 'dms') || ['postings', 'applications', 'chat'].includes(view)) {
    // The 30-second limit counts from the last personal reload, not from the data's age (a change
    // marks the data stale at once, so the next visit elsewhere also loads fresh).
    const due = smartRefresh.personalDirty
      ? now - smartRefresh.personalAt >= SMART_REFRESH.personalGap
      : !smartRefresh.signalLive && now - (applicationsAt || 0) >= SMART_REFRESH.personalFallback;
    tasks.push(['personal', due, async () => {
      smartRefresh.personalDirty = false;
      smartRefresh.personalAt = Date.now();
      const changes = [await ensureApplications({ force: true })];
      if (view === 'postings' || jobsSegment === 'posted') changes.push(await ensureMyJobs({ force: true }));
      return changes.some(Boolean);
    }]);
  } else if (view === 'learning') {
    tasks.push(['learning', now - smartRefresh.learningAt >= SMART_REFRESH.learning, async () => {
      smartRefresh.learningAt = Date.now();
      const before = JSON.stringify([STATE.enrollments, STATE.privateLinks, STATE.learningHistory]);
      await loadMyLearning();
      return before !== JSON.stringify([STATE.enrollments, STATE.privateLinks, STATE.learningHistory]);
    }]);
  }
  return tasks;
}

async function smartRefreshTick() {
  const user = me();
  const editing = () => Boolean(document.querySelector('.modal-overlay, .enroll-sheet-overlay, details[open]') ||
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName));
  if (!user || document.hidden || smartRefresh.busy || slideoverOpen) return;
  const view = currentView;
  const due = smartScreenTasks(Date.now()).filter(([, isDue]) => isDue);
  if (!due.length && !smartRefresh.pendingRender) return;
  smartRefresh.busy = true;
  try {
    for (const [, , run] of due) smartRefresh.pendingRender = Boolean(await run()) || smartRefresh.pendingRender;
    if (me()?.id !== user.id || currentView !== view) return;
    // DMs keep themselves current (live inbox and chat); open group search must not be replaced.
    const selfUpdating = (view === 'jobs' && jobsSegment === 'dms') || (typeof groupSearch !== 'undefined' && groupSearch);
    if (smartRefresh.pendingRender && !editing() && !slideoverOpen && view !== 'chat' && !selfUpdating) {
      smartRefresh.pendingRender = false;
      keepGroupFeedScroll(render);
    }
  } catch (error) {
    console.warn('Smart refresh failed:', error);
  } finally {
    smartRefresh.busy = false;
  }
}
setInterval(smartRefreshTick, 15000);
// Back on the tab: refresh at once whatever has gone past its interval.
document.addEventListener('visibilitychange', () => { if (!document.hidden) smartRefreshTick(); });
window.addEventListener('focus', () => smartRefreshTick());

// ── 11. LIVE COUNTDOWN TICKER ────────────────────────────────────────────────
setInterval(() => {
  if (currentView === 'learning') {
    let needsRedraw = false;
    document.querySelectorAll('.learning-card').forEach(card => {
      const tid = card.dataset.id;
      const training = (STATE.trainings || []).find(t => t.id === tid);
      if (training) {
        const next = getNextUpcomingSession(training);
        const cdEl = card.querySelector('.learning-countdown-text');
        if (cdEl && next) {
          cdEl.textContent = formatSessionCountdown(next.startAt, sessionLength(next));
          // The Join button opens 15 minutes before a session: redraw when that changes.
          const joinOpen = Date.now() >= next.startAt - 15 * 60000 && Date.now() <= next.endAt;
          if (card.dataset.joinOpen && card.dataset.joinOpen !== String(joinOpen)) needsRedraw = true;
        }
      }
    });
    if (needsRedraw) render();
  }
}, 60000);


