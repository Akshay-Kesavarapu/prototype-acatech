const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Enumerate explicitly: wildcard quoting differs between Windows shells and Node versions.
const scope = process.argv[2];
if (!['functions', 'rules'].includes(scope)) throw new Error('Choose functions or rules.');
const root = path.resolve(__dirname, '..');
const directory = path.join(root, 'tests', scope);
const files = fs.readdirSync(directory).filter(name => name.endsWith('.test.js')).sort().map(name => path.join(directory, name));
if (!files.length) throw new Error(`No ${scope} tests found.`);
console.log(`Running ${files.length} ${scope} test files.`);
const args = ['--test', ...(scope === 'rules' ? ['--test-concurrency=1'] : []), ...files];
const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
