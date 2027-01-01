const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('app.js', 'utf8');
test('the client edit window follows the server time; the job countdown follows the latest activity', () => {
  const context = vm.createContext({ JOB_LIFETIME_DAYS: 60, Date });
  vm.runInContext(source.slice(source.indexOf('function canEditMessage('), source.indexOf('function openChatMessageEditor(')), context);
  vm.runInContext(source.slice(source.indexOf('function jobDaysRemaining('), source.indexOf('function fmtFileSize(')), context);
  assert.equal(context.canEditMessage(Date.now() - 3600000), true);
  assert.equal(context.canEditMessage(Date.now() - 7200000), false);
  assert.equal(context.canEditMessage(Date.now() + 1000), false);
  // Owner rule (1 Jan 2027): 60 days from the latest activity, not from first posting.
  const quiet = context.jobDaysRemaining({ firstPostedAt: Date.now() - 59 * 86400000, createdAt: Date.now() - 59 * 86400000, lastActivity: Date.now() - 59 * 86400000 });
  assert.ok(quiet > 0.99 && quiet <= 1);
  const busy = context.jobDaysRemaining({ firstPostedAt: Date.now() - 59 * 86400000, createdAt: Date.now() - 59 * 86400000, lastActivity: Date.now() - 86400000 });
  assert.ok(busy > 58.99 && busy <= 59);
});
test('stale live snapshots cannot overwrite a more recently edited message or move it', () => {
  const context = vm.createContext({ chatLive: { messages: [{ id: 'old', sentAt: 1, text: 'Corrected', editedAt: 100 }, { id: 'new', sentAt: 2, text: 'Reply' }] } });
  vm.runInContext(source.slice(source.indexOf('function mergeChatMessages('), source.indexOf('function drawChatMessages(')), context);
  context.mergeChatMessages([{ id: 'old', sentAt: 1, text: 'Typo', editedAt: 0 }]);
  assert.equal(context.chatLive.messages[0].text, 'Corrected');
  assert.equal(context.chatLive.messages[0].sentAt, 1);
  assert.equal(context.chatLive.messages[1].id, 'new');
});
test('chat edit saves through the edit endpoint and updates only after server success', async () => {
  let modal, redraws = 0;
  const calls = [], message = { id: 'm', text: 'Original', sentAt: Date.now() };
  const context = vm.createContext({
    chatLive: { key: 'j_a', jobId: 'j', applicantId: 'a', messages: [message] }, escHtml: String,
    showModal: options => { modal = options; }, toast() {},
    document: { getElementById: () => ({ value: 'Corrected' }) },
    API: { editJobMessage: async (...args) => { calls.push(args); return { ok: false, error: 'Expired' }; } },
    drawChatMessages: () => { redraws++; }
  });
  vm.runInContext(source.slice(source.indexOf('function openChatMessageEditor('), source.indexOf('function openJobPostEditor(')), context);
  vm.runInContext(source.slice(source.indexOf('function mergeChatMessages('), source.indexOf('function drawChatMessages(')), context);
  context.openChatMessageEditor(message, 'a', 'Empty');
  assert.equal(await modal.actions[1].fn(), false);
  assert.equal(context.chatLive.messages[0].text, 'Original');
  assert.equal(redraws, 0);
  context.API.editJobMessage = async (...args) => { calls.push(args); return { ok: true, message: { ...message, text: 'Corrected', editedAt: Date.now() } }; };
  await modal.actions[1].fn();
  assert.deepEqual(calls[0], ['j', 'a', 'm', 'Corrected']);
  assert.equal(context.chatLive.messages[0].text, 'Corrected');
  assert.equal(redraws, 1);
});
test('a server purge clears cached messages during polling even while physical deletion is retrying', async () => {
  const context = vm.createContext({
    chatLive: { key: 'j_a', messages: [{ id: 'm', text: 'Old content' }], nextBefore: { at: 1, id: 'm' } },
    API: { getJobMessages: async () => ({ ok: true, messages: [], changedMessages: [], chat: { open: false, reason: 'deleted' } }), watchJobMessages: async () => () => {} },
    setTimeout: () => 1, setInterval: () => 1,
    mergeChatMessages: () => {}, console
  });
  vm.runInContext(source.slice(source.indexOf('function startChatLive('), source.indexOf('function renderChatView(')), context);
  context.startChatLive('j_a', 'j', 'a', () => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(context.chatLive.messages.length, 0);
  assert.equal(context.chatLive.nextBefore, null);
  assert.equal(context.chatLive.chat.reason, 'deleted');
});
