import * as vscode from 'vscode';
import type { Kurier } from '../extension';
import { KV } from '../model';
import { RequestPanel } from './requestPanel';

interface Row extends KV { private?: boolean }

export class EnvPanel {
  static panels = new Map<string, EnvPanel>();

  static open(app: Kurier, name: string) {
    const ex = EnvPanel.panels.get(name);
    if (ex) { ex.panel.reveal(); return; }
    const panel = vscode.window.createWebviewPanel('kurier.env', `Env: ${name}`, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(app.ctx.extensionUri, 'out'), vscode.Uri.joinPath(app.ctx.extensionUri, 'media')],
    });
    EnvPanel.panels.set(name, new EnvPanel(app, panel, name));
  }

  private constructor(private app: Kurier, readonly panel: vscode.WebviewPanel, private name: string) {
    panel.iconPath = vscode.Uri.joinPath(app.ctx.extensionUri, 'media', 'tab.svg');
    panel.webview.html = app.webviewHtml(panel.webview, 'env');
    panel.onDidDispose(() => EnvPanel.panels.delete(this.name));
    panel.webview.onDidReceiveMessage((m) => this.onMessage(m));
  }

  private load() {
    const store = this.app.store;
    const env = store.environments.find((e) => e.name === this.name);
    const rows: Row[] = [
      ...(env?.variables || []).map((v) => ({ ...v })),
      ...store.localVariables(this.name).map((v) => ({ ...v, private: true })),
    ];
    void this.panel.webview.postMessage({
      type: 'load',
      name: this.name,
      rows,
      active: this.app.activeEnv() === this.name,
      isGlobal: this.name === 'Global',
      file: store.environmentFile(this.name) ? vscode.workspace.asRelativePath(store.environmentFile(this.name)!) : null,
    });
  }

  private onMessage(m: any) {
    switch (m.type) {
      case 'ready': this.load(); break;
      case 'save': {
        const rows: Row[] = (m.rows || []).filter((r: Row) => r.name && r.name.trim());
        const clean = (r: Row): KV => ({ name: r.name.trim(), value: r.value ?? '', ...(r.enabled === false ? { enabled: false } : {}) });
        const shared = rows.filter((r) => !r.private).map(clean);
        const priv = rows.filter((r) => r.private).map(clean);
        const env = this.app.store.environments.find((e) => e.name === this.name) || { kurier: 1 as const, name: this.name, variables: [] };
        env.variables = shared;
        this.app.store.saveEnvironment(env);
        this.app.store.saveLocalVariables(this.name, priv);
        RequestPanel.broadcastEnv(this.app);
        void this.panel.webview.postMessage({ type: 'saved' });
        this.load();
        break;
      }
      case 'webviewError':
        this.app.output.appendLine(`[webview error] ${m.message} ${m.where || ''}`);
        break;
      case 'activate':
        void this.app.setActiveEnv(this.name).then(() => this.load());
        break;
    }
  }
}
