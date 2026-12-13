// Runs inside VS Code. Plain assertions, no test framework.
import * as vscode from 'vscode';
import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { AddressInfo } from 'net';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined | false, what: string, ms = 10000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(50); }
  throw new Error(`timed out waiting for ${what}`);
}

export async function run(): Promise<void> {
  const log = (s: string) => console.log(`[e2e] ${s}`);
  const ws = process.env.KURIER_E2E_WS!;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/login') res.end(JSON.stringify({ token: 'tok-' + JSON.parse(body).user }));
      else if (req.url === '/me') res.end(JSON.stringify({ auth: req.headers.authorization || null }));
      else { res.statusCode = 404; res.end('{}'); }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const ext = vscode.extensions.all.find((e) => e.packageJSON.name === 'kurier');
    assert.ok(ext, 'extension not found');
    const api: any = await ext!.activate();
    const app = api.app;
    log(`activated ${ext!.id} on VS Code ${vscode.version}`);

    // every contributed command is registered
    const all = new Set(await vscode.commands.getCommands(true));
    for (const c of ext!.packageJSON.contributes.commands) assert.ok(all.has(c.command), `command not registered: ${c.command}`);
    log(`${ext!.packageJSON.contributes.commands.length} commands registered`);

    // Thunder Client data in the workspace is found and imported
    const { findThunderSources, importThunderSource } = require(path.join(ext!.extensionPath, 'out-test-e2e', 'thunder-lib.js'));
    const sources = findThunderSources([ws]).filter((s: any) => s.path.startsWith(ws));
    assert.equal(sources.length, 1, 'thunder-tests folder not found');
    await app.applyImport(importThunderSource(sources[0]), sources[0].label);
    const colFile = path.join(ws, '.kurier', 'collections', 'e2e-api.json');
    assert.ok(fs.existsSync(colFile), 'collection file not written');
    assert.ok(fs.existsSync(path.join(ws, '.kurier', 'environments', 'local.json')), 'environment file not written');
    assert.ok(fs.readFileSync(path.join(ws, '.kurier', '.gitignore'), 'utf8').includes('*.local.json'));
    const col = app.store.collections.find((c: any) => c.name === 'E2E API');
    assert.ok(col);
    log('imported Thunder Client workspace data');

    // point the environment at our server, make it active
    const env = app.store.environments.find((e: any) => e.name === 'local');
    env.variables = [{ name: 'baseUrl', value: base }];
    app.store.saveEnvironment(env);
    await app.setActiveEnv('local');

    // send Login: tests run and token is saved to the environment
    const login = col.items[0].items[0];
    const r1 = await app.execute(login, app.locate(login.id, col.id));
    assert.ok(r1.ok, r1.error);
    assert.equal(r1.response.status, 200);
    assert.deepEqual(r1.tests.map((t: any) => t.passed), [true]);
    assert.deepEqual(r1.setVars, [{ name: 'token', value: 'tok-a' }]);
    // send Me: bearer auth uses the saved token
    const me = col.items[0].items[1];
    const r2 = await app.execute(me, app.locate(me.id, col.id));
    assert.equal(JSON.parse(r2.response.body).auth, 'Bearer tok-a');
    assert.equal(app.store.history.length, 2);
    assert.ok(fs.existsSync(path.join(ws, '.kurier', 'history.json')));
    log('requests, tests, variable chaining and history work');

    // the request editor webview loads and renders under its CSP
    const opened = await vscode.commands.executeCommand<any>('kurier.openRequest', { kind: 'request', col, req: login });
    const panel = opened?.panel ?? api.RequestPanel.panels.get(login.id)?.panel;
    assert.ok(panel, 'panel not created');
    const msgs: any[] = [];
    panel.webview.onDidReceiveMessage((m: any) => msgs.push(m));
    // the webview may have said "ready" already; ask it to reload to see a full cycle
    await until(() => api.RequestPanel.panels.get(login.id), 'panel registered');
    panel.webview.html = panel.webview.html + ' ';
    await until(() => msgs.some((m) => m.type === 'rendered'), 'request webview to render', 20000);
    assert.ok(!msgs.some((m) => m.type === 'webviewError'), 'webview error: ' + JSON.stringify(msgs.find((m) => m.type === 'webviewError')));
    log('request webview rendered');

    // environment editor webview too
    await vscode.commands.executeCommand('kurier.openEnvironment', { name: 'local' });
    const envPanel = await until(() => api.EnvPanel.panels.get('local'), 'env panel');
    const envMsgs: any[] = [];
    envPanel.panel.webview.onDidReceiveMessage((m: any) => envMsgs.push(m));
    envPanel.panel.webview.html = envPanel.panel.webview.html + ' ';
    await until(() => envMsgs.some((m) => m.type === 'rendered'), 'env webview to render', 20000);
    assert.ok(!envMsgs.some((m) => m.type === 'webviewError'));
    log('environment webview rendered');

    // collection runner
    await app.runItems(col, col.items, col.name);
    assert.equal(app.store.history.length, 4);
    log('collection runner works');

    // export to Postman and import back through the generic importer
    const { exportPostman } = require(path.join(ext!.extensionPath, 'out-test-e2e', 'thunder-lib.js'));
    const rep = app.importJson(exportPostman(col), 'x.json');
    assert.equal(rep.requests, 2);
    log('Postman export/import works');
    log('ALL PASSED');
  } finally {
    server.close();
  }
}
