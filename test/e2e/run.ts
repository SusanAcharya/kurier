// Launch a real VS Code with the extension and run suite.ts inside it.
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { runTests } from '@vscode/test-electron';

async function main() {
  const root = path.resolve(__dirname, '..');
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kurier-e2e-ws-'));
  // a project that has Thunder Client's "save to workspace" folder
  fs.mkdirSync(path.join(ws, 'thunder-tests'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'thunder-tests', 'thunderCollection.json'), JSON.stringify([{ _id: 'c1', colName: 'E2E API', folders: [{ _id: 'f1', name: 'Users', containerId: '', sortNum: 1 }] }]));
  fs.writeFileSync(path.join(ws, 'thunder-tests', 'thunderclient.json'), JSON.stringify([
    { _id: 'r1', colId: 'c1', containerId: 'f1', name: 'Login', url: '{{baseUrl}}/login', method: 'POST', sortNum: 1, body: { type: 'json', raw: '{"user":"a"}' },
      tests: [{ type: 'res-code', custom: '', action: 'equal', value: '200' }, { type: 'set-env-var', custom: 'json.token', action: 'setto', value: '{{token}}' }] },
    { _id: 'r2', colId: 'c1', containerId: 'f1', name: 'Me', url: '{{baseUrl}}/me', method: 'GET', sortNum: 2, auth: { type: 'bearer', bearer: '{{token}}' } },
  ]));
  fs.writeFileSync(path.join(ws, 'thunder-tests', 'thunderEnvironment.json'), JSON.stringify([{ _id: 'e1', name: 'local', data: [{ name: 'baseUrl', value: 'http://127.0.0.1:1' }] }]));
  const version = process.env.KURIER_VSCODE_VERSION || 'stable';
  await runTests({
    version,
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(__dirname, 'suite.js'),
    launchArgs: [ws, '--user-data-dir=' + fs.mkdtempSync('/tmp/kud-'), '--extensions-dir=' + fs.mkdtempSync('/tmp/kex-'), '--disable-extensions', '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust'],
    extensionTestsEnv: { KURIER_E2E_WS: ws },
  });
}

main().catch((e) => { console.error(e); process.exit(1); });
