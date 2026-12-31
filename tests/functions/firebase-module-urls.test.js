const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Replace only the module fetch operation; exercise the application's actual URL,
// async caching and retry logic without connecting tests to production Firebase.
function loader(kind, scriptUrl, baseURI, failFirst = false) {
  const source = fs.readFileSync(`${kind}.js`, 'utf8');
  const code = kind === 'auth'
    ? source.slice(source.indexOf('let firebaseGoogleUser'), source.indexOf('function friendlyFirebaseAuthError('))
    : `${source.match(/const firebaseDataScriptUrl = [^\n]+/)[0]}\nlet firebaseDataModulesPromise = null;\n${source.slice(source.indexOf('async function getFirebaseDataModules('), source.indexOf('// Job post attachments:'))}`;
  const imported = [], document = { currentScript: scriptUrl ? { src: scriptUrl } : null, baseURI };
  let failed = false;
  const context = vm.createContext({ URL, document, loadModule: async specifier => {
    imported.push(specifier);
    if (failFirst && !failed && specifier.endsWith('/firebase.js')) { failed = true; throw new Error('Temporary load failure'); }
    return specifier.endsWith('/firebase.js') ? { app: 'test-config' } : { sdk: true };
  } });
  vm.runInContext(code.replaceAll('import(', 'loadModule('), context);
  document.currentScript = null;
  return { imported, load: () => context[kind === 'auth' ? 'getFirebaseAuthModules' : 'getFirebaseDataModules']() };
}

for (const kind of ['auth', 'api']) {
  test(`${kind}: local, subfolder and cross-origin scripts use an absolute Firebase module URL`, async () => {
    for (const [script, base, expected] of [
      [`http://localhost:5500/${kind}.js?v=2`, 'http://localhost:5500/index.html', 'http://localhost:5500/firebase.js'],
      [`https://example.test/prototype-acatech/${kind}.js?v=2`, 'https://example.test/prototype-acatech/#/jobs/dms', 'https://example.test/prototype-acatech/firebase.js'],
      [`http://127.0.0.1:4178/assets/${kind}.js`, 'http://127.0.0.1:4177/index.html', 'http://127.0.0.1:4178/assets/firebase.js'],
      [null, 'http://localhost:5500/sub/index.html', 'http://localhost:5500/sub/firebase.js']
    ]) {
      const fixture = loader(kind, script, base);
      assert.equal((await fixture.load()).app, 'test-config');
      assert.equal(fixture.imported[0], expected);
      const count = fixture.imported.length;
      await fixture.load(); assert.equal(fixture.imported.length, count);
    }
  });
  test(`${kind}: a failed module load can be retried`, async () => {
    const fixture = loader(kind, `http://localhost:5500/${kind}.js`, 'http://localhost:5500/', true);
    await assert.rejects(fixture.load(), /Temporary load failure/);
    assert.equal((await fixture.load()).app, 'test-config');
    assert.equal(fixture.imported.filter(url => url.endsWith('/firebase.js')).length, 2);
  });
}
