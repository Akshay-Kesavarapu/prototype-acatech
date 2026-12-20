const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('app.js', 'utf8');
function functionSource(name, nextName) {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf(`function ${nextName}(`, start);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end);
}

test('theme controls update their labels when toggled', () => {
  const label = { innerHTML: '' };
  const controls = {
    'topbar-theme-toggle': { innerHTML: '' },
    'profile-sa-theme-btn': { innerHTML: '' },
    'profile-theme-toggle-btn': { innerHTML: '' },
    'sa-theme-toggle': { querySelector: () => label }
  };
  const context = vm.createContext({
    currentTheme: 'light', ICONS: { sun: 'sun', moon: 'moon' },
    document: { documentElement: { setAttribute() {} }, getElementById: id => controls[id] },
    localStorage: { setItem() {} }
  });
  vm.runInContext(functionSource('toggleTheme', 'uid'), context);
  vm.runInContext('toggleTheme()', context);
  assert.match(controls['profile-theme-toggle-btn'].innerHTML, /Light mode/);
  assert.match(label.innerHTML, /dark/);
  vm.runInContext('toggleTheme()', context);
  assert.match(controls['profile-sa-theme-btn'].innerHTML, /Dark mode/);
  assert.match(label.innerHTML, /light/);
});
