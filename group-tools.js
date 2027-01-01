/* Group actions: account preferences, WhatsApp-style search, and the existing info/exit flows. */
function groupMenuHtml(group, staff) {
  return `<div class="group-header-actions">
    <button class="group-tool-btn" type="button" data-group-search aria-label="Search this group" title="Search this group">${ICONS.search}</button>
    <details class="group-tools-menu"><summary class="group-tool-btn" aria-label="Group options" title="Group options"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg></summary>
      <div class="group-tools-items">
        <button type="button" data-group-action="info">${ICONS.users} Group info</button>
        <button type="button" data-group-action="search">${ICONS.search} Search</button>
        <button type="button" data-group-action="muted">${ICONS.bell} ${group.muted ? 'Unmute notifications' : 'Mute notifications'}</button>
        <button type="button" data-group-action="pinned"><span aria-hidden="true">📌</span> ${group.pinned ? 'Unpin group' : 'Pin group'}</button>
        ${staff ? '' : `<button type="button" class="danger" data-group-action="exit">${ICONS.back} Exit group</button>`}
      </div>
    </details></div>`;
}

function wireGroupTools(pane, gid) {
  const group = (STATE.groups || []).find(item => item.id === gid);
  if (!group) return;
  pane.querySelector('[data-group-search]')?.addEventListener('click', () => showGroupSearch(gid));
  pane.querySelectorAll('[data-group-action]').forEach(button => button.addEventListener('click', async () => {
    const menu = button.closest('details');
    menu.open = false;
    const action = button.dataset.groupAction;
    if (action === 'info') return showGroupInfo(gid);
    if (action === 'search') return showGroupSearch(gid);
    if (action === 'exit') return showExitGroup(gid);
    if (action === 'muted' && !group.muted) return showGroupMuteOptions(gid);
    if (pane.dataset.groupPreferenceBusy === '1') return;
    pane.dataset.groupPreferenceBusy = '1';
    await changeGroupPreference(gid, { [action]: !group[action] });
    delete pane.dataset.groupPreferenceBusy;
  }));
}

async function changeGroupPreference(gid, changes) {
  const session = STATE;
  const result = await API.setGroupPreferences(gid, changes);
  if (STATE !== session) return false;
  if (!result.ok) { toast(result.error, 'error'); return false; }
  const group = (STATE.groups || []).find(item => item.id === gid);
  if (group) Object.assign(group, { pinned: result.pinned, muted: result.muted, muteUntil: result.muteUntil });
  saveListCache();
  const main = document.getElementById('main-content');
  if (main && currentView === 'groups') keepGroupFeedScroll(() => renderGroupsView(main));
  toast(changes.pinned !== undefined ? result.pinned ? 'Group pinned' : 'Group unpinned' : result.muted ? 'Group notifications muted. Private chats stay on.' : 'Group notifications unmuted', 'success');
  return true;
}

function showGroupMuteOptions(gid) {
  showModal({ title: 'Mute notifications',
    body: `<p>Mute group activity. Private chats stay on.</p><div class="group-mute-options">${[['8h', '8 hours'], ['1w', '1 week'], ['always', 'Always']].map(([value,label]) => `<label><input type="radio" name="group-mute-duration" value="${value}" ${value === '8h' ? 'checked' : ''}> ${label}</label>`).join('')}</div>`,
    actions: [{ id: 'mute', label: 'Mute', cls: 'btn-primary', fn: () => {
      const root = [...document.querySelectorAll('.modal-overlay')].at(-1);
      return changeGroupPreference(gid, { muted: true, muteFor: root.querySelector('[name="group-mute-duration"]:checked').value });
    } }, { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }]
  });
}

document.addEventListener('click', event => {
  document.querySelectorAll('.group-tools-menu[open]').forEach(menu => { if (!menu.contains(event.target)) menu.open = false; });
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') document.querySelectorAll('.group-tools-menu[open]').forEach(menu => { menu.open = false; menu.querySelector('summary').focus(); });
});

function showExitGroup(gid) {
  const group = (STATE.groups || []).find(item => item.id === gid);
  if (!group || isStaff()) return;
  showModal({ title: 'Exit group',
    body: `Exit ${escHtml(group.name)}? You can join again later. Your jobs and applications stay as they are.`,
    actions: [{ id: 'exit', label: 'Exit group', cls: 'btn-danger', fn: async () => {
      const session = STATE;
      const result = await API.leaveGroup(gid);
      if (STATE !== session) return;
      if (!result.ok) { toast(result.error, 'error'); return false; }
      const fresh = await API.getGroups();
      if (STATE !== session) return;
      if (Array.isArray(fresh)) STATE.groups = fresh;
      else { toast('Group exited. Refresh to load the updated group list.', 'info'); listCache.groupsAt = 0; }
      delete listCache.groupFeeds[gid];
      saveListCache();
      const main = document.getElementById('main-content');
      if (main && currentView === 'groups') renderGroupsView(main);
      toast(`You left ${group.name}`, 'info');
    } }, { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }]
  });
}

/* ── WhatsApp-style group search (owner rule, 1 Jan 2027) ──────────────────────────────
   The search bar replaces the group header. The group's posts load once (200 per request)
   and results filter instantly as the person types: every word must appear somewhere in the
   post (title, text, skills, location, pay, poster or Job ID). Matches are highlighted and
   tapping a result jumps to that post in the group. */
let groupSearch = null;             // { gid, query, posts, chunk, done, loading, error, session }
const groupSearchCache = {};        // gid -> { posts, at } reused for 2 minutes
const GROUP_SEARCH_CACHE_MS = 2 * 60 * 1000;
const GROUP_SEARCH_SHOW = 50;

function showGroupSearch(gid) {
  const group = (STATE.groups || []).find(item => item.id === gid);
  if (!group || !isGroupMember(group)) return;
  const cached = groupSearchCache[gid];
  const fresh = cached && Date.now() - cached.at < GROUP_SEARCH_CACHE_MS;
  groupSearch = { gid, query: '', posts: fresh ? cached.posts : [], chunk: 0, done: Boolean(fresh), loading: false, error: '', session: STATE, shown: GROUP_SEARCH_SHOW };
  redrawGroupSearchPane(gid);
  if (!fresh) loadGroupSearchIndex();
  setTimeout(() => document.getElementById('group-search-box')?.focus(), 30);
}

function closeGroupSearch() {
  const gid = groupSearch?.gid;
  groupSearch = null;
  if (gid) redrawGroupSearchPane(gid);
}

function redrawGroupSearchPane(gid) {
  const pane = document.getElementById('groups-detail-pane');
  if (pane && selectedGroupId === gid) redrawKeepingFocus(() => renderNormalGroupFeed(pane, gid, 'bottom'));
}

async function loadGroupSearchIndex() {
  const state = groupSearch;
  if (!state || state.loading || state.done) return;
  state.loading = true;
  while (groupSearch === state && !state.done) {
    const response = await API.searchGroupJobs(state.gid, '', null, { index: true, chunk: state.chunk });
    if (groupSearch !== state || STATE !== state.session) return;
    if (!response.ok) { state.error = response.error; break; }
    const known = new Set(state.posts.map(job => job.id));
    state.posts.push(...response.jobs.filter(job => !known.has(job.id)));
    state.chunk = response.nextChunk;
    state.done = state.chunk === null;
    drawGroupSearchResults();
  }
  state.loading = false;
  if (state.done) groupSearchCache[state.gid] = { posts: state.posts, at: Date.now() };
  drawGroupSearchResults();
}

function groupSearchWords(query) {
  return String(query || '').toLocaleLowerCase().split(/\s+/).filter(Boolean);
}

function groupSearchText(job) {
  return [job.title, job.template, job.location, job.pay, posterNameOf(job), job.onBehalf?.name, ...(job.skills || []), job.id].filter(Boolean).join(' \n ');
}

// Escapes the text, then wraps every typed word in <mark> (case ignored).
function highlightWords(text, words) {
  const safe = escHtml(String(text || ''));
  const parts = words.map(word => escHtml(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(Boolean);
  if (!parts.length) return safe;
  return safe.replace(new RegExp(`(${parts.sort((a, b) => b.length - a.length).join('|')})`, 'gi'), '<mark>$1</mark>');
}

// A short piece of the post text around the first match, like WhatsApp's result preview.
function groupSearchSnippet(job, words) {
  const text = String(job.template || [job.location, ...(job.skills || [])].filter(Boolean).join(' · ') || '');
  const lower = text.toLocaleLowerCase();
  const at = words.map(word => lower.indexOf(word)).filter(n => n >= 0).sort((a, b) => a - b)[0] ?? 0;
  const start = Math.max(0, at - 40);
  const piece = (start ? '…' : '') + text.slice(start, start + 160) + (start + 160 < text.length ? '…' : '');
  return highlightWords(piece, words);
}

function groupSearchMatches() {
  const state = groupSearch;
  if (!state) return [];
  const words = groupSearchWords(state.query);
  if (!words.length) return [];
  return state.posts.filter(job => {
    const hay = groupSearchText(job).toLocaleLowerCase();
    return words.every(word => hay.includes(word));
  }).sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
}

function groupSearchPaneHtml(group) {
  return `
  <div class="group-search-bar" role="search">
    <button class="chat-inline-back-btn" id="group-search-close" type="button" aria-label="Close search" title="Close search">${ICONS.back}</button>
    <input class="input" id="group-search-box" type="search" maxlength="120" autocomplete="off" placeholder="Search ${escHtml(group.name)}" value="${escHtml(groupSearch.query)}" aria-label="Search posts in ${escHtml(group.name)}">
    <button class="group-tool-btn" id="group-search-clear" type="button" aria-label="Clear search" title="Clear" ${groupSearch.query ? '' : 'hidden'}>✕</button>
  </div>
  <div class="group-search-list" id="group-search-list" aria-live="polite"></div>`;
}

function drawGroupSearchResults() {
  const state = groupSearch, list = document.getElementById('group-search-list');
  if (!state || !list) return;
  const words = groupSearchWords(state.query);
  const clear = document.getElementById('group-search-clear');
  if (clear) clear.hidden = !state.query;
  const status = state.error ? `<div class="group-search-status">${escHtml(state.error)} <button type="button" class="btn btn-ghost btn-sm" id="group-search-retry">Try again</button></div>`
    : !state.done ? `<div class="group-search-status">Loading posts… ${state.posts.length ? `(${state.posts.length} so far)` : ''}</div>` : '';
  if (!words.length) {
    list.innerHTML = `${status}<div class="group-search-hint">Type to search every post in this group: titles, text, skills, location, pay, poster or Job ID. Every word you type must match.</div>`;
  } else {
    const matches = groupSearchMatches();
    const shown = matches.slice(0, state.shown);
    list.innerHTML = `${status}
      <div class="group-search-count">${matches.length ? `${matches.length} post${matches.length === 1 ? '' : 's'} found` : state.done ? 'No posts found' : 'No posts found yet'}</div>
      ${shown.map(job => `<button type="button" class="group-search-row" data-search-job="${escHtml(job.id)}">
        <span class="group-search-row-top"><strong>${highlightWords(posterNameOf(job), words)}</strong><small>${escHtml(new Date(Number(job.createdAt) || 0).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }))}</small></span>
        <span class="group-search-row-title">${highlightWords(job.title || 'Job posting', words)} <span class="job-id">Job ID: ${highlightWords(job.id, words)}</span></span>
        <span class="group-search-row-text">${groupSearchSnippet(job, words)}</span>
      </button>`).join('')}
      ${matches.length > shown.length ? '<button type="button" class="btn btn-ghost btn-sm" id="group-search-more">Show more results</button>' : ''}`;
  }
  list.querySelectorAll('[data-search-job]').forEach(button => button.addEventListener('click', () => {
    const job = state.posts.find(item => item.id === button.dataset.searchJob);
    if (job) jumpToGroupPost(state.gid, job);
  }));
  list.querySelector('#group-search-more')?.addEventListener('click', () => { state.shown += GROUP_SEARCH_SHOW; drawGroupSearchResults(); });
  list.querySelector('#group-search-retry')?.addEventListener('click', () => { state.error = ''; loadGroupSearchIndex(); drawGroupSearchResults(); });
}

function wireGroupSearch(pane) {
  const state = groupSearch, box = pane.querySelector('#group-search-box');
  pane.querySelector('#group-search-close')?.addEventListener('click', closeGroupSearch);
  pane.querySelector('#group-search-clear')?.addEventListener('click', () => { state.query = ''; box.value = ''; state.shown = GROUP_SEARCH_SHOW; drawGroupSearchResults(); box.focus(); });
  box?.addEventListener('input', () => { state.query = box.value.slice(0, 120); state.shown = GROUP_SEARCH_SHOW; drawGroupSearchResults(); });
  box?.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); closeGroupSearch(); } });
  drawGroupSearchResults();
}

// Closes search and scrolls the group to that post (loading older posts if needed), then
// briefly highlights it, like WhatsApp does.
async function jumpToGroupPost(gid, job) {
  const session = STATE;
  // The search copy is compact, so the full post is loaded through the group feed below.
  groupSearch = null;
  const pane = document.getElementById('groups-detail-pane');
  if (!pane) return;
  renderNormalGroupFeed(pane, gid, 'bottom');
  if (!listCache.groupFeeds[gid]) await ensureGroupFeed(gid, { force: true });
  for (let tries = 0; tries < 100; tries++) {
    const feed = listCache.groupFeeds[gid];
    if (STATE !== session || !feed || feed.ids.includes(job.id) || !feed.nextCursor) break;
    if (!(await loadOlderGroupPosts(gid))) break;
  }
  if (STATE !== session || selectedGroupId !== gid) return;
  renderNormalGroupFeed(pane, gid, 'bottom');
  const bubbles = [...pane.querySelectorAll(`[data-post-job="${CSS.escape(job.id)}"]`)];
  const target = bubbles.find(el => Number(el.dataset.postAt) === Number(job.createdAt)) || bubbles.at(-1);
  if (!target) { toast('This post is no longer in the group.', 'info'); return; }
  target.scrollIntoView({ block: 'center' });
  target.classList.add('post-flash');
  setTimeout(() => target.classList.remove('post-flash'), 2200);
}
