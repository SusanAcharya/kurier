import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { Collection, Environment, Folder, Item, RequestDef, ResponseData, TestResult, cloneWithNewIds, countRequests, findItem, newCollection, newId, newRequest, normalizeRequest, walk } from './model';
import { Store, readJson } from './store';
import { buildVarMap, resolve } from './vars';
import { CookieJar, PreparedRequest, prepare, send } from './http';
import { extractVars, runAssertions } from './tests';
import { CollectionsTree, ColNode, EnvNode, EnvTree, HistoryTree, findParentList } from './trees';
import { RequestPanel } from './panels/requestPanel';
import { EnvPanel } from './panels/envPanel';
import { ImportReport, exportPostman, importPostmanCollection, importPostmanEnvironment, isPostmanCollection, isPostmanEnvironment } from './importers/postman';
import { findThunderSources, importThunderJson, importThunderSource, isThunderJson } from './importers/thunder';
import { parseCurl, toCurl } from './importers/curl';

export interface Located { col: Collection; item: Item; parents: Folder[] }

export interface ExecResult {
  ok: boolean;
  response?: ResponseData;
  error?: string;
  tests: TestResult[];
  setVars: { name: string; value: string }[];
  warnings: string[];
}

export class Kurier {
  store: Store;
  private cookieJar = new CookieJar();
  private status: vscode.StatusBarItem;
  private envTree!: EnvTree;
  output = vscode.window.createOutputChannel('Kurier');

  constructor(readonly ctx: vscode.ExtensionContext) {
    this.store = new Store(this.dataDir(), this.storeOpts());
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    this.status.command = 'kurier.selectEnvironment';
    this.status.tooltip = 'Kurier environment (click to change)';
    ctx.subscriptions.push(this.status, this.output);
  }

  config() {
    const c = vscode.workspace.getConfiguration('kurier');
    return {
      dataFolder: c.get<string>('dataFolder', '.kurier'),
      timeout: c.get<number>('timeout', 30000),
      followRedirects: c.get<boolean>('followRedirects', true),
      strictSSL: c.get<boolean>('strictSSL', true),
      historyLimit: c.get<number>('historyLimit', 100),
      saveHistoryToGit: c.get<boolean>('saveHistoryToGit', false),
    };
  }

  private storeOpts() { const c = this.config(); return { historyLimit: c.historyLimit, historyInGit: c.saveHistoryToGit }; }

  /** .kurier in the first workspace folder, or the extension's own storage when no folder is open. */
  dataDir(): string {
    const folder = vscode.workspace.workspaceFolders?.[0];
    const name = this.config().dataFolder || '.kurier';
    if (folder && folder.uri.scheme === 'file') return path.isAbsolute(name) ? name : path.join(folder.uri.fsPath, name);
    return path.join(this.ctx.globalStorageUri.fsPath, 'data');
  }

  /** Base folder for relative file paths in requests (the project root). */
  dataDirParent(): string {
    const folder = vscode.workspace.workspaceFolders?.[0];
    return folder && folder.uri.scheme === 'file' ? folder.uri.fsPath : os.homedir();
  }

  // ----- environments -----
  activeEnv(): string | undefined {
    const n = this.ctx.workspaceState.get<string>('kurier.activeEnv');
    return n && this.store.environments.some((e) => e.name === n) && n !== 'Global' ? n : undefined;
  }

  async setActiveEnv(name: string | undefined) {
    await this.ctx.workspaceState.update('kurier.activeEnv', name);
    this.updateStatus();
    this.envTree.refresh();
    RequestPanel.broadcastEnv(this);
  }

  private updateStatus() {
    const env = this.activeEnv();
    this.status.text = `$(server-environment) ${env || 'No Environment'}`;
    this.status.show();
  }

  variables(col?: Collection) {
    return buildVarMap(this.store.globalVariables(), col?.variables, this.store.envVariables(this.activeEnv()));
  }

  variableNames(col?: Collection): string[] { return [...this.variables(col).keys()].sort(); }

  // ----- locating requests -----
  locate(id: string, colId?: string): Located | undefined {
    const cols = colId ? this.store.collections.filter((c) => c.id === colId) : this.store.collections;
    for (const col of cols) {
      const f = findItem(col, id);
      if (f) return { col, item: f.item, parents: f.parents };
    }
    return colId ? this.locate(id) : undefined;
  }

  prepareForSnippet(req: RequestDef, loc?: Located): PreparedRequest {
    return prepare(req, this.variables(loc?.col), loc?.parents || [], loc?.col, this.dataDirParent());
  }

  // ----- sending -----
  async execute(req: RequestDef, loc: Located | undefined, signal?: AbortSignal): Promise<ExecResult> {
    const cfg = this.config();
    const vars = this.variables(loc?.col);
    const warnings: string[] = [];
    let prep: PreparedRequest;
    try {
      prep = prepare(req, vars, loc?.parents || [], loc?.col, this.dataDirParent());
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e), tests: [], setVars: [], warnings };
    }
    const missing = new Set<string>();
    const scan = (s: string) => { const re = /\{\{\s*([^{}]+?)\s*\}\}/g; let m; while ((m = re.exec(s))) missing.add(m[1]); };
    scan(prep.url);
    prep.headers.forEach(([k, v]) => { scan(k); scan(v); });
    if (missing.size) warnings.push(`Unknown variable${missing.size > 1 ? 's' : ''}: ${[...missing].map((m) => `{{${m}}}`).join(', ')}${this.activeEnv() ? '' : ' (no environment selected)'}`);

    const s = req.settings || {};
    const entry = { id: newId(), at: new Date().toISOString(), request: JSON.parse(JSON.stringify(req)) as RequestDef } as any;
    try {
      const response = await send(prep, {
        timeout: s.timeout ?? cfg.timeout,
        followRedirects: s.followRedirects ?? cfg.followRedirects,
        strictSSL: s.strictSSL ?? cfg.strictSSL,
        signal,
        cookieJar: this.cookieJar,
      });
      const tests = runAssertions(req.tests, response);
      const setVars = extractVars(req.setVars, response);
      const target = this.activeEnv() || 'Global';
      for (const v of setVars) this.store.setVariable(target, v.name, v.value);
      entry.status = response.status;
      entry.time = response.time;
      this.store.addHistory(entry);
      return { ok: true, response, tests, setVars, warnings };
    } catch (e: any) {
      entry.error = e?.message || String(e);
      this.store.addHistory(entry);
      return { ok: false, error: entry.error, tests: [], setVars: [], warnings };
    }
  }

  // ----- saving -----
  async saveRequest(req: RequestDef, colId?: string): Promise<{ colId: string } | undefined> {
    const loc = this.locate(req.id, colId);
    if (loc && loc.item.type === 'request') {
      const target = loc.item as RequestDef;
      for (const k of Object.keys(target)) delete (target as any)[k];
      Object.assign(target, normalizeRequest(req));
      this.store.saveCollection(loc.col);
      return { colId: loc.col.id };
    }
    const dest = await this.pickDestination('Save request to…');
    if (!dest) return undefined;
    if (!req.name || req.name === 'New Request') {
      const name = await vscode.window.showInputBox({ prompt: 'Request name', value: suggestName(req) });
      if (name === undefined) return undefined;
      req.name = name || suggestName(req);
    }
    const copy = normalizeRequest(req);
    dest.list.push(copy);
    this.store.saveCollection(dest.col);
    return { colId: dest.col.id };
  }

  async pickDestination(title: string): Promise<{ col: Collection; list: Item[] } | undefined> {
    type P = vscode.QuickPickItem & { col?: Collection; list?: Item[]; create?: boolean };
    const picks: P[] = [{ label: '$(add) New collection…', create: true }];
    for (const col of this.store.collections) {
      picks.push({ label: `$(library) ${col.name}`, col, list: col.items });
      walk(col.items, (it, parents) => {
        if (it.type === 'folder') picks.push({ label: `$(folder) ${[...parents.map((p) => p.name), it.name].join(' / ')}`, description: col.name, col, list: it.items });
      });
    }
    const p = await vscode.window.showQuickPick(picks, { title, placeHolder: 'Collection or folder' });
    if (!p) return undefined;
    if (p.create) {
      const col = await this.createCollection();
      return col ? { col, list: col.items } : undefined;
    }
    return { col: p.col!, list: p.list! };
  }

  async createCollection(): Promise<Collection | undefined> {
    const name = await vscode.window.showInputBox({ prompt: 'Collection name', placeHolder: 'My API' });
    if (!name) return undefined;
    const col = newCollection(name);
    this.store.saveCollection(col);
    return col;
  }

  // ----- import -----
  async applyImport(rep: ImportReport, source: string): Promise<void> {
    const existingCols = new Set(this.store.collections.map((c) => c.name.toLowerCase()));
    for (const col of rep.collections) {
      let name = col.name; let i = 2;
      while (existingCols.has(name.toLowerCase())) name = `${col.name} (${i++})`;
      col.name = name;
      existingCols.add(name.toLowerCase());
      this.store.saveCollection(col, true);
    }
    const existingEnvs = new Set(this.store.environments.map((e) => e.name.toLowerCase()));
    for (const env of rep.environments) {
      if (env.name === 'Global' && existingEnvs.has('global')) {
        // merge globals instead of creating a second Global
        const g = this.store.environments.find((e) => e.name === 'Global')!;
        for (const v of env.variables) if (!g.variables.some((x) => x.name === v.name)) g.variables.push(v);
        this.store.saveEnvironment(g);
        continue;
      }
      let name = env.name; let i = 2;
      while (existingEnvs.has(name.toLowerCase())) name = `${env.name} (${i++})`;
      env.name = name;
      existingEnvs.add(name.toLowerCase());
      this.store.saveEnvironment(env);
    }
    this.store.load();
    const parts = [];
    if (rep.collections.length) parts.push(`${rep.collections.length} collection${rep.collections.length > 1 ? 's' : ''} (${rep.requests} request${rep.requests === 1 ? '' : 's'})`);
    if (rep.environments.length) parts.push(`${rep.environments.length} environment${rep.environments.length > 1 ? 's' : ''}`);
    const summary = parts.length ? `Imported ${parts.join(' and ')} from ${source}.` : `Nothing to import found in ${source}.`;
    this.output.appendLine(`[import] ${summary}`);
    for (const n of rep.notes) this.output.appendLine(`  - ${n}`);
    const buttons = rep.notes.length ? ['Show details'] : [];
    void vscode.window.showInformationMessage(summary + (rep.notes.length ? ` ${rep.notes.length} note${rep.notes.length > 1 ? 's' : ''}.` : ''), ...buttons).then((b) => { if (b) this.output.show(); });
    if (rep.collections.length) await vscode.commands.executeCommand('kurier.collections.focus');
  }

  importJson(json: any, fileName: string): ImportReport {
    if (isThunderJson(json)) return importThunderJson(json);
    if (isPostmanCollection(json)) return importPostmanCollection(json);
    if (isPostmanEnvironment(json)) return importPostmanEnvironment(json);
    if (json && json.kurier === 1 && Array.isArray(json.items)) {
      const col = cloneWithNewIds(json as Collection);
      return { collections: [col], environments: [], requests: countRequests(col.items), notes: [] };
    }
    if (json && json.kurier === 1 && Array.isArray(json.variables)) return { collections: [], environments: [json as Environment], requests: 0, notes: [] };
    throw new Error(`${path.basename(fileName)} is not a Thunder Client, Postman v2 or Kurier file.`);
  }

  async importFiles(uris: readonly vscode.Uri[] | undefined) {
    if (!uris || !uris.length) return;
    const total: ImportReport = { collections: [], environments: [], requests: 0, notes: [] };
    for (const u of uris) {
      const json = readJson(u.fsPath);
      if (json === undefined) { total.notes.push(`${path.basename(u.fsPath)}: not valid JSON.`); continue; }
      try {
        const r = Array.isArray(json) ? mergeReports(json.map((j) => this.importJson(j, u.fsPath))) : this.importJson(json, u.fsPath);
        total.collections.push(...r.collections); total.environments.push(...r.environments); total.requests += r.requests; total.notes.push(...r.notes);
      } catch (e: any) { total.notes.push(e.message); }
    }
    await this.applyImport(total, uris.length === 1 ? path.basename(uris[0].fsPath) : `${uris.length} files`);
  }

  async importThunder() {
    const roots = (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
    const sources = findThunderSources(roots);
    type P = vscode.QuickPickItem & { src?: (typeof sources)[number]; file?: boolean };
    const picks: P[] = sources.map((s) => ({ label: `$(database) ${s.label}`, description: s.summary, detail: s.path, src: s }));
    picks.push({ label: '$(file) Choose exported JSON file(s)…', detail: 'Thunder Client collection or environment exports', file: true });
    const pick = sources.length
      ? await vscode.window.showQuickPick(picks, { title: 'Import from Thunder Client', placeHolder: `Found ${sources.length} place${sources.length > 1 ? 's' : ''} with Thunder Client data on this computer` })
      : picks[0];
    if (!pick) return;
    if (pick.file || !pick.src) {
      const uris = await vscode.window.showOpenDialog({ canSelectMany: true, filters: { 'JSON': ['json'] }, title: 'Thunder Client export files' });
      return this.importFiles(uris);
    }
    try {
      const rep = importThunderSource(pick.src);
      await this.applyImport(rep, pick.src.label);
    } catch (e: any) {
      void vscode.window.showErrorMessage(`Kurier: could not read Thunder Client data: ${e.message}`);
    }
  }

  // ----- runner -----
  async runItems(col: Collection, items: Item[], title: string) {
    const list: { req: RequestDef; parents: Folder[] }[] = [];
    walk(items, (it, parents) => { if (it.type === 'request') list.push({ req: it, parents }); });
    if (!list.length) { void vscode.window.showInformationMessage('No requests to run.'); return; }
    this.output.show(true);
    this.output.appendLine(`\n▶ Running ${title} (${list.length} requests)${this.activeEnv() ? ` with environment ${this.activeEnv()}` : ''}`);
    let passed = 0, failed = 0, errors = 0;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Kurier: running ${title}`, cancellable: true }, async (progress, token) => {
      for (let i = 0; i < list.length; i++) {
        if (token.isCancellationRequested) { this.output.appendLine('  stopped'); break; }
        const { req } = list[i];
        progress.report({ message: `${i + 1}/${list.length} ${req.name}`, increment: 100 / list.length });
        const loc = this.locate(req.id, col.id);
        const r = await this.execute(req, loc);
        if (!r.ok) { errors++; this.output.appendLine(`  ✗ ${req.method} ${req.name}: ${r.error}`); continue; }
        const failedTests = r.tests.filter((t) => !t.passed);
        const ok = failedTests.length === 0 && r.response!.status < 400;
        if (ok) passed++; else failed++;
        this.output.appendLine(`  ${ok ? '✓' : '✗'} ${req.method} ${req.name}  ${r.response!.status} · ${r.response!.time} ms${r.tests.length ? ` · tests ${r.tests.length - failedTests.length}/${r.tests.length}` : ''}`);
        for (const t of failedTests) this.output.appendLine(`      failed: ${t.label} (got ${t.actual})`);
      }
    });
    const summary = `${title}: ${passed} passed, ${failed} failed, ${errors} errors`;
    this.output.appendLine(`  ${summary}`);
    void vscode.window.showInformationMessage(`Kurier: ${summary}`, 'Show log').then((b) => { if (b) this.output.show(); });
  }

  // ----- webview html -----
  webviewHtml(webview: vscode.Webview, page: 'request' | 'env'): string {
    const nonce = newId() + newId();
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, 'out', 'webview', `${page}.js`));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, 'media', 'webview.css'));
    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data: blob:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-src blob: data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0"><link href="${style}" rel="stylesheet"></head>
<body><div id="app"></div><script nonce="${nonce}" src="${script}"></script></body></html>`;
  }

  // ----- activation -----
  activate() {
    const ctx = this.ctx;
    const colTree = new CollectionsTree(this.store);
    const histTree = new HistoryTree(this.store);
    this.envTree = new EnvTree(this.store, () => this.activeEnv());
    ctx.subscriptions.push(
      vscode.window.createTreeView('kurier.collections', { treeDataProvider: colTree, dragAndDropController: colTree, showCollapseAll: true, canSelectMany: true }),
      vscode.window.createTreeView('kurier.history', { treeDataProvider: histTree }),
      vscode.window.createTreeView('kurier.environments', { treeDataProvider: this.envTree }),
    );
    this.store.load();
    this.updateStatus();
    this.watch();

    const reg = (id: string, fn: (...a: any[]) => any) => ctx.subscriptions.push(vscode.commands.registerCommand(id, async (...a) => {
      try { return await fn(...a); } catch (e: any) { void vscode.window.showErrorMessage(`Kurier: ${e?.message || e}`); }
    }));

    reg('kurier.newRequest', () => RequestPanel.open(this, newRequest(), { isNew: true }));
    reg('kurier.newCollection', () => this.createCollection());
    reg('kurier.openRequest', (n: ColNode | { kind: 'history'; entry: any }) => {
      if (!n) return;
      if (n.kind === 'request') return RequestPanel.open(this, JSON.parse(JSON.stringify(n.req)), { colId: n.col.id });
      if (n.kind === 'history') {
        const r = normalizeRequest(JSON.parse(JSON.stringify(n.entry.request)));
        const loc = this.locate(r.id);
        // if the request still exists in a collection, open the saved one; otherwise a fresh copy
        if (loc && loc.item.type === 'request') return RequestPanel.open(this, JSON.parse(JSON.stringify(loc.item)), { colId: loc.col.id });
        r.id = newId();
        return RequestPanel.open(this, r, { isNew: true });
      }
    });
    reg('kurier.newRequestInFolder', async (n: ColNode) => {
      if (!n || n.kind === 'request') return;
      const list = n.kind === 'collection' ? n.col.items : n.folder.items;
      const name = await vscode.window.showInputBox({ prompt: 'Request name', value: 'New Request' });
      if (name === undefined) return;
      const req = newRequest({ name: name || 'New Request' });
      list.push(req);
      this.store.saveCollection(n.col);
      RequestPanel.open(this, JSON.parse(JSON.stringify(req)), { colId: n.col.id });
    });
    reg('kurier.newFolder', async (n: ColNode) => {
      if (!n || n.kind === 'request') return;
      const name = await vscode.window.showInputBox({ prompt: 'Folder name' });
      if (!name) return;
      const list = n.kind === 'collection' ? n.col.items : n.folder.items;
      list.push({ type: 'folder', id: newId(), name, items: [] });
      this.store.saveCollection(n.col);
    });
    reg('kurier.rename', async (n: ColNode) => {
      if (!n) return;
      const current = n.kind === 'collection' ? n.col.name : n.kind === 'folder' ? n.folder.name : n.req.name;
      const name = await vscode.window.showInputBox({ prompt: 'New name', value: current });
      if (!name || name === current) return;
      if (n.kind === 'collection') return this.store.renameCollection(n.col, name);
      if (n.kind === 'folder') n.folder.name = name; else n.req.name = name;
      this.store.saveCollection(n.col);
      if (n.kind === 'request') { const p = RequestPanel.panels.get(n.req.id); if (p) p.panel.title = name; }
    });
    reg('kurier.duplicate', (n: ColNode) => {
      if (!n) return;
      if (n.kind === 'collection') {
        const c = cloneWithNewIds(n.col); c.name = `${n.col.name} copy`;
        return this.store.saveCollection(c);
      }
      if (n.kind === 'request') {
        const list = findParentList(n.col.items, n.req.id);
        if (!list) return;
        const c = cloneWithNewIds(n.req); c.name = `${n.req.name} copy`;
        list.splice(list.indexOf(n.req) + 1, 0, c);
        this.store.saveCollection(n.col);
      }
    });
    reg('kurier.delete', async (n: ColNode, all?: ColNode[]) => {
      const nodes = all && all.length ? all : n ? [n] : [];
      if (!nodes.length) return;
      const label = nodes.length > 1 ? `${nodes.length} items` : nodes[0].kind === 'collection' ? `collection "${nodes[0].col.name}"` : nodes[0].kind === 'folder' ? `folder "${nodes[0].folder.name}"` : `request "${nodes[0].req.name}"`;
      const ok = await vscode.window.showWarningMessage(`Delete ${label}?`, { modal: true, detail: 'This deletes it from the files in your data folder. Git can bring it back if you committed it.' }, 'Delete');
      if (ok !== 'Delete') return;
      const touched = new Set<Collection>();
      for (const x of nodes) {
        if (x.kind === 'collection') { this.store.deleteCollection(x.col); continue; }
        const id = x.kind === 'folder' ? x.folder.id : x.req.id;
        const list = findParentList(x.col.items, id);
        if (list) { list.splice(list.findIndex((i) => i.id === id), 1); touched.add(x.col); }
        if (x.kind === 'request') RequestPanel.panels.get(x.req.id)?.panel.dispose();
      }
      for (const c of touched) if (this.store.collections.includes(c)) this.store.saveCollection(c);
    });
    reg('kurier.copyAsCurl', async (n: ColNode) => {
      if (!n || n.kind !== 'request') return;
      const loc = this.locate(n.req.id, n.col.id);
      await vscode.env.clipboard.writeText(toCurl(this.prepareForSnippet(n.req, loc), n.req.body.type === 'multipart'));
      vscode.window.setStatusBarMessage('Kurier: cURL copied to clipboard', 3000);
    });
    reg('kurier.runCollection', (n: ColNode) => {
      if (!n || n.kind === 'request') return;
      return n.kind === 'collection' ? this.runItems(n.col, n.col.items, n.col.name) : this.runItems(n.col, n.folder.items, n.folder.name);
    });
    reg('kurier.exportCollection', async (n: ColNode) => {
      if (!n || n.kind !== 'collection') return;
      const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(this.dataDirParent(), `${n.col.name}.postman_collection.json`)), filters: { JSON: ['json'] } });
      if (!uri) return;
      fs.writeFileSync(uri.fsPath, JSON.stringify(exportPostman(n.col), null, 2));
      void vscode.window.showInformationMessage(`Exported ${n.col.name} as a Postman v2.1 collection.`);
    });
    reg('kurier.importThunder', () => this.importThunder());
    reg('kurier.importPostman', async () => {
      const uris = await vscode.window.showOpenDialog({ canSelectMany: true, filters: { JSON: ['json'] }, title: 'Postman collection (v2.0/v2.1) or environment export' });
      return this.importFiles(uris);
    });
    reg('kurier.importFile', async () => {
      const uris = await vscode.window.showOpenDialog({ canSelectMany: true, filters: { JSON: ['json'] }, title: 'Thunder Client, Postman or Kurier export' });
      return this.importFiles(uris);
    });
    reg('kurier.importCurl', async () => {
      const clip = await vscode.env.clipboard.readText();
      const text = await vscode.window.showInputBox({ prompt: 'Paste a cURL command', value: /^\s*curl\s/i.test(clip) ? clip : '', ignoreFocusOut: true });
      if (!text) return;
      RequestPanel.open(this, parseCurl(text), { isNew: true });
    });
    reg('kurier.newEnvironment', async () => {
      const name = await vscode.window.showInputBox({ prompt: 'Environment name', placeHolder: 'dev, staging, prod…' });
      if (!name) return;
      if (this.store.environments.some((e) => e.name.toLowerCase() === name.toLowerCase())) throw new Error(`An environment named ${name} already exists.`);
      this.store.saveEnvironment({ kurier: 1, name, variables: [{ name: 'baseUrl', value: 'http://localhost:3000' }] });
      if (!this.activeEnv() && name !== 'Global') await this.setActiveEnv(name);
      EnvPanel.open(this, name);
    });
    reg('kurier.openEnvironment', (e: EnvNode) => e && EnvPanel.open(this, e.name));
    reg('kurier.activateEnvironment', (e: EnvNode) => e && this.setActiveEnv(e.name));
    reg('kurier.renameEnvironment', async (e: EnvNode) => {
      if (!e || e.isGlobal) return;
      const name = await vscode.window.showInputBox({ prompt: 'New name', value: e.name });
      if (!name || name === e.name) return;
      const env = this.store.environments.find((x) => x.name === e.name);
      if (!env) return;
      const wasActive = this.activeEnv() === e.name;
      env.name = name;
      this.store.saveEnvironment(env, e.name);
      if (wasActive) await this.setActiveEnv(name);
    });
    reg('kurier.deleteEnvironment', async (e: EnvNode) => {
      if (!e) return;
      const ok = await vscode.window.showWarningMessage(`Delete environment "${e.name}"?`, { modal: true }, 'Delete');
      if (ok !== 'Delete') return;
      this.store.deleteEnvironment(e.name);
      this.store.saveLocalVariables(e.name, []);
      if (this.activeEnv() === undefined) this.updateStatus();
    });
    reg('kurier.selectEnvironment', async () => {
      const envs = this.store.environments.filter((e) => e.name !== 'Global');
      const picks = [{ label: 'No Environment', name: undefined as string | undefined }, ...envs.map((e) => ({ label: e.name, description: e.name === this.activeEnv() ? 'active' : '', name: e.name as string | undefined }))];
      if (!envs.length) picks.push({ label: '$(add) New Environment…', name: '__new__' });
      const p = await vscode.window.showQuickPick(picks, { title: 'Kurier environment' });
      if (!p) return;
      if (p.name === '__new__') return vscode.commands.executeCommand('kurier.newEnvironment');
      await this.setActiveEnv(p.name);
    });
    reg('kurier.clearHistory', () => this.store.clearHistory());
    reg('kurier.refresh', () => this.store.load());
    reg('kurier.openStorageFolder', async () => {
      fs.mkdirSync(this.store.root, { recursive: true });
      await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(this.store.root));
    });

    ctx.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('kurier.dataFolder')) this.reroot();
      if (e.affectsConfiguration('kurier.historyLimit') || e.affectsConfiguration('kurier.saveHistoryToGit')) this.store.setOptions(this.storeOpts());
    }));
    ctx.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => this.reroot()));
  }

  private watcher?: vscode.FileSystemWatcher;
  private reloadTimer?: NodeJS.Timeout;

  /** Reload when files change on disk (git pull, branch switch, manual edit). */
  private watch() {
    this.watcher?.dispose();
    // Watch through the workspace folder when we can: that also works before .kurier/ exists.
    const folder = vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === 'file' && !path.relative(f.uri.fsPath, this.store.root).startsWith('..'));
    const rel = folder ? path.relative(folder.uri.fsPath, this.store.root).split(path.sep).join('/') : '';
    const pattern = folder && rel && !path.isAbsolute(rel)
      ? new vscode.RelativePattern(folder, `${rel}/**/*.json`)
      : new vscode.RelativePattern(vscode.Uri.file(this.store.root), '**/*.json');
    this.watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const onFs = (u: vscode.Uri) => {
      if (this.store.isOwnWrite(u.fsPath) || u.fsPath.includes('.tmp-')) return;
      clearTimeout(this.reloadTimer);
      this.reloadTimer = setTimeout(() => this.store.load(), 300);
    };
    this.watcher.onDidChange(onFs); this.watcher.onDidCreate(onFs); this.watcher.onDidDelete(onFs);
    this.ctx.subscriptions.push(this.watcher);
  }

  private reroot() {
    this.store.root = this.dataDir();
    this.store.load();
    this.watch();
    this.updateStatus();
  }
}

function mergeReports(list: ImportReport[]): ImportReport {
  return list.reduce((a, r) => ({ collections: [...a.collections, ...r.collections], environments: [...a.environments, ...r.environments], requests: a.requests + r.requests, notes: [...a.notes, ...r.notes] }), { collections: [], environments: [], requests: 0, notes: [] } as ImportReport);
}

function suggestName(req: RequestDef): string {
  try {
    const u = new URL(resolve(req.url, new Map()).replace(/\{\{[^}]+\}\}/g, 'x').replace(/^(?!https?:\/\/)/, 'http://'));
    const p = u.pathname.replace(/\/$/, '');
    return `${req.method} ${p || '/'}`;
  } catch { return `${req.method} request`; }
}

let app: Kurier | undefined;

export function activate(ctx: vscode.ExtensionContext) {
  app = new Kurier(ctx);
  app.activate();
  return { app, RequestPanel, EnvPanel }; // exposed for integration tests
}

export function deactivate() { app = undefined; }
