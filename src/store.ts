import * as fs from 'fs';
import * as path from 'path';
import { Collection, Environment, HistoryEntry, KV, normalizeCollection } from './model';

/**
 * Plain-file storage. Layout inside the data folder (default .kurier/):
 *   collections/<name>.json        one file per collection (commit these)
 *   environments/<name>.json       one file per environment (commit these)
 *   environments/<name>.local.json private overrides, git-ignored (tokens, passwords)
 *   history.json                   recent requests, git-ignored by default
 */
export class Store {
  collections: Collection[] = [];
  environments: Environment[] = [];
  history: HistoryEntry[] = [];
  private colFiles = new Map<string, string>(); // collection id -> file
  private envFiles = new Map<string, string>(); // env name -> file
  private localOverrides = new Map<string, KV[]>();
  private listeners: (() => void)[] = [];
  private lastWrite = new Map<string, number>();

  constructor(public root: string, private opts: { historyLimit: number; historyInGit: boolean } = { historyLimit: 100, historyInGit: false }) {}

  get colDir() { return path.join(this.root, 'collections'); }
  get envDir() { return path.join(this.root, 'environments'); }
  get historyFile() { return path.join(this.root, 'history.json'); }

  onChange(cb: () => void) { this.listeners.push(cb); }
  private emit() { for (const l of this.listeners) l(); }

  setOptions(o: { historyLimit: number; historyInGit: boolean }) { this.opts = o; }

  /** True when a file change event was caused by our own write (to avoid pointless reloads). */
  isOwnWrite(file: string): boolean {
    const t = this.lastWrite.get(path.resolve(file));
    return t !== undefined && Date.now() - t < 1500;
  }

  load(): void {
    this.collections = [];
    this.colFiles.clear();
    for (const f of listJson(this.colDir)) {
      const j = readJson(f);
      if (!j) continue;
      const c = normalizeCollection(j);
      // two files with the same id (copy-pasted): give the second a new id in memory
      if (this.colFiles.has(c.id)) c.id = c.id + '-' + path.basename(f, '.json');
      this.collections.push(c);
      this.colFiles.set(c.id, f);
    }
    this.collections.sort((a, b) => a.name.localeCompare(b.name));

    this.environments = [];
    this.envFiles.clear();
    this.localOverrides.clear();
    for (const f of listJson(this.envDir)) {
      const j = readJson(f);
      if (!j) continue;
      const base = path.basename(f, '.json');
      if (base.endsWith('.local')) {
        const forName = (j.name as string) || base.slice(0, -'.local'.length);
        this.localOverrides.set(slug(forName), Array.isArray(j.variables) ? j.variables : []);
        continue;
      }
      const env: Environment = { kurier: 1, name: j.name || base, variables: Array.isArray(j.variables) ? j.variables : [] };
      this.environments.push(env);
      this.envFiles.set(env.name, f);
    }
    this.environments.sort((a, b) => (a.name === 'Global' ? -1 : b.name === 'Global' ? 1 : a.name.localeCompare(b.name)));

    const h = readJson(this.historyFile);
    this.history = Array.isArray(h?.entries) ? h.entries : [];
    this.emit();
  }

  /** Variables of an environment, with its .local.json overrides on top. */
  envVariables(name: string | undefined): KV[] {
    if (!name) return [];
    const env = this.environments.find((e) => e.name === name);
    const local = this.localOverrides.get(slug(name)) || [];
    return [...(env?.variables || []), ...local];
  }

  globalVariables(): KV[] { return this.envVariables('Global'); }

  localVariables(name: string): KV[] { return this.localOverrides.get(slug(name)) || []; }

  /** Private variables live in <env>.local.json, which is git-ignored. */
  saveLocalVariables(name: string, vars: KV[]): void {
    const f = path.join(this.envDir, slug(name) + '.local.json');
    if (!vars.length) {
      try { fs.unlinkSync(f); } catch { /* none */ }
      this.localOverrides.delete(slug(name));
    } else {
      this.write(f, { kurier: 1, name, variables: vars });
      this.localOverrides.set(slug(name), vars);
    }
    this.emit();
  }

  hasLocalOverrides(name: string): boolean { return (this.localOverrides.get(slug(name)) || []).length > 0; }

  // ----- collections -----
  saveCollection(col: Collection, silent = false): void {
    let file = this.colFiles.get(col.id);
    if (!file) {
      file = uniqueFile(this.colDir, slug(col.name));
      this.colFiles.set(col.id, file);
    }
    if (!this.collections.includes(col)) {
      const i = this.collections.findIndex((c) => c.id === col.id);
      if (i >= 0) this.collections[i] = col; else this.collections.push(col);
      this.collections.sort((a, b) => a.name.localeCompare(b.name));
    }
    this.write(file, col);
    if (!silent) this.emit();
  }

  renameCollection(col: Collection, name: string): void {
    col.name = name;
    const old = this.colFiles.get(col.id);
    const next = uniqueFile(this.colDir, slug(name), old);
    if (old && old !== next) {
      try { fs.renameSync(old, next); } catch { /* write below anyway */ }
      this.colFiles.set(col.id, next);
    }
    this.collections.sort((a, b) => a.name.localeCompare(b.name));
    this.saveCollection(col);
  }

  deleteCollection(col: Collection): void {
    const f = this.colFiles.get(col.id);
    if (f) { try { fs.unlinkSync(f); } catch { /* already gone */ } }
    this.colFiles.delete(col.id);
    this.collections = this.collections.filter((c) => c.id !== col.id);
    this.emit();
  }

  collectionFile(col: Collection): string | undefined { return this.colFiles.get(col.id); }

  // ----- environments -----
  saveEnvironment(env: Environment, previousName?: string): void {
    let file = this.envFiles.get(previousName ?? env.name);
    if (previousName && previousName !== env.name) {
      const next = uniqueFile(this.envDir, slug(env.name), file);
      if (file && file !== next) { try { fs.renameSync(file, next); } catch { /* ignore */ } }
      const oldLocal = path.join(this.envDir, slug(previousName) + '.local.json');
      if (fs.existsSync(oldLocal)) {
        try {
          const j = readJson(oldLocal) || {};
          j.name = env.name;
          fs.unlinkSync(oldLocal);
          this.write(path.join(this.envDir, slug(env.name) + '.local.json'), j);
        } catch { /* ignore */ }
      }
      const ov = this.localOverrides.get(slug(previousName));
      if (ov) { this.localOverrides.delete(slug(previousName)); this.localOverrides.set(slug(env.name), ov); }
      this.envFiles.delete(previousName);
      file = next;
    }
    if (!file) file = env.name === 'Global' ? path.join(this.envDir, 'global.json') : uniqueFile(this.envDir, slug(env.name));
    this.envFiles.set(env.name, file);
    const i = this.environments.findIndex((e) => e.name === (previousName ?? env.name));
    if (i >= 0) this.environments[i] = env; else this.environments.push(env);
    this.environments.sort((a, b) => (a.name === 'Global' ? -1 : b.name === 'Global' ? 1 : a.name.localeCompare(b.name)));
    this.write(file, { kurier: 1, name: env.name, variables: env.variables });
    this.emit();
  }

  /** Save one variable. Goes into the .local.json file when it already lives there. */
  setVariable(envName: string, name: string, value: string): void {
    const local = this.localOverrides.get(slug(envName));
    const inLocal = local?.find((v) => v.name === name);
    if (inLocal && local) {
      inLocal.value = value;
      const f = path.join(this.envDir, slug(envName) + '.local.json');
      this.write(f, { name: envName, variables: local });
      this.emit();
      return;
    }
    let env = this.environments.find((e) => e.name === envName);
    if (!env) env = { kurier: 1, name: envName, variables: [] };
    const existing = env.variables.find((v) => v.name === name);
    if (existing) existing.value = value; else env.variables.push({ name, value });
    this.saveEnvironment(env);
  }

  deleteEnvironment(name: string): void {
    const f = this.envFiles.get(name);
    if (f) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
    this.envFiles.delete(name);
    this.environments = this.environments.filter((e) => e.name !== name);
    this.emit();
  }

  environmentFile(name: string): string | undefined { return this.envFiles.get(name); }

  // ----- history -----
  addHistory(entry: HistoryEntry): void {
    this.history.unshift(entry);
    if (this.history.length > this.opts.historyLimit) this.history.length = this.opts.historyLimit;
    this.write(this.historyFile, { kurier: 1, entries: this.history });
    this.emit();
  }

  clearHistory(): void {
    this.history = [];
    this.write(this.historyFile, { kurier: 1, entries: [] });
    this.emit();
  }

  // ----- io -----
  private ensureRoot(): void {
    fs.mkdirSync(this.root, { recursive: true });
    const gi = path.join(this.root, '.gitignore');
    const want = `# Kurier: private files that should not be committed\n*.local.json\n${this.opts.historyInGit ? '' : 'history.json\n'}`;
    let cur: string | undefined;
    try { cur = fs.readFileSync(gi, 'utf8'); } catch { /* none */ }
    if (cur === undefined || (cur.startsWith('# Kurier:') && cur !== want)) fs.writeFileSync(gi, want);
  }

  private write(file: string, data: unknown): void {
    this.ensureRoot();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
    fs.renameSync(tmp, file);
    this.lastWrite.set(path.resolve(file), Date.now());
  }
}

function listJson(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => path.join(dir, f)).sort();
  } catch { return []; }
}

export function readJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { return undefined; }
}

export function slug(name: string): string {
  const s = name.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return s || 'untitled';
}

function uniqueFile(dir: string, base: string, current?: string): string {
  let f = path.join(dir, base + '.json');
  let i = 2;
  while (fs.existsSync(f) && path.resolve(f) !== (current && path.resolve(current))) f = path.join(dir, `${base}-${i++}.json`);
  return f;
}
