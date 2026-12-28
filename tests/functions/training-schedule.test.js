const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { world, loadFolder, asUser, addUser, expectCode } = require('./fakes');
const fns = loadFolder('functions-groups');
const day = 86400000;
const date = offset => new Date(Date.now() + offset * day).toISOString().slice(0, 10);
const slot = (offset, extra = {}) => ({ date: date(offset), description: 'AWS pipelines and deployment practice', assignment: 'Deploy the example app', startTime: '19:00', endTime: '21:00', ...extra });
const course = extra => ({ title: 'AWS DevOps', linkedinUrl: 'https://www.linkedin.com/in/trainer', feeInr: 0, schedule: [slot(5), slot(2, { startTime: '09:00', endTime: '11:00' })], ...extra });
beforeEach(() => { world.reset(); addUser('trainer'); addUser('staff', { role: 'admin' }); addUser('learner'); });

test('selected dates, assignments and individual time slots survive request, approval and enrollment', async () => {
  const sent = await fns.submitTrainingRequest(asUser('trainer', { data: course() }));
  assert.deepEqual(sent.request.schedule.map(s => s.date), [date(2), date(5)]);
  assert.equal(sent.request.startTime, '09:00');
  const mine = await fns.getMyTrainingRequests(asUser('trainer'));
  assert.equal(mine.requests[0].schedule[1].assignment, 'Deploy the example app');
  const approved = await fns.decideTrainingRequest(asUser('staff', { role: 'admin', data: { requestId: sent.request.id, decision: 'approve' } }));
  const published = world.get(`trainings/${approved.trainingId}`);
  assert.deepEqual(published.schedule, sent.request.schedule);
  await fns.joinTraining(asUser('learner', { data: { trainingId: approved.trainingId } }));
  const learning = await fns.getMyLearning(asUser('learner'));
  assert.equal(learning.items[0].training.schedule.length, 2);
});

test('one valid time slot per date is enforced by the server', async () => {
  for (const schedule of [[], [slot(2), slot(2)], [slot(2, { description: '' })], [slot(2, { startTime: '' })], [slot(2, { endTime: '18:00' })], [slot(-2)], [slot(2, { date: '2099-02-31' })]]) {
    await expectCode(fns.submitTrainingRequest(asUser('trainer', { data: course({ schedule }) })), 'invalid-argument');
  }
  await expectCode(fns.submitTrainingRequest(asUser('trainer', { data: course({ schedule: [slot(2, { assignment: 'chat.whatsapp.com/invite' })] }) })), 'invalid-argument', 'INVITE_LINK');
  const valid = await fns.submitTrainingRequest(asUser('trainer', { data: course({ schedule: [slot(2, { assignment: '' })] }) }));
  assert.equal(valid.success, true);
});

test('the client renders only selected dates and preserves older daily trainings', () => {
  const source = fs.readFileSync('api.js', 'utf8');
  const context = vm.createContext({});
  vm.runInContext(source.slice(source.indexOf('function dailySessions('), source.indexOf('function toUiTraining(')), context);
  const sessions = context.dailySessions(course());
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].startStr, '09:00');
  assert.equal(sessions[1].assignment, 'Deploy the example app');
  assert.equal(context.dailySessions({ startDate: date(2), endDate: date(3), startTime: '19:00', endTime: '20:00' }).length, 2);
});

test('the shared form puts title before Calendar and keeps other course fields once', () => {
  const source = fs.readFileSync('app.js', 'utf8');
  const context = vm.createContext({});
  vm.runInContext(source.slice(source.indexOf('function trainingFieldsHtml('), source.indexOf('function wireTrainingSchedule(')), context);
  const html = context.trainingFieldsHtml();
  assert.ok(html.indexOf('id="tf-title"') < html.indexOf('id="tf-calendar"'));
  assert.ok(html.indexOf('id="tf-calendar"') < html.indexOf('id="tf-linkedin"'));
  for (const id of ['tf-title', 'tf-calendar', 'tf-linkedin', 'tf-demo', 'tf-fee']) assert.equal(html.split(`id="${id}"`).length - 1, 1);
  for (const field of ['description', 'assignment', 'startTime', 'endTime']) assert.equal(html.split(`data-session-field="${field}"`).length - 1, 1);
  assert.ok(html.indexOf('data-session-field="description"') < html.indexOf('data-add-training-date'));
  assert.doesNotMatch(html, /id="tf-start"|id="tf-end"|id="tf-start-time"|id="tf-end-time"/);
});

test('collapsed dates retain their content for submission and unfinished date drafts cannot be lost', () => {
  const source = fs.readFileSync('app.js', 'utf8');
  const notices = [];
  const context = vm.createContext({ toast: message => notices.push(message) });
  vm.runInContext(source.slice(source.indexOf('function readTrainingFields('), source.indexOf('function showTrainingRequestForm(')), context);
  const saved = [slot(5), slot(2)];
  const draftValues = [{ value: '' }];
  const fields = { 'tf-title': 'AWS DevOps', 'tf-linkedin': 'https://www.linkedin.com/in/trainer', 'tf-fee': '0' };
  let focused = false;
  const root = {
    querySelector(selector) {
      if (selector === '[data-training-date-draft]') return {
        querySelectorAll: () => draftValues,
        querySelector: () => ({ focus() { focused = true; } })
      };
      return { value: fields[selector.slice(1)] || '' };
    },
    querySelectorAll(selector) {
      assert.equal(selector, '[data-training-dates] > details');
      return saved.map(item => ({ dataset: { date: item.date }, querySelector: selector => ({ value: item[selector.match(/"([^"]+)"/)[1]] }) }));
    }
  };
  const result = context.readTrainingFields(root);
  assert.deepEqual(JSON.parse(JSON.stringify(result.schedule)), [saved[1], saved[0]]);
  assert.equal(result.content, `${date(2)}: ${saved[1].description}\n${date(5)}: ${saved[0].description}`);
  assert.equal(result.feeInr, 0);
  draftValues[0].value = 'Unfinished description';
  assert.equal(context.readTrainingFields(root), null);
  assert.equal(focused, true);
  assert.match(notices.at(-1), /Add date/);
  draftValues[0].value = '';
  fields['tf-calendar'] = date(3);
  assert.equal(context.readTrainingFields(root), null);
});
