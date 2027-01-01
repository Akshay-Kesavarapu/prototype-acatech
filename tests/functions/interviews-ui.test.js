const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('interviews.js', 'utf8');
const futureDates = () => [2, 3, 4].map(days => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10));

test('invitation cards show one date page and only remaining slots, with no reschedule option', () => {
  const dates = futureDates();
  const start = Date.parse(`${dates[0]}T09:00:00+05:30`);
  const slots = {
    available: { id: 'available', date: dates[0], startAt: start, endAt: start + 1800000, booked: false },
    taken: { id: 'taken', date: dates[0], startAt: start + 1800000, endAt: start + 3600000, booked: true },
    later: { id: 'later', date: dates[2], startAt: start + 2 * 86400000, endAt: start + 2 * 86400000 + 1800000, booked: false }
  };
  const state = { day: 0, plan: { dates, slots }, booking: null };
  const context = vm.createContext({ chatLive: { interview: state, applicantId: 'app', messages: [] }, escHtml: String, URL });
  vm.runInContext(source, context);
  const html = context.interviewCardHtml({}, 'app');
  assert.ok(html.includes(context.interviewDateLabel(dates[0])));
  assert.ok(!html.includes(context.interviewDateLabel(dates[1])) && !html.includes(context.interviewDateLabel(dates[2])));
  assert.match(html, /value="available"/);
  assert.doesNotMatch(html, /value="taken"/);
  // The chosen slot stays selected across redraws (it used to jump back to Slot 1).
  state.plan.slots.second = { id: 'second', date: dates[0], startAt: start + 3600000, endAt: start + 5400000, booked: false };
  state.selectedSlot = 'second';
  assert.match(context.interviewCardHtml({}, 'app'), /value="second" selected/);
  assert.doesNotMatch(context.interviewCardHtml({}, 'app'), /value="available" selected/);
  // Once booked, the card shows the booking only: no way to change it.
  state.booking = { ...slots.available, slotId: 'available', date: dates[0], link: 'https://example.com/meet' };
  const booked = context.interviewCardHtml({}, 'app');
  assert.match(booked, /Booked/);
  assert.doesNotMatch(booked, /Change slot|Confirm change|Keep current slot|<select/);
});

test('an old confirmation card hides the link once the booking is released', () => {
  const state = { booking: { slotId: 's1', bookedAt: 5, releasedAt: 9 } };
  const context = vm.createContext({ chatLive: { interview: state, messages: [] }, escHtml: String, URL });
  vm.runInContext(source, context);
  const card = { slotId: 's1', bookedAt: 5, date: '2099-01-01', startTime: '09:00', endTime: '09:30', link: 'https://example.com/meet' };
  assert.doesNotMatch(context.interviewConfirmationHtml(card), /example\.com/);
  delete state.booking.releasedAt;
  assert.match(context.interviewConfirmationHtml(card), /example\.com/);
  state.booking = null;   // still loading or withdrawn
  assert.doesNotMatch(context.interviewConfirmationHtml(card), /example\.com/);
});

test('day count is a non-editable stepper bounded to 1–3 and dates must match it', async () => {
  const elements = new Map();
  const element = key => {
    if (!elements.has(key)) elements.set(key, { textContent: '', value: '', innerHTML: '', disabled: false, listeners: {}, checkValidity: () => true, addEventListener(event, fn) { this.listeners[event] = fn; }, querySelectorAll: () => [] });
    return elements.get(key);
  };
  let modal, sent;
  const root = { querySelector: element };
  const context = vm.createContext({
    STATE: {}, URL, API: { getJobInterview: async () => ({ ok: true, hasAccepted: true, plan: null }), createJobInterview: async fields => { sent = fields; return { ok: true, invited: 2 }; } },
    document: { querySelectorAll: () => [root] }, showModal: value => { modal = value; }, escHtml: String, toast() {}, newRequestId: () => 'r1'
  });
  vm.runInContext(source, context);
  await context.showInterviewSetup({ id: 'job' });
  assert.match(modal.body, /<output id="interview-days"/);
  assert.doesNotMatch(modal.body, /<input[^>]*id="interview-days"/);
  assert.equal(element('#interview-minus').disabled, true);
  element('#interview-plus').listeners.click(); element('#interview-plus').listeners.click();
  assert.equal(element('#interview-days').textContent, 3);
  assert.equal(element('#interview-plus').disabled, true);
  element('#interview-link').value = 'https://example.com/meet';
  element('#interview-start').value = '09:00'; element('#interview-end').value = '10:00';
  await modal.actions.find(a => a.id === 'next').fn();
  assert.equal(await modal.actions.find(a => a.id === 'send').fn(), false);
  assert.equal(sent, undefined);
  for (const date of futureDates()) {
    element('#interview-date').value = date;
    element('#interview-add-date').listeners.click();
  }
  await modal.actions.find(a => a.id === 'send').fn();
  assert.equal(sent.days, 3);
  assert.equal(sent.dates.length, 3);
});

test('the interview card stops checking every 10 seconds once the interview is no longer available', async () => {
  let intervals = 0, cleared = 0, stopped = 0;
  const chatLive = { key: 'j_a', jobId: 'j', applicantId: 'a', messages: [], interview: null };
  const context = vm.createContext({
    chatLive, URL, escHtml: String, drawChatMessages() {},
    setTimeout: fn => { fn(); return 1; }, clearTimeout() {},
    setInterval: () => { intervals++; return 7; }, clearInterval: () => { cleared++; },
    API: {
      getJobInterview: async () => ({ ok: false, error: 'This interview is no longer available.' }),
      watchJobInterview: () => Promise.reject(new Error('offline'))
    }
  });
  vm.runInContext(source, context);
  context.ensureInterviewLive('a');
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const state = chatLive.interview;
  assert.equal(state.error, 'This interview is no longer available.');
  assert.equal(state.stopped, true);
  assert.equal(state.timer, null);
  void stopped; void intervals; void cleared;
});
