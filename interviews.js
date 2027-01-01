/* Shared interview setup and compact chat cards. Times follow the app's IST convention. */
const interviewDrafts = {};
function clearInterviewDrafts() { for (const jobId of Object.keys(interviewDrafts)) delete interviewDrafts[jobId]; }

function interviewClockOptions(end = false, selected = '') {
  const values = Array.from({ length: 48 }, (_, index) => (index + (end ? 1 : 0)) * 30);
  return values.map(minutes => {
    const value = `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    const label = minutes === 1440 ? '12:00 am (end of day)' : new Date(Date.UTC(2000, 0, 1, 0, minutes)).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'UTC' });
    return `<option value="${value}" ${value === selected ? 'selected' : ''}>${label}</option>`;
  }).join('');
}

async function showInterviewSetup(job) {
  const session = STATE;
  const existing = await API.getJobInterview(job.id);
  if (STATE !== session) return;
  if (!existing.ok) { toast(existing.error, 'error'); return; }
  if (!existing.hasAccepted) { toast('Accept at least one applicant before sending interview slots.', 'error'); return; }
  if (existing.plan) {
    showModal({ title: 'Interview slots already set',
      body: `<p class="text-sm">${existing.plan.dates.length} interview day${existing.plan.dates.length === 1 ? '' : 's'} are already set for this job. Existing bookings stay reserved.</p><p class="text-sm text-muted">You can send the same card to newly accepted applicants. Existing recipients will not receive duplicates.</p>`,
      actions: [{ id: 'send', label: 'Invite newly accepted applicants', cls: 'btn-primary', fn: async () => {
        const res = await API.createJobInterview({ jobId: job.id, requestId: newRequestId(), reuseExisting: true });
        if (!res.ok) { toast(res.error, 'error'); return false; }
        toast(`${res.invited} new invitation${res.invited === 1 ? '' : 's'} sent.`, 'success');
      } }, { id: 'close', label: 'Close', cls: 'btn-ghost' }]
    });
    return;
  }
  const draft = interviewDrafts[job.id] ||= { days: 1, dates: [], link: '', startTime: '09:00', endTime: '17:00', requestId: newRequestId() };
  const modalRoot = () => [...document.querySelectorAll('.modal-overlay')].at(-1);
  const firstStep = () => {
    showModal({
      title: 'Interview slots',
      body: `<p class="text-sm text-muted">Send to all accepted applicants. Each slot is 30 minutes, in IST.</p>
        <label class="auth-label">Number of days</label>
        <div class="interview-day-stepper" aria-label="Number of interview days">
          <button class="btn btn-ghost" type="button" id="interview-minus" aria-label="Fewer interview days">−</button>
          <output id="interview-days" aria-live="polite">${draft.days}</output>
          <button class="btn btn-ghost" type="button" id="interview-plus" aria-label="More interview days">+</button>
        </div>
        <label class="auth-label" for="interview-link">Interview link</label><input class="input" id="interview-link" type="url" maxlength="2000" placeholder="https://meet.google.com/…" value="${escHtml(draft.link)}">
        <div class="training-form-row interview-times">
          <div><label class="auth-label" for="interview-start">First slot starts (IST)</label><select class="input" id="interview-start">${interviewClockOptions(false, draft.startTime)}</select></div>
          <div><label class="auth-label" for="interview-end">Last slot ends (IST)</label><select class="input" id="interview-end">${interviewClockOptions(true, draft.endTime)}</select></div>
        </div>`,
      actions: [
        { id: 'next', label: 'Next →', cls: 'btn-primary', fn: () => {
          const root = modalRoot();
          draft.link = root.querySelector('#interview-link').value.trim();
          draft.startTime = root.querySelector('#interview-start').value;
          draft.endTime = root.querySelector('#interview-end').value;
          let link; try { link = new URL(draft.link); } catch { /* validated below */ }
          if (!link || link.protocol !== 'https:' || link.username || link.password) { toast('Enter a valid HTTPS interview link.', 'error'); return false; }
          if (draft.endTime <= draft.startTime) { toast('The last slot must end after the first slot starts.', 'error'); return false; }
          secondStep();
        } },
        { id: 'cancel', label: 'Cancel', cls: 'btn-ghost' }
      ]
    });
    const root = modalRoot();
    const update = () => {
      root.querySelector('#interview-days').textContent = draft.days;
      root.querySelector('#interview-minus').disabled = draft.days <= 1;
      root.querySelector('#interview-plus').disabled = draft.days >= 3;
    };
    root.querySelector('#interview-minus').addEventListener('click', () => { draft.days = Math.max(1, draft.days - 1); update(); });
    root.querySelector('#interview-plus').addEventListener('click', () => { draft.days = Math.min(3, draft.days + 1); update(); });
    update();
  };
  const secondStep = () => {
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    showModal({
      title: `Choose ${draft.days} interview date${draft.days === 1 ? '' : 's'}`,
      body: `<p class="text-sm text-muted">Select exactly ${draft.days} date${draft.days === 1 ? '' : 's'}. ${escHtml(draft.startTime)}–${escHtml(draft.endTime)} IST each day.</p>
        <div class="training-date-picker"><input class="input" id="interview-date" type="date" min="${today}" aria-label="Interview date"><button type="button" class="btn btn-ghost" id="interview-add-date">Add date</button></div>
        <div id="interview-selected-dates" class="interview-selected-dates"></div><div class="text-xs text-muted" id="interview-date-count" role="status"></div>`,
      actions: [
        { id: 'send', label: 'Send invitations', cls: 'btn-primary', fn: async () => {
          if (draft.dates.length !== draft.days) { toast(`Select exactly ${draft.days} dates.`, 'error'); return false; }
          const res = await API.createJobInterview({ ...draft, dates: [...draft.dates].sort(), jobId: job.id });
          if (!res.ok) { toast(res.error, 'error'); return false; }
          delete interviewDrafts[job.id];
          toast(res.invited ? `Interview cards sent to ${res.invited} accepted applicant${res.invited === 1 ? '' : 's'}.` : 'Invitations are already sent.', 'success');
        } },
        { id: 'back', label: '← Back', cls: 'btn-ghost', fn: firstStep }
      ]
    });
    const root = modalRoot();
    const update = () => {
      const list = root.querySelector('#interview-selected-dates');
      list.innerHTML = draft.dates.slice().sort().map(date => `<button class="btn btn-ghost btn-sm" type="button" data-remove-interview-date="${date}" aria-label="Remove ${date}">${date} ×</button>`).join('');
      list.querySelectorAll('[data-remove-interview-date]').forEach(btn => btn.addEventListener('click', () => { draft.dates = draft.dates.filter(date => date !== btn.dataset.removeInterviewDate); update(); }));
      root.querySelector('#interview-date-count').textContent = `${draft.dates.length} of ${draft.days} dates selected`;
      root.querySelector('#interview-add-date').disabled = draft.dates.length >= draft.days;
    };
    root.querySelector('#interview-add-date').addEventListener('click', () => {
      const input = root.querySelector('#interview-date');
      if (!input.value || !input.checkValidity() || input.value < today) { toast('Choose a valid date today or later.', 'error'); return; }
      if (draft.dates.includes(input.value)) { toast('This date is already selected.', 'error'); return; }
      if (draft.dates.length < draft.days) draft.dates.push(input.value);
      update();
    });
    update();
  };
  firstStep();
}

function ensureInterviewLive(userId) {
  if (!chatLive.key || chatLive.interview) return;
  const key = chatLive.key;
  const state = chatLive.interview = { plan: null, booking: null, day: 0, selectedSlot: '', error: '', loading: true, busy: false, stop: null, timer: null, fallbackTimer: null };
  const current = () => chatLive.key === key && chatLive.interview === state;
  const refresh = async () => {
    const res = await API.getJobInterview(chatLive.jobId, chatLive.applicantId);
    if (!current()) return;
    state.loading = false;
    if (res.ok) { state.plan = res.plan; state.booking = res.booking; state.error = ''; }
    else {
      // The interview is no longer available (withdrawn, rejected, blocked, job gone): stop
      // checking every 10 seconds. The card's Retry button can still check again.
      state.error = res.error;
      if (state.timer) { clearInterval(state.timer); state.timer = null; }
      clearTimeout(state.fallbackTimer);
      if (state.stop) { state.stop(); state.stop = null; }
      state.stopped = true;
    }
    drawChatMessages(userId, 'No messages yet.');
  };
  state.refresh = refresh;
  // Fallback while live updates are unavailable: every 10 s, only while the tab is visible.
  const fallback = () => { if (current() && !state.timer && !state.stopped) state.timer = setInterval(() => { if (!document.hidden) refresh(); }, 10000); };
  refresh();
  state.fallbackTimer = setTimeout(fallback, 5000);
  API.watchJobInterview(chatLive.jobId, () => { if (current()) { clearTimeout(state.fallbackTimer); refresh(); } }, fallback)
    .then(stop => { if (current() && !state.stopped) state.stop = stop; else stop(); }).catch(fallback);
}

function interviewDateLabel(date) {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }).replaceAll(' ', '-');
}

function interviewCardHtml(message, userId) {
  const state = chatLive.interview;
  if (!state || state.loading) return '<div class="interview-card">Loading interview slots…</div>';
  if (state.error) return `<div class="interview-card">${escHtml(state.error)}<button class="btn btn-ghost btn-sm" data-interview-retry>Retry</button></div>`;
  if (!state.plan) return '<div class="interview-card">Interview slots are not available.</div>';
  const { dates, slots } = state.plan;
  state.day = Math.max(0, Math.min(state.day, dates.length - 1));
  const date = dates[state.day];
  const available = Object.values(slots).filter(s => s.date === date && !s.booked && s.startAt > Date.now()).sort((a, b) => a.startAt - b.startAt);
  const own = chatLive.applicantId === userId;
  const format = ms => new Date(ms).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
  const booking = state.booking;
  const confirmed = chatLive.messages.some(m => m.kind === 'interview_confirmation' && m.interview?.slotId === booking?.slotId && m.interview?.bookedAt === booking?.bookedAt);
  return `<div class="interview-card"><strong>Day-wise slots · ${dates.length} day${dates.length === 1 ? '' : 's'}</strong>
    <div class="interview-card-nav"><button type="button" class="btn btn-ghost btn-sm" data-interview-prev aria-label="Previous interview date" ${state.day === 0 ? 'disabled' : ''}>←</button>
      <span>${escHtml(interviewDateLabel(date))}<small>${available.length} slots available · IST</small></span>
      <button type="button" class="btn btn-ghost btn-sm" data-interview-next aria-label="Next interview date" ${state.day >= dates.length - 1 ? 'disabled' : ''}>→</button></div>
    ${booking ? `<div class="interview-booked">Booked · ${escHtml(interviewDateLabel(booking.date))}<br>${format(booking.startAt)}–${format(booking.endAt)} IST</div>${!confirmed ? interviewJoinLink(booking.link) : ''}` :
      available.length ? `<div class="interview-card-book"><select class="input interview-slot-select" aria-label="Available interview slots" ${state.busy ? 'disabled' : ''}>${available.map((s, i) => `<option value="${escHtml(s.id)}" ${s.id === state.selectedSlot ? 'selected' : ''}>Slot ${i + 1} · ${format(s.startAt)}–${format(s.endAt)}</option>`).join('')}</select>
      ${own ? `<button class="btn btn-primary btn-sm" data-interview-book ${state.busy ? 'disabled' : ''}>${state.busy ? 'Booking…' : 'Book'}</button>` : ''}</div>` : '<div class="text-xs text-muted">No slots available on this date.</div>'}
    ${!own ? '<small>Applicant selects their slot.</small>' : ''}</div>`;
}

function interviewJoinLink(link) {
  try { if (new URL(link).protocol !== 'https:') return ''; } catch { return ''; }
  return `<a class="btn btn-primary btn-sm interview-join" href="${escHtml(link)}" target="_blank" rel="noopener noreferrer">Interview link ↗</a>`;
}

function interviewConfirmationHtml(interview) {
  if (!interview) return 'Interview booked.';
  // The link shows only while this booking is still the live one (it disappears once the
  // booking is released by a withdrawal or rejection, or if an older card is not the booking).
  const active = chatLive.interview?.booking;
  const live = active && active.slotId === interview.slotId && active.bookedAt === interview.bookedAt && !active.releasedAt;
  return `<div class="interview-card"><strong>Interview booked ✓</strong><div>${escHtml(interviewDateLabel(interview.date))} · ${escHtml(interview.startTime)}–${escHtml(interview.endTime)} IST</div>${live ? interviewJoinLink(interview.link) : ''}</div>`;
}

function wireInterviewCards(container, userId) {
  const state = chatLive.interview;
  if (!state) return;
  // Remember the chosen slot so a background redraw (live updates, polling) does not jump
  // the picker back to Slot 1 and book the wrong time.
  container.querySelectorAll('.interview-slot-select').forEach(select => select.addEventListener('change', () => { state.selectedSlot = select.value; }));
  container.querySelectorAll('[data-interview-prev], [data-interview-next]').forEach(btn => btn.addEventListener('click', () => {
    state.day += btn.hasAttribute('data-interview-prev') ? -1 : 1;
    state.selectedSlot = '';
    drawChatMessages(userId, 'No messages yet.');
  }));
  container.querySelectorAll('[data-interview-retry]').forEach(btn => btn.addEventListener('click', () => { state.stopped = false; state.refresh(); }));
  container.querySelectorAll('[data-interview-book]').forEach(btn => btn.addEventListener('click', async () => {
    if (state.busy || state.booking) return;   // one booking each; it is final
    const slotId = btn.closest('.interview-card').querySelector('select')?.value;
    if (!slotId) return;
    const key = chatLive.key;
    state.busy = true;
    drawChatMessages(userId, 'No messages yet.');
    const res = await API.bookJobInterview(chatLive.jobId, slotId);
    if (chatLive.key !== key || chatLive.interview !== state) return;
    state.busy = false;
    if (res.ok) { state.booking = res.booking; state.selectedSlot = ''; toast('Interview confirmed. Your link is ready.', 'success'); }
    else toast(res.error, 'error');
    await state.refresh();
    if (res.ok && chatLive.key === key) {
      const messages = await API.getJobMessages(chatLive.jobId, chatLive.applicantId);
      if (chatLive.key === key && messages.ok) { mergeChatMessages(messages.messages); drawChatMessages(userId, 'No messages yet.'); }
    }
  }));
}
