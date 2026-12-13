import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { RequestDef, normalizeRequest } from '../model';
import type { Kurier } from '../extension';
import { parseCurl, looksLikeCurl, toCurl } from '../importers/curl';

/** One editor tab per request, like a normal file. */
export class RequestPanel {
  static panels = new Map<string, RequestPanel>();
  private abort?: AbortController;
  private dirty = false;

  static open(app: Kurier, req: RequestDef, opts: { colId?: string; isNew?: boolean; preview?: boolean } = {}): RequestPanel {
    const existing = RequestPanel.panels.get(req.id);
    if (existing) { existing.panel.reveal(); return existing; }
    const panel = vscode.window.createWebviewPanel('kurier.request', req.name, { viewColumn: vscode.ViewColumn.Active, preserveFocus: false }, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(app.ctx.extensionUri, 'out'), vscode.Uri.joinPath(app.ctx.extensionUri, 'media')],
    });
    const p = new RequestPanel(app, panel, req, opts.colId, !!opts.isNew);
    RequestPanel.panels.set(req.id, p);
    return p;
  }

  static broadcastEnv(app: Kurier) {
    for (const p of RequestPanel.panels.values()) p.postEnv();
  }

  private constructor(private app: Kurier, readonly panel: vscode.WebviewPanel, private req: RequestDef, private colId: string | undefined, private isNew: boolean) {
    panel.iconPath = vscode.Uri.joinPath(app.ctx.extensionUri, 'media', 'tab.svg');
    panel.webview.html = app.webviewHtml(panel.webview, 'request');
    panel.onDidDispose(() => {
      this.abort?.abort();
      RequestPanel.panels.delete(this.req.id);
    });
    panel.webview.onDidReceiveMessage((m) => this.onMessage(m).catch((e) => this.post({ type: 'error', message: String(e?.message || e) })));
  }

  private post(m: unknown) { void this.panel.webview.postMessage(m); }

  private location() {
    return this.colId ? this.app.locate(this.req.id, this.colId) : undefined;
  }

  postEnv() {
    this.post({ type: 'env', env: this.app.activeEnv() || null, vars: this.app.variableNames(this.location()?.col) });
  }

  private load() {
    const loc = this.location();
    this.post({
      type: 'load',
      request: this.req,
      collection: loc?.col.name || null,
      path: loc ? loc.parents.map((p) => p.name) : [],
      isNew: this.isNew || !loc,
      config: { strictSSL: this.app.config().strictSSL },
    });
    this.postEnv();
  }

  private title() {
    this.panel.title = (this.dirty ? '● ' : '') + (this.req.name || 'Request');
  }

  private async onMessage(m: any) {
    switch (m.type) {
      case 'ready': this.load(); break;
      case 'change':
        this.req = normalizeRequest(m.request);
        this.dirty = !!m.dirty;
        this.title();
        break;
      case 'send': {
        this.req = normalizeRequest(m.request);
        this.abort?.abort();
        this.abort = new AbortController();
        const loc = this.location();
        const result = await this.app.execute(this.req, loc, this.abort.signal);
        this.post({ type: 'response', ...result });
        this.postEnv();
        break;
      }
      case 'cancel': this.abort?.abort(); break;
      case 'save': {
        this.req = normalizeRequest(m.request);
        const saved = await this.app.saveRequest(this.req, this.colId);
        if (saved) {
          this.colId = saved.colId;
          this.isNew = false;
          this.dirty = false;
          this.title();
          this.post({ type: 'saved' });
          this.load();
        }
        break;
      }
      case 'curlPaste': {
        if (!looksLikeCurl(m.text)) return;
        const parsed = parseCurl(m.text);
        parsed.id = this.req.id;
        if (this.req.name && this.req.name !== 'New Request') parsed.name = this.req.name;
        this.req = parsed;
        this.post({ type: 'load', request: this.req, collection: this.location()?.col.name || null, path: this.location()?.parents.map((p) => p.name) || [], isNew: this.isNew, keepDirty: true, config: { strictSSL: this.app.config().strictSSL } });
        vscode.window.setStatusBarMessage('Kurier: imported cURL command', 3000);
        break;
      }
      case 'copyCurl': {
        this.req = normalizeRequest(m.request);
        const prep = this.app.prepareForSnippet(this.req, this.location());
        await vscode.env.clipboard.writeText(toCurl(prep, this.req.body.type === 'multipart'));
        vscode.window.setStatusBarMessage('Kurier: cURL copied to clipboard', 3000);
        break;
      }
      case 'copy':
        await vscode.env.clipboard.writeText(String(m.text ?? ''));
        vscode.window.setStatusBarMessage('Kurier: copied', 2000);
        break;
      case 'openInEditor': {
        const doc = await vscode.workspace.openTextDocument({ content: String(m.content ?? ''), language: m.language || 'plaintext' });
        await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true });
        break;
      }
      case 'saveResponse': {
        const ext = m.ext || 'txt';
        const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(this.app.dataDirParent(), `response.${ext}`)) });
        if (!uri) return;
        const buf = m.encoding === 'base64' ? Buffer.from(m.content, 'base64') : Buffer.from(String(m.content), 'utf8');
        fs.writeFileSync(uri.fsPath, buf);
        vscode.window.setStatusBarMessage(`Kurier: saved ${path.basename(uri.fsPath)}`, 3000);
        break;
      }
      case 'pickFile': {
        const picked = await vscode.window.showOpenDialog({ canSelectMany: false, defaultUri: vscode.Uri.file(this.app.dataDirParent()) });
        if (!picked || !picked[0]) return;
        const base = this.app.dataDirParent();
        let p = picked[0].fsPath;
        const rel = path.relative(base, p);
        if (!rel.startsWith('..') && !path.isAbsolute(rel)) p = rel.split(path.sep).join('/');
        this.post({ type: 'filePicked', field: m.field, path: p });
        break;
      }
      case 'webviewError':
        this.app.output.appendLine(`[webview error] ${m.message} ${m.where || ''}`);
        break;
      case 'selectEnv':
        await vscode.commands.executeCommand('kurier.selectEnvironment');
        break;
      case 'openSettings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'kurier.');
        break;
    }
  }
}
