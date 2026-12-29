/* Group actions: account preferences, server-paged search, and the existing info/exit flows. */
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
  if (main && currentView === 'groups') renderGroupsView(main);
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

function showGroupSearch(gid) {
  const group = (STATE.groups || []).find(item => item.id === gid);
  if (!group || !isGroupMember(group)) return;
  showModal({ title: `Search ${escHtml(group.name)}`,
    body: `<form class="group-search-form"><label class="auth-label" for="group-post-query">Search posts in this group</label><div class="group-search-input"><input class="input" id="group-post-query" type="search" maxlength="120" placeholder="Title, skill, location or post content" required><button type="submit" class="btn btn-sm btn-primary">Search</button></div></form>
      <p class="text-xs text-muted" data-group-search-status role="status">Search includes older posts in this group.</p>
      <div class="group-search-results"></div><button type="button" class="btn btn-sm btn-ghost" data-group-search-more hidden>Search older posts</button>`,
    actions: [{ id: 'close', label: 'Close', cls: 'btn-ghost' }]
  });
  const root = [...document.querySelectorAll('.modal-overlay')].at(-1);
  const session = STATE, input = root.querySelector('#group-post-query'), status = root.querySelector('[data-group-search-status]');
  const more = root.querySelector('[data-group-search-more]'), submit = root.querySelector('[type="submit"]');
  const results = root.querySelector('.group-search-results');
  let query = '', cursor = null, busy = false, jobs = [];
  const search = async append => {
    if (busy) return;
    if (!append) { query = input.value.trim(); cursor = null; jobs = []; results.innerHTML = ''; more.hidden = true; }
    if (!query) { status.textContent = 'Enter text to search.'; return; }
    busy = true; more.disabled = true; submit.disabled = true; status.textContent = 'Searching…';
    const response = await API.searchGroupJobs(gid, query, cursor);
    if (!root.isConnected || STATE !== session) return;
    busy = false; more.disabled = false; submit.disabled = false;
    if (!response.ok) { status.textContent = response.error; return; }
    cursor = response.nextCursor;
    const ids = new Set(jobs.map(job => job.id));
    jobs.push(...response.jobs.filter(job => !ids.has(job.id)));
    results.innerHTML = jobs.map(job => `<button type="button" class="group-search-result" data-group-result="${escHtml(job.id)}"><strong>${jobLabelHtml(job)}</strong><span>${escHtml((job.template || [job.location, ...(job.skills || [])].join(' ')).slice(0, 200))}</span><small>${escHtml(timeAgo(job.createdAt))} · Open job</small></button>`).join('');
    more.hidden = !cursor;
    status.textContent = `${jobs.length} result${jobs.length === 1 ? '' : 's'}${cursor ? ' so far. Search older posts for more.' : '. All posts searched.'}`;
    results.querySelectorAll('[data-group-result]').forEach(button => button.addEventListener('click', () => {
      const job = jobs.find(item => item.id === button.dataset.groupResult);
      rememberJobs([job]); root.remove();
      showModal({ title: 'Group job post', body: '<div id="group-job-detail"></div>', actions: [{ id: 'close', label: 'Close' }] });
      const detail = document.getElementById('group-job-detail');
      renderJobDetail(detail, job.id);
      const back = detail.querySelector('#job-detail-back');
      if (back) back.hidden = true;
    }));
  };
  root.querySelector('form').addEventListener('submit', event => { event.preventDefault(); search(false); });
  more.addEventListener('click', () => search(true));
  setTimeout(() => { if (root.isConnected) input.focus(); }, 60);
}
