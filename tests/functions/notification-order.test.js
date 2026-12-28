const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('notifications render newest first regardless of read status or input order', () => {
  const source = fs.readFileSync('app.js', 'utf8');
  const body = { innerHTML: '', querySelectorAll: () => [] };
  const context = vm.createContext({
    notifState: { items: [
      { id: 'old', createdAt: 1700000000000, title: 'Old unread', read: false },
      { id: 'new', createdAt: '2026-12-28T05:00:00Z', title: 'Newest read', read: true },
      { id: 'middle', createdAt: { seconds: 1750000000 }, title: 'Middle', read: false }
    ] }, escHtml: s => s || '', notifKind: () => 'job', notifIcon: () => '', timeAgo: String
  });
  vm.runInContext(source.slice(source.indexOf('function drawNotificationList('), source.indexOf('async function toggleNotificationsSlideover(')), context);
  context.drawNotificationList({ querySelector: sel => sel === '.slideover-body' ? body : null });
  assert.ok(body.innerHTML.indexOf('Newest read') < body.innerHTML.indexOf('Middle'));
  assert.ok(body.innerHTML.indexOf('Middle') < body.innerHTML.indexOf('Old unread'));
});
