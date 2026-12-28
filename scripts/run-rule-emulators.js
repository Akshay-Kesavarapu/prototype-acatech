const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const cli = path.join(path.dirname(require.resolve('firebase-tools/package.json')), 'lib', 'bin', 'firebase.js');
const result = spawnSync(process.execPath, [
  cli, 'emulators:exec', '--project', 'demo-hiretrainers-rules', '--only', 'firestore,storage',
  'node scripts/run-tests.js rules'
], { cwd: root, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
