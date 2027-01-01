let dmInboxStop = null;
let closeDmSelection = null;
function stopDmInbox() {
  if (dmInboxStop) dmInboxStop(); dmInboxStop = null; closeDmSelection = null;
  if (chatContext?.embeddedDM) stopChatLive();
}
function syncDmChatMenu() {
  const state = chatLive.chat;
  if (!state) return;
  const pin = document.getElementById('chat-menu-pin'), mute = document.getElementById('chat-menu-mute');
  if (pin) pin.textContent = state.pinned ? 'Unpin chat' : 'Pin chat';
  if (mute) mute.textContent = state.muted ? 'Unmute notifications' : 'Mute notifications';
}
function deleteMyChat(jobId, applicantId, done) {
  showModal({ title: 'Permanently delete your chat?', body: 'This permanently removes your current message history from your account. The other person keeps their copy. New messages will bring the chat back with only new messages.',
    actions: [{ id: 'delete', label: 'Delete my chat', cls: 'btn-danger', fn: async () => {
      const session = STATE, result = await API.deleteJobChat(jobId, applicantId);
      if (STATE !== session) return;
      if (!result.ok) { toast(result.error, 'error'); return false; }
      delete chatDrafts[`${jobId}_${applicantId}`];
      if (chatLive.jobId === jobId && chatLive.applicantId === applicantId) stopChatLive();
      done(); toast('Your chat history was deleted.', 'success');
    } }, { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }]
  });
}
// Block the person, then delete my copy of this chat (owner rule: Block, Delete, Block and delete).
function blockAndDeleteChat(jobId, applicantId, otherId, otherName, done) {
  showModal({ title: `Block ${escHtml(otherName || 'this person')} and delete this chat?`,
    body: 'All your job chats with this person become read-only and they will see that you blocked them. Your message history in this chat is permanently removed from your account; the other person keeps their copy. You can unblock any time from Me.',
    actions: [{ id: 'block-delete', label: 'Block and delete', cls: 'btn-danger', fn: async () => {
      const session = STATE;
      const blocked = await API.setBlocked(otherId, true);
      if (STATE !== session) return;
      if (!blocked.ok) { toast(blocked.error, 'error'); return false; }
      setPersonFlag(otherId, 'blocked', true, otherName);
      const result = await API.deleteJobChat(jobId, applicantId);
      if (STATE !== session) return;
      if (!result.ok) { toast(`Blocked, but the chat could not be deleted: ${result.error}`, 'error'); done(); return; }
      delete chatDrafts[`${jobId}_${applicantId}`];
      if (chatLive.jobId === jobId && chatLive.applicantId === applicantId) stopChatLive();
      done(); toast('Blocked and your chat history was deleted.', 'success');
    } }, { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }]
  });
}
function renderDmsInbox(mount) {
  stopDmInbox();
  const session = STATE;
  let chats = [], cursor = null, busy = false, indexing = true;
  let selectionRequest = 0;
  const current = () => STATE === session && mount.isConnected && currentView === 'jobs' && jobsSegment === 'dms';
  mount.innerHTML = '<div class="dm-workspace"><section class="dm-inbox" aria-label="Conversations"><h2>Direct Messages</h2><p class="text-xs text-muted">Your job-related conversations, newest messages first.</p><div class="dm-status" role="status">Loading chats…</div><div class="dm-list"></div><button class="btn btn-sm btn-ghost" data-dm-more hidden>Load older chats</button></section><section class="dm-detail" aria-label="Selected job conversation"><div class="detail-empty">Select a conversation to start chatting.</div></section></div>';
  const workspace = mount.querySelector('.dm-workspace'), detail = mount.querySelector('.dm-detail');
  const markSelection = () => list.querySelectorAll('[data-dm-open]').forEach(button => {
    const row = chats.find(item => item.id === button.dataset.dmOpen);
    const active = chatContext?.embeddedDM && row?.jobId === chatContext.jobId && `${row.jobId}_${row.applicantId}` === chatContext.applicationId;
    button.setAttribute('aria-pressed', String(Boolean(active)));
    button.closest('.dm-row').classList.toggle('selected', Boolean(active));
  });
  const closeSelection = () => {
    selectionRequest++; stopChatLive(); chatContext = null;
    workspace.classList.remove('has-selection');
    detail.innerHTML = '<div class="detail-empty">Select a conversation to start chatting.</div>';
    markSelection(); updateImmersiveMode();
  };
  closeDmSelection = closeSelection;
  const drawSelection = () => {
    if (!chatContext?.embeddedDM || !current()) return;
    workspace.classList.add('has-selection');
    renderChatView(detail); markSelection(); updateImmersiveMode();
  };
  const openSelection = async (row, button) => {
    const request = ++selectionRequest;
    if (button) button.disabled = true;
    const response = await API.getJobChat(row.jobId, row.applicantId);
    if (button?.isConnected) button.disabled = false;
    if (!current() || request !== selectionRequest) return;
    if (!response.ok) { toast(response.error, 'error'); return; }
    rememberJobs([response.job]);
    STATE.applications = [...(STATE.applications || []).filter(item => item.id !== response.application.id), response.application];
    stopChatLive();
    chatContext = { jobId: row.jobId, applicationId: response.application.id, returnToDMs: true, embeddedDM: true };
    drawSelection();
    detail.querySelector('#chat-input, #chat-back-btn')?.focus({ preventScroll: true });
  };
  const status = mount.querySelector('.dm-status'), list = mount.querySelector('.dm-list'), more = mount.querySelector('[data-dm-more]');
  const refresh = async (append = false, background = false) => {
    if (!current() || busy) return;
    busy = true; more.disabled = true;
    const previousCount = chats.length;
    const result = await API.getMyJobChats(append ? cursor : null);
    if (!current()) return;
    if (background && (mount.querySelector('details[open]') || document.querySelector('.modal-overlay'))) { busy = false; more.disabled = false; return; }
    while (!append && result.ok && result.nextCursor && !result.indexing && result.chats.length < previousCount) {
      const older = await API.getMyJobChats(result.nextCursor);
      if (!current()) return;
      if (!older.ok) break;
      result.chats.push(...older.chats); result.nextCursor = older.nextCursor;
    }
    busy = false; more.disabled = false;
    if (!result.ok) { status.textContent = result.error; return; }
    chats = append ? [...chats, ...result.chats.filter(row => !chats.some(old => old.id === row.id))] : result.chats;
    cursor = result.nextCursor; indexing = result.indexing;
    drawList();
    if (indexing) setTimeout(() => refresh(), 50);
  };
  const drawList = () => {
    status.textContent = indexing ? 'Finding your existing conversations…' : chats.length ? '' : 'No job chats yet. Open Chat from an application, or wait for an interview invitation.';
    more.hidden = !cursor || indexing;
    list.innerHTML = chats.map(row => `<article class="dm-row"><button class="dm-open" data-dm-open="${escHtml(row.id)}"><strong>${escHtml(row.otherName)}</strong><span>${jobLabelHtml({ title: row.jobTitle, id: row.jobId })}</span><small>${escHtml(row.preview || '')}</small><small>${row.pinned ? '📌 Pinned · ' : ''}${row.muted ? 'Muted · ' : ''}${row.blocked ? 'Blocked · ' : ''}${escHtml(timeAgo(row.lastMessageAt))}</small></button><details class="group-tools-menu"><summary class="group-tool-btn" aria-label="Chat options for ${escHtml(row.jobTitle)}">⋮</summary><div class="group-tools-items">${[['pin', row.pinned ? 'Unpin chat' : 'Pin chat'], ['mute', row.muted ? 'Unmute notifications' : 'Mute notifications'], ['block', row.blocked ? 'Unblock person' : 'Block person'], ['delete', 'Delete my chat'], ...(row.blocked ? [] : [['block-delete', 'Block and delete']])].map(([action,label]) => `<button type="button" data-dm-action="${action}" data-dm-id="${escHtml(row.id)}" ${action.includes('delete') ? 'class="danger"' : ''}>${label}</button>`).join('')}</div></details></article>`).join('');
    markSelection();
    list.querySelectorAll('[data-dm-open]').forEach(button => button.addEventListener('click', async () => {
      const row = chats.find(item => item.id === button.dataset.dmOpen);
      await openSelection(row, button);
    }));
    list.querySelectorAll('[data-dm-action]').forEach(button => button.addEventListener('click', async () => {
      const row = chats.find(item => item.id === button.dataset.dmId), action = button.dataset.dmAction;
      button.closest('details').open = false;
      const afterDelete = () => {
        myPeopleList.uid = null;
        if (chatContext?.embeddedDM && chatContext.jobId === row.jobId && chatContext.applicationId === `${row.jobId}_${row.applicantId}`) closeSelection();
        else if (action === 'block-delete' && chatContext?.embeddedDM) { stopChatLive(); drawSelection(); }
        refresh();
      };
      if (action === 'delete') return deleteMyChat(row.jobId, row.applicantId, afterDelete);
      if (action === 'block-delete') return blockAndDeleteChat(row.jobId, row.applicantId, row.otherId, row.otherName, afterDelete);
      const save = async () => {
        const response = action === 'block' ? await API.setBlocked(row.otherId, !row.blocked) : await API.setJobChatPreference(row.jobId, row.applicantId, action === 'pin' ? { pinned: !row.pinned } : { muted: !row.muted });
        if (!current()) return;
        if (!response.ok) { toast(response.error, 'error'); return false; }
        if (action === 'block') myPeopleList.uid = null;
        await refresh();
        if (chatContext?.embeddedDM && (action === 'block' || (chatContext.jobId === row.jobId && chatContext.applicationId === `${row.jobId}_${row.applicantId}`))) { stopChatLive(); drawSelection(); }
      };
      if (action === 'block' && !row.blocked) showModal({ title: `Block ${escHtml(row.otherName)}?`, body: 'All job chats with this person become read-only until you unblock them. They will see that you blocked them.', actions: [{ id: 'block', label: 'Block', cls: 'btn-danger', fn: save }, { id: 'cancel', label: 'Cancel' }] });
      else await save();
    }));
  };
  more.addEventListener('click', () => refresh(true));
  refresh();
  if (chatContext?.embeddedDM) {
    const application = (STATE.applications || []).find(item => item.id === chatContext.applicationId);
    const applicantId = chatContext.applicantId || application?.applicantId;
    if (applicantId) openSelection({ jobId: chatContext.jobId, applicantId });
  }
  // Live inbox (cost plan, 1 Jan 2027): after the first server load, a listener on this person's
  // own inbox rows keeps the list current and reads only rows that change. If live updates are
  // blocked (some ad blockers), it falls back to a server check every 30 seconds while visible.
  let timer = null, stopLive = null, liveStarted = false;
  const startFallback = () => {
    if (timer) return;
    timer = setInterval(() => {
      if (!current()) { clearInterval(timer); return; }
      const listHidden = workspace.classList.contains('has-selection') && window.matchMedia('(max-width: 767px)').matches;
      if (document.hidden || listHidden) return;
      if (!mount.querySelector('details[open]') && !document.querySelector('.modal-overlay')) refresh(false, true);
    }, 30000);
  };
  const applyLive = rows => {
    if (!current() || indexing) return;
    if (!liveStarted) { liveStarted = true; return; }   // the first snapshot matches the server load
    if (mount.querySelector('details[open]') || document.querySelector('.modal-overlay')) return;
    const firstIds = new Set(rows.map(row => row.id));
    const older = chats.slice(50).filter(row => !firstIds.has(row.id));
    // "Blocked" comes from the people list once it is loaded; until then keep what the server said.
    const peopleReady = myPeopleList.uid === me()?.id && !myPeopleList.failed;
    const serverSaid = new Map(chats.map(row => [row.id, row.blocked === true]));
    chats = [...rows.map(row => ({ ...row, blocked: peopleReady ? isBlockedPerson(row.otherId) : serverSaid.get(row.id) || false })), ...older];
    drawList();
  };
  // Load the blocked/muted people list as soon as DMs open, so live updates label rows correctly.
  loadMyPeopleList();
  API.watchMyJobChats(50, applyLive, () => { if (current()) startFallback(); })
    .then(stop => {
      if (typeof stop !== 'function') { if (current()) startFallback(); return; }   // no live listener
      if (current()) stopLive = stop; else stop();
    })
    .catch(() => { if (current()) startFallback(); });
  dmInboxStop = () => { if (timer) clearInterval(timer); if (typeof stopLive === 'function') stopLive(); stopLive = null; selectionRequest++; };
}
