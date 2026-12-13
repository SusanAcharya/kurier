import * as vscode from 'vscode';
import { Collection, Folder, HistoryEntry, Item, RequestDef } from './model';
import { Store } from './store';

export type ColNode =
  | { kind: 'collection'; col: Collection }
  | { kind: 'folder'; col: Collection; folder: Folder }
  | { kind: 'request'; col: Collection; req: RequestDef };

const METHOD_COLOR: Record<string, string> = {
  GET: 'charts.green', POST: 'charts.yellow', PUT: 'charts.blue', PATCH: 'charts.purple', DELETE: 'charts.red', HEAD: 'charts.foreground', OPTIONS: 'charts.foreground',
};

export function methodIcon(method: string): vscode.ThemeIcon {
  const m = method.toUpperCase();
  return new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor(METHOD_COLOR[m] || 'charts.foreground'));
}

export class CollectionsTree implements vscode.TreeDataProvider<ColNode>, vscode.TreeDragAndDropController<ColNode> {
  private _onDidChange = new vscode.EventEmitter<ColNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChange.event;
  readonly dragMimeTypes = ['application/vnd.code.tree.kurier.collections'];
  readonly dropMimeTypes = ['application/vnd.code.tree.kurier.collections'];

  constructor(private store: Store) {
    store.onChange(() => this._onDidChange.fire(undefined));
  }

  getTreeItem(n: ColNode): vscode.TreeItem {
    if (n.kind === 'collection') {
      const t = new vscode.TreeItem(n.col.name, vscode.TreeItemCollapsibleState.Collapsed);
      t.id = 'c:' + n.col.id;
      t.contextValue = 'collection';
      t.iconPath = new vscode.ThemeIcon('library');
      return t;
    }
    if (n.kind === 'folder') {
      const t = new vscode.TreeItem(n.folder.name, vscode.TreeItemCollapsibleState.Collapsed);
      t.id = 'f:' + n.col.id + ':' + n.folder.id;
      t.contextValue = 'folder';
      t.iconPath = vscode.ThemeIcon.Folder;
      return t;
    }
    const t = new vscode.TreeItem(n.req.name, vscode.TreeItemCollapsibleState.None);
    t.id = 'r:' + n.col.id + ':' + n.req.id;
    t.description = n.req.method;
    t.tooltip = `${n.req.method} ${n.req.url}`;
    t.contextValue = 'request';
    t.iconPath = methodIcon(n.req.method);
    t.command = { command: 'kurier.openRequest', title: 'Open', arguments: [n] };
    return t;
  }

  getChildren(n?: ColNode): ColNode[] {
    if (!n) return this.store.collections.map((col) => ({ kind: 'collection', col }));
    const items = n.kind === 'collection' ? n.col.items : n.kind === 'folder' ? n.folder.items : [];
    return items.map((it) => this.node(n.col, it));
  }

  private node(col: Collection, it: Item): ColNode {
    return it.type === 'folder' ? { kind: 'folder', col, folder: it } : { kind: 'request', col, req: it };
  }

  // ----- drag and drop: move requests and folders between folders and collections -----
  handleDrag(source: readonly ColNode[], data: vscode.DataTransfer): void {
    const movable = source.filter((s) => s.kind !== 'collection');
    if (movable.length) data.set(this.dragMimeTypes[0], new vscode.DataTransferItem(movable));
  }

  async handleDrop(target: ColNode | undefined, data: vscode.DataTransfer): Promise<void> {
    const t = data.get(this.dragMimeTypes[0]);
    if (!t || !target) return;
    const nodes = t.value as ColNode[];
    for (const n of nodes) {
      if (n.kind === 'collection') continue;
      const item: Item = n.kind === 'folder' ? n.folder : n.req;
      const fromCol = this.store.collections.find((c) => c.id === n.col.id);
      const toCol = this.store.collections.find((c) => c.id === target.col.id);
      if (!fromCol || !toCol) continue;
      // destination list and index
      let destList: Item[];
      if (target.kind === 'collection') destList = toCol.items;
      else if (target.kind === 'folder') destList = target.folder.items;
      else {
        const parent = findParentList(toCol.items, target.req.id);
        if (!parent) continue;
        destList = parent;
      }
      if (item.id === (target.kind === 'request' ? target.req.id : '')) continue;
      if (item.type === 'folder' && containsList(item, destList)) continue; // can't drop a folder into itself
      const srcList = findParentList(fromCol.items, item.id);
      if (!srcList) continue;
      srcList.splice(srcList.indexOf(item), 1);
      const index = target.kind === 'request' ? destList.indexOf(target.req) : -1;
      if (index < 0) destList.push(item); else destList.splice(index, 0, item);
      this.store.saveCollection(toCol, true);
      if (fromCol !== toCol) this.store.saveCollection(fromCol, true);
    }
    this._onDidChange.fire(undefined);
  }
}

export function findParentList(items: Item[], id: string): Item[] | undefined {
  for (const it of items) {
    if (it.id === id) return items;
    if (it.type === 'folder') {
      const r = findParentList(it.items, id);
      if (r) return r;
    }
  }
  return undefined;
}

function containsList(folder: Folder, list: Item[]): boolean {
  if (folder.items === list) return true;
  return folder.items.some((it) => it.type === 'folder' && containsList(it, list));
}

export class HistoryTree implements vscode.TreeDataProvider<HistoryEntry> {
  private _onDidChange = new vscode.EventEmitter<HistoryEntry | undefined>();
  readonly onDidChangeTreeData = this._onDidChange.event;
  constructor(private store: Store) { store.onChange(() => this._onDidChange.fire(undefined)); }

  getTreeItem(h: HistoryEntry): vscode.TreeItem {
    let label = h.request.url || h.request.name;
    label = label.replace(/^https?:\/\//, '');
    const t = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
    t.id = 'h:' + h.id;
    const status = h.error ? 'error' : h.status ? String(h.status) : '';
    t.description = `${h.request.method}${status ? ' · ' + status : ''} · ${ago(h.at)}`;
    t.tooltip = `${h.request.method} ${h.request.url}\n${h.error ? 'Error: ' + h.error : `Status ${h.status} in ${h.time} ms`}\n${new Date(h.at).toLocaleString()}`;
    t.iconPath = methodIcon(h.request.method);
    t.contextValue = 'history';
    t.command = { command: 'kurier.openRequest', title: 'Open', arguments: [{ kind: 'history', entry: h }] };
    return t;
  }
  getChildren(h?: HistoryEntry): HistoryEntry[] { return h ? [] : this.store.history; }
  refresh() { this._onDidChange.fire(undefined); }
}

function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export interface EnvNode { name: string; active: boolean; count: number; isGlobal: boolean }

export class EnvTree implements vscode.TreeDataProvider<EnvNode> {
  private _onDidChange = new vscode.EventEmitter<EnvNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChange.event;
  constructor(private store: Store, private active: () => string | undefined) { store.onChange(() => this._onDidChange.fire(undefined)); }
  refresh() { this._onDidChange.fire(undefined); }

  getTreeItem(e: EnvNode): vscode.TreeItem {
    const t = new vscode.TreeItem(e.name, vscode.TreeItemCollapsibleState.None);
    t.id = 'e:' + e.name;
    t.description = `${e.count} var${e.count === 1 ? '' : 's'}${e.active ? ' · active' : ''}${e.isGlobal ? ' · always on' : ''}`;
    t.iconPath = e.isGlobal ? new vscode.ThemeIcon('globe') : e.active ? new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('charts.green')) : new vscode.ThemeIcon('circle-large-outline');
    t.contextValue = e.isGlobal ? 'environmentGlobal' : 'environment';
    t.command = { command: 'kurier.openEnvironment', title: 'Edit', arguments: [e] };
    return t;
  }

  getChildren(e?: EnvNode): EnvNode[] {
    if (e) return [];
    const list: EnvNode[] = this.store.environments.map((env) => ({
      name: env.name,
      active: env.name === this.active(),
      count: this.store.envVariables(env.name).length,
      isGlobal: env.name === 'Global',
    }));
    if (!list.some((x) => x.isGlobal)) list.unshift({ name: 'Global', active: false, count: 0, isGlobal: true });
    return list;
  }
}
