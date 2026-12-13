// Data model. Everything here is saved as plain JSON in the project.

export interface KV {
  name: string;
  value: string;
  enabled?: boolean; // default true
}

export type AuthType = 'inherit' | 'none' | 'basic' | 'bearer' | 'apikey';

export interface Auth {
  type: AuthType;
  basic?: { username: string; password: string };
  bearer?: { token: string; prefix?: string };
  apikey?: { key: string; value: string; in: 'header' | 'query' };
}

export type BodyType = 'none' | 'json' | 'text' | 'xml' | 'form' | 'multipart' | 'graphql' | 'binary';

export interface MultipartField extends KV {
  type?: 'text' | 'file';
}

export interface Body {
  type: BodyType;
  raw?: string;
  form?: KV[];
  multipart?: MultipartField[];
  graphql?: { query: string; variables?: string };
  file?: string;
}

export type AssertSource = 'status' | 'time' | 'size' | 'body' | 'json' | 'header' | 'contentType';
export type AssertOp =
  | 'eq' | 'neq' | 'contains' | 'notContains' | 'lt' | 'lte' | 'gt' | 'gte'
  | 'exists' | 'notExists' | 'type' | 'count' | 'regex';

export interface Assertion {
  enabled?: boolean;
  source: AssertSource;
  path?: string; // JSON path for "json", header name for "header"
  op: AssertOp;
  value?: string;
}

export interface SetVar {
  enabled?: boolean;
  source: 'json' | 'header' | 'body' | 'status';
  path?: string;
  variable: string;
}

export interface RequestSettings {
  followRedirects?: boolean;
  timeout?: number;
  strictSSL?: boolean;
}

export interface RequestDef {
  type: 'request';
  id: string;
  name: string;
  method: string;
  url: string;
  params: KV[];
  headers: KV[];
  auth: Auth;
  body: Body;
  tests?: Assertion[];
  setVars?: SetVar[];
  settings?: RequestSettings;
  docs?: string;
}

export interface Folder {
  type: 'folder';
  id: string;
  name: string;
  auth?: Auth;
  headers?: KV[];
  items: Item[];
}

export type Item = Folder | RequestDef;

export interface Collection {
  kurier: 1;
  id: string;
  name: string;
  auth?: Auth;
  headers?: KV[];
  variables?: KV[];
  items: Item[];
}

export interface Environment {
  kurier: 1;
  name: string;
  variables: KV[];
}

export interface HistoryEntry {
  id: string;
  at: string;
  request: RequestDef;
  status?: number;
  time?: number;
  error?: string;
}

export interface ResponseData {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: string; // utf8 text (or base64 when binary)
  bodyEncoding: 'utf8' | 'base64';
  size: number;
  time: number;
  url: string;
  redirects: number;
  contentType: string;
}

export interface TestResult {
  label: string;
  passed: boolean;
  actual?: string;
}

export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

export function newId(): string {
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 10);
  return `${t}${r}`;
}

export function newRequest(partial: Partial<RequestDef> = {}): RequestDef {
  return {
    type: 'request',
    id: newId(),
    name: 'New Request',
    method: 'GET',
    url: '',
    params: [],
    headers: [],
    auth: { type: 'inherit' },
    body: { type: 'none' },
    tests: [],
    setVars: [],
    ...partial,
  };
}

export function newCollection(name: string): Collection {
  return { kurier: 1, id: newId(), name, variables: [], items: [] };
}

export function isEnabled(kv: { enabled?: boolean }): boolean {
  return kv.enabled !== false;
}

/** Walk a collection tree. Returns false from cb to stop. */
export function walk(items: Item[], cb: (item: Item, parents: Folder[]) => void, parents: Folder[] = []): void {
  for (const it of items) {
    cb(it, parents);
    if (it.type === 'folder') walk(it.items, cb, [...parents, it]);
  }
}

export function findItem(col: Collection, id: string): { item: Item; parent: Item[]; parents: Folder[] } | undefined {
  let found: { item: Item; parent: Item[]; parents: Folder[] } | undefined;
  const visit = (items: Item[], parents: Folder[]) => {
    for (const it of items) {
      if (found) return;
      if (it.id === id) { found = { item: it, parent: items, parents }; return; }
      if (it.type === 'folder') visit(it.items, [...parents, it]);
    }
  };
  visit(col.items, []);
  return found;
}

export function countRequests(items: Item[]): number {
  let n = 0;
  walk(items, (it) => { if (it.type === 'request') n++; });
  return n;
}

/** Deep copy with fresh ids, used for duplicate. */
export function cloneWithNewIds<T extends Item | Collection>(x: T): T {
  const c = JSON.parse(JSON.stringify(x)) as T;
  const fix = (it: Item) => { it.id = newId(); if (it.type === 'folder') it.items.forEach(fix); };
  if ((c as Collection).kurier) { (c as Collection).id = newId(); (c as Collection).items.forEach(fix); }
  else fix(c as Item);
  return c;
}

/** Normalise anything loaded from disk so the rest of the code can rely on the shape. */
export function normalizeRequest(r: Partial<RequestDef>): RequestDef {
  return {
    type: 'request',
    id: r.id || newId(),
    name: r.name || 'Request',
    method: (r.method || 'GET').toUpperCase(),
    url: r.url || '',
    params: Array.isArray(r.params) ? r.params : [],
    headers: Array.isArray(r.headers) ? r.headers : [],
    auth: r.auth && r.auth.type ? r.auth : { type: 'inherit' },
    body: r.body && r.body.type ? r.body : { type: 'none' },
    tests: Array.isArray(r.tests) ? r.tests : [],
    setVars: Array.isArray(r.setVars) ? r.setVars : [],
    ...(r.settings ? { settings: r.settings } : {}),
    ...(r.docs ? { docs: r.docs } : {}),
  };
}

export function normalizeItems(items: unknown): Item[] {
  if (!Array.isArray(items)) return [];
  return items.map((it: any): Item => {
    if (it && it.type === 'folder') {
      return { type: 'folder', id: it.id || newId(), name: it.name || 'Folder', ...(it.auth ? { auth: it.auth } : {}), ...(it.headers ? { headers: it.headers } : {}), items: normalizeItems(it.items) };
    }
    return normalizeRequest(it || {});
  });
}

export function normalizeCollection(c: any): Collection {
  return {
    kurier: 1,
    id: c?.id || newId(),
    name: c?.name || 'Collection',
    ...(c?.auth ? { auth: c.auth } : {}),
    ...(c?.headers ? { headers: c.headers } : {}),
    variables: Array.isArray(c?.variables) ? c.variables : [],
    items: normalizeItems(c?.items),
  };
}
