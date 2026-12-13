import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { Assertion, AssertOp, Auth, Body, Collection, Environment, Folder, Item, KV, RequestDef, SetVar, newId, newRequest } from '../model';
import { ImportReport } from './postman';

/*
 * Thunder Client import. Works with:
 *  - exported collection files   { clientName: "Thunder Client", collectionName, folders, requests }
 *  - exported environment files  { clientName: "Thunder Client", environmentName, variables }
 *  - the "save to workspace" / git sync folder thunder-tests/ (single-file and split-file layouts)
 *  - Thunder Client's own local data folder in the editor's globalStorage (JSON or NeDB .db files)
 * The last two mean people can bring their data over without logging in to Thunder Client to export it.
 */

export function isThunderJson(j: any): boolean {
  return !!(j && typeof j === 'object' && !Array.isArray(j) && (j.clientName === 'Thunder Client' || j.client === 'Thunder Client' || (j.collectionName !== undefined && Array.isArray(j.requests)) || (j.environmentName !== undefined && (Array.isArray(j.variables) || Array.isArray(j.data)))));
}

// ---------- field conversion ----------

function kv(list: any, nameKey = 'name'): KV[] {
  if (!Array.isArray(list)) return [];
  return list.filter((x) => x && (x[nameKey] !== undefined || x.key !== undefined)).map((x) => ({
    name: String(x[nameKey] ?? x.key ?? ''),
    value: x.value === undefined || x.value === null ? '' : typeof x.value === 'string' ? x.value : JSON.stringify(x.value),
    ...(x.isDisabled === true || x.disabled === true || x.enabled === false ? { enabled: false } : {}),
  }));
}

function convertAuth(a: any, notes: string[], where: string): Auth | undefined {
  if (!a || !a.type) return undefined;
  switch (String(a.type).toLowerCase()) {
    case 'none': return { type: 'none' };
    case 'inherit': return { type: 'inherit' };
    case 'basic': return { type: 'basic', basic: { username: String(a.basic?.username ?? ''), password: String(a.basic?.password ?? '') } };
    case 'bearer': {
      const token = typeof a.bearer === 'string' ? a.bearer : String(a.bearer?.token ?? '');
      const prefix = a.bearerPrefix || a.bearer?.prefix;
      return { type: 'bearer', bearer: { token, ...(prefix && prefix !== 'Bearer' ? { prefix } : {}) } };
    }
    case 'apikey': case 'api-key': {
      const k = a.apikey || a.apiKey || {};
      return { type: 'apikey', apikey: { key: String(k.key ?? k.name ?? 'x-api-key'), value: String(k.value ?? ''), in: k.in === 'query' || k.addTo === 'query' ? 'query' : 'header' } };
    }
    case 'oauth2': {
      const token = String(a.oauth2?.accessToken ?? a.oauth2?.token ?? '');
      notes.push(`${where}: OAuth 2.0 imported as a Bearer token${token ? '' : ' (empty, paste a token)'}. The OAuth flow itself is not supported yet.`);
      return { type: 'bearer', bearer: { token } };
    }
    default:
      notes.push(`${where}: auth type "${a.type}" is not supported yet and was skipped.`);
      return { type: 'none' };
  }
}

/** Since v2.39 Thunder saves body.raw and docs as arrays of lines. */
function text(v: any): string {
  if (Array.isArray(v)) return v.map((x) => (x === null || x === undefined ? '' : String(x))).join('\n');
  return typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v);
}

function convertBody(b: any, notes: string[], where: string): Body {
  if (!b || !b.type || b.type === 'none') return { type: 'none' };
  const raw = text(b.raw);
  switch (String(b.type).toLowerCase()) {
    case 'json': return { type: 'json', raw };
    case 'xml': return { type: 'xml', raw };
    case 'text': case 'raw': return { type: 'text', raw };
    case 'formencoded': case 'form-urlencoded': return { type: 'form', form: kv(b.form) };
    case 'formdata': case 'form-data': {
      const fields = kv(b.form).map((f) => ({ ...f, type: 'text' as const }));
      const files = Array.isArray(b.files) ? b.files.filter((f: any) => f && f.name !== undefined).map((f: any) => ({ name: String(f.name), value: String(f.value ?? f.path ?? ''), type: 'file' as const, ...(f.isDisabled ? { enabled: false } : {}) })) : [];
      return { type: 'multipart', multipart: [...fields, ...files] };
    }
    case 'graphql': {
      const g = b.graphql || {};
      return { type: 'graphql', graphql: { query: g.query !== undefined ? text(g.query) : raw, variables: typeof g.variables === 'string' || Array.isArray(g.variables) ? text(g.variables) : g.variables ? JSON.stringify(g.variables, null, 2) : '' } };
    }
    case 'binary': return { type: 'binary', file: String(b.binary ?? b.file ?? '') };
    default:
      notes.push(`${where}: body type "${b.type}" not supported, imported as text.`);
      return { type: 'text', raw };
  }
}

const ACTION: Record<string, AssertOp> = {
  equal: 'eq', equals: 'eq', '=': 'eq', notequal: 'neq', '!=': 'neq', contains: 'contains', notcontains: 'notContains',
  '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte', count: 'count', istype: 'type', type: 'type', regex: 'regex',
  exists: 'exists', isexists: 'exists', notexists: 'notExists', isjson: 'exists',
};

const KNOWN_TEST_TYPES = new Set(['res-code', 'res-time', 'res-body', 'json-query', 'content-type', 'content-length', 'custom-header', 'header', 'set-env-var']);

function convertTests(tests: any, notes: string[], where: string): { tests: Assertion[]; setVars: SetVar[] } {
  const out = { tests: [] as Assertion[], setVars: [] as SetVar[] };
  if (!Array.isArray(tests)) return out;
  let skipped = 0;
  for (const t of tests) {
    if (!t || !t.type) continue;
    const type = String(t.type).toLowerCase();
    const enabled = t.isDisabled ? { enabled: false } : {};
    if (type === 'set-env-var') {
      const custom = String(t.custom ?? '');
      // value looks like {{token}} or {{token, global}} / {{token, local}}
      const variable = String(t.value ?? '').replace(/^\{\{|\}\}$/g, '').split(',')[0].trim();
      if (!variable) { skipped++; continue; }
      if (custom.startsWith('json')) out.setVars.push({ source: 'json', path: custom, variable, ...enabled });
      else if (/^header\./i.test(custom)) out.setVars.push({ source: 'header', path: custom.replace(/^header\./i, ''), variable, ...enabled });
      else if (custom === 'text' || custom === 'body') out.setVars.push({ source: 'body', variable, ...enabled });
      else { skipped++; }
      continue;
    }
    const op = ACTION[String(t.action ?? '').toLowerCase()];
    if (!op) { skipped++; continue; }
    const value = t.value === undefined || t.value === null ? '' : String(t.value);
    if (String(t.action).toLowerCase() === 'isjson') { out.tests.push({ source: 'json', path: 'json', op: 'exists', ...enabled }); continue; }
    // real files store header checks with the header name itself as the type, e.g. "Content-Type" or "X-Request-Id"
    if (!KNOWN_TEST_TYPES.has(type) && /^[a-z0-9-]+$/i.test(String(t.type))) { out.tests.push({ source: 'header', path: String(t.type), op, value, ...enabled }); continue; }
    switch (type) {
      case 'res-code': out.tests.push({ source: 'status', op, value, ...enabled }); break;
      case 'res-time': out.tests.push({ source: 'time', op, value, ...enabled }); break;
      case 'res-body': out.tests.push({ source: 'body', op, value, ...enabled }); break;
      case 'json-query': out.tests.push({ source: 'json', path: String(t.custom ?? 'json'), op, value, ...enabled }); break;
      case 'content-type': out.tests.push({ source: 'contentType', op, value, ...enabled }); break;
      case 'content-length': out.tests.push({ source: 'size', op, value, ...enabled }); break;
      case 'custom-header': case 'header': out.tests.push({ source: 'header', path: String(t.custom ?? ''), op, value, ...enabled }); break;
      default: skipped++;
    }
  }
  if (skipped) notes.push(`${where}: ${skipped} test${skipped > 1 ? 's' : ''} not converted (unsupported type).`);
  return out;
}

function convertRequest(r: any, notes: string[], colName: string, baseUrl?: string): RequestDef {
  const name = String(r.name || r.url || 'Request');
  const where = `${colName}/${name}`;
  let url = String(r.url ?? '');
  // collection option "baseUrl": request URLs are then relative, like /users
  if (baseUrl && !/^[a-z]+:\/\//i.test(url) && !url.startsWith('{{')) url = baseUrl.replace(/\/+$/, '') + (url.startsWith('/') || !url ? '' : '/') + url;
  const params = kv(r.params).filter((p, i) => !(r.params[i] && r.params[i].isPath));
  // Thunder path params ({id} or :id) with saved values
  if (Array.isArray(r.params)) {
    for (const p of r.params) {
      if (!p || !p.isPath || !p.name) continue;
      const val = p.value ? String(p.value) : `{{${p.name}}}`;
      url = url.split(`{${p.name}}`).join(val).replace(new RegExp(`/:${p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=/|\\?|#|$)`, 'g'), '/' + val);
    }
  }
  // make sure enabled params are in the URL (the URL is the source of truth when sending)
  if (!url.includes('?')) {
    const q = params.filter((p) => p.enabled !== false && p.name).map((p) => `${p.name}=${p.value}`);
    if (q.length) url += '?' + q.join('&');
  }
  const { tests, setVars } = convertTests(r.tests, notes, where);
  const req = newRequest({
    name,
    method: String(r.method || 'GET').toUpperCase(),
    url,
    params,
    headers: kv(r.headers),
    auth: convertAuth(r.auth, notes, where) || { type: 'inherit' },
    body: convertBody(r.body, notes, where),
    tests,
    setVars,
  });
  if (r.docs) req.docs = text(r.docs);
  if (r.reqType && r.reqType !== 'http') notes.push(`${where}: ${r.reqType} requests are not supported yet; imported as a plain HTTP request.`);
  if (hasScripts(r.preReq) || hasScripts(r.postReq)) notes.push(`${where}: pre/post request scripts and chained requests are not supported yet and were skipped.`);
  return req;
}

function hasScripts(x: any): boolean {
  if (!x || typeof x !== 'object') return false;
  return Object.values(x).some((v) => (Array.isArray(v) ? v.length > 0 : !!v && typeof v === 'object' && Object.keys(v).length > 0));
}

const bySort = (a: any, b: any) => (Number(a?.sortNum) || 0) - (Number(b?.sortNum) || 0);

/** Build a Kurier collection from Thunder's flat lists (folders link with containerId, requests with containerId/colId). */
function buildCollection(name: string, settings: any, folders: any[], requests: any[], notes: string[]): { col: Collection; count: number } {
  const col: Collection = { kurier: 1, id: newId(), name, variables: [], items: [] };
  const colAuth = convertAuth(settings?.auth, notes, name);
  if (colAuth) col.auth = colAuth;
  if (Array.isArray(settings?.headers) && settings.headers.length) col.headers = kv(settings.headers);
  if (Array.isArray(settings?.envVars ?? settings?.variables)) col.variables = kv(settings.envVars ?? settings.variables);

  const folderMap = new Map<string, Folder & { _parent: string; _sort: number }>();
  for (const f of [...(folders || [])].sort(bySort)) {
    if (!f || !f._id) continue;
    const folder: any = { type: 'folder', id: newId(), name: String(f.name || 'Folder'), items: [], _parent: String(f.containerId || ''), _sort: Number(f.sortNum) || 0 };
    const fa = convertAuth(f.settings?.auth, notes, `${name}/${folder.name}`);
    if (fa) folder.auth = fa;
    if (Array.isArray(f.settings?.headers) && f.settings.headers.length) folder.headers = kv(f.settings.headers);
    folderMap.set(String(f._id), folder);
  }
  // place requests and folders, keeping sortNum order across both
  const children = new Map<string, { sort: number; item: Item }[]>();
  const add = (parent: string, sort: number, item: Item) => {
    const key = folderMap.has(parent) ? parent : '';
    if (!children.has(key)) children.set(key, []);
    children.get(key)!.push({ sort, item });
  };
  for (const [fid, f] of folderMap) {
    // guard against a folder that names itself as parent
    add(f._parent === fid ? '' : f._parent, f._sort, f);
  }
  let count = 0;
  for (const r of [...(requests || [])].sort(bySort)) {
    if (!r || r.url === undefined) continue;
    const baseUrl = typeof settings?.options?.baseUrl === 'string' ? settings.options.baseUrl.trim() : '';
    add(String(r.containerId || ''), Number(r.sortNum) || 0, convertRequest(r, notes, name, baseUrl || undefined));
    count++;
  }
  const fill = (key: string, list: Item[]) => {
    for (const c of (children.get(key) || []).sort((a, b) => a.sort - b.sort)) {
      if (c.item.type === 'folder') {
        const fid = [...folderMap.entries()].find(([, v]) => v === c.item)?.[0];
        if (fid) fill(fid, c.item.items);
        delete (c.item as any)._parent; delete (c.item as any)._sort;
      }
      list.push(c.item);
    }
  };
  fill('', col.items);
  return { col, count };
}

function envName(e: any): string {
  const n = String(e?.name ?? e?.environmentName ?? 'Environment');
  if (e?.global === true || /^\(?global env\)?$/i.test(n) || e?.scope === 'global') return 'Global';
  if (/^\(local env\)$/i.test(n)) return 'Local';
  return n;
}

function envVars(e: any, notes: string[]): KV[] {
  const list = e?.variables ?? e?.data;
  if (Array.isArray(list) && list.some((v: any) => v && v.encrypted)) notes.push(`${envName(e)}: some values are encrypted by Thunder Client and could not be read. Fill them in again.`);
  return kv(Array.isArray(list) ? list.filter((v: any) => v && !v.encrypted) : []);
}

export function importThunderJson(j: any): ImportReport {
  const notes: string[] = [];
  if (j.environmentName !== undefined || (!j.requests && (Array.isArray(j.variables) || Array.isArray(j.data)))) {
    return { collections: [], environments: [{ kurier: 1, name: envName(j), variables: envVars(j, notes) }], requests: 0, notes };
  }
  const name = String(j.collectionName ?? j.colName ?? 'Thunder Client collection');
  const { col, count } = buildCollection(name, j.settings, j.folders || [], j.requests || [], notes);
  return { collections: [col], environments: [], requests: count, notes };
}

// ---------- reading Thunder Client's folders on disk ----------

export interface ThunderSource {
  label: string;
  path: string;
  summary: string;
  files: string[];
}

/** Read a .json (array or object) or a NeDB .db file (one JSON doc per line, last write wins). */
export function readDocs(file: string): any[] {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { return []; }
  const t = text.trim();
  if (!t) return [];
  if (file.endsWith('.json')) {
    try {
      const j = JSON.parse(t);
      return Array.isArray(j) ? j : [j];
    } catch { /* maybe NeDB lines in a .json file */ }
  }
  const byId = new Map<string, any>();
  const anon: any[] = [];
  for (const line of t.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let d: any;
    try { d = JSON.parse(line); } catch { continue; }
    if (d && d.$$deleted && d._id) { byId.delete(d._id); continue; }
    if (d && d.$$indexCreated) continue;
    if (d && d._id) byId.set(d._id, d); else anon.push(d);
  }
  return [...byId.values(), ...anon];
}

function listFiles(dir: string, depth = 3): string[] {
  const out: string[] = [];
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  const json: string[] = []; const db: string[] = [];
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      // skip Thunder's own backups (_db-backup, _db-backupv3, backup/) so nothing is imported twice
      if (depth > 0 && !/^(node_modules|\.git|_db-backup.*|backups?|logs?|responses?)$/i.test(e.name)) out.push(...listFiles(p, depth - 1));
    } else if (/activity|history|settings|cookie|response|log/i.test(e.name)) {
      continue;
    } else if (/\.json$/i.test(e.name)) json.push(p);
    else if (/\.db$/i.test(e.name)) db.push(p);
  }
  // never mix the old NeDB .db files with the newer .json files of the same folder
  out.push(...(json.length ? json : db));
  return out;
}

function classify(docs: any[]) {
  const cols: any[] = []; const reqs: any[] = []; const envs: any[] = [];
  for (const d of docs) {
    if (!d || typeof d !== 'object') continue;
    if (d.clientName === 'Thunder Client' || d.client === 'Thunder Client' || d.collectionName !== undefined || d.environmentName !== undefined) {
      // an export file dropped in the folder
      if (d.environmentName !== undefined) envs.push({ ...d, name: d.environmentName, data: d.variables ?? d.data });
      else cols.push({ _id: d.collectionId || newId(), colName: d.collectionName, folders: d.folders, settings: d.settings, requests: d.requests });
      continue;
    }
    if (typeof d.url === 'string' && d.method !== undefined) { reqs.push(d); continue; }
    if (d.colName !== undefined || (Array.isArray(d.folders) && d._id)) { cols.push(d); continue; }
    if ((Array.isArray(d.data) || Array.isArray(d.variables)) && (d.name !== undefined || d._id)) { envs.push(d); continue; }
  }
  return { cols, reqs, envs };
}

export function scanThunderDir(dir: string): { files: string[]; cols: any[]; reqs: any[]; envs: any[] } {
  const files = listFiles(dir);
  const docs: any[] = [];
  const used: string[] = [];
  for (const f of files) {
    const d = readDocs(f);
    const c = classify(d);
    if (c.cols.length || c.reqs.length || c.envs.length) { used.push(f); docs.push(...d); }
  }
  // de-duplicate by _id (the same data can appear in a .db and a .json copy)
  const seen = new Set<string>();
  const uniq = docs.filter((d) => {
    if (!d || !d._id) return true;
    if (seen.has(d._id)) return false;
    seen.add(d._id);
    return true;
  });
  return { files: used, ...classify(uniq) };
}

export function importThunderDir(dir: string): ImportReport {
  const notes: string[] = [];
  const { cols, reqs, envs } = scanThunderDir(dir);
  const collections: Collection[] = [];
  let total = 0;
  const usedReq = new Set<any>();
  for (const c of cols) {
    const own = Array.isArray(c.requests) ? c.requests : reqs.filter((r) => r.colId === c._id);
    own.forEach((r: any) => usedReq.add(r));
    const { col, count } = buildCollection(String(c.colName ?? c.name ?? 'Collection'), c.settings, c.folders || [], own, notes);
    collections.push(col);
    total += count;
  }
  // requests without a known collection (Thunder's "Activity" items saved with no collection) are skipped,
  // except when there are no collections at all
  const orphans = reqs.filter((r) => !usedReq.has(r) && r.colId && r.colId !== 'history');
  if (orphans.length) {
    const { col, count } = buildCollection('Thunder Client (unsorted)', undefined, [], orphans, notes);
    collections.push(col);
    total += count;
  }
  const environments: Environment[] = envs
    .map((e) => ({ kurier: 1 as const, name: envName(e), variables: envVars(e, notes) }))
    .filter((e) => e.variables.length || e.name !== 'Global');
  return { collections, environments, requests: total, notes };
}

export function importThunderSource(src: ThunderSource): ImportReport {
  return importThunderDir(src.path);
}

/** Where Thunder Client keeps data on this computer, for each editor that might have it installed. */
export function thunderStorageDirs(): { editor: string; dir: string }[] {
  const home = os.homedir();
  const editors = ['Code', 'Code - Insiders', 'Cursor', 'Windsurf', 'VSCodium', 'Code - OSS', 'Trae', 'Positron'];
  let base: string;
  if (process.platform === 'darwin') base = path.join(home, 'Library', 'Application Support');
  else if (process.platform === 'win32') base = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  else base = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  const out: { editor: string; dir: string }[] = [];
  const roots = editors.map((e) => ({ e, gs: path.join(base, e, 'User', 'globalStorage') }));
  // Remote SSH / WSL / dev containers keep extension data here
  for (const server of ['.vscode-server', '.vscode-server-insiders', '.cursor-server', '.windsurf-server', '.vscodium-server']) {
    roots.push({ e: `${server} (remote)`, gs: path.join(home, server, 'data', 'User', 'globalStorage') });
  }
  for (const { e, gs } of roots) {
    let names: string[] = [];
    try { names = fs.readdirSync(gs); } catch { continue; }
    for (const n of names) if (/^rangav\.vscode-thunder-client$/i.test(n)) out.push({ editor: e === 'Code' ? 'VS Code' : e, dir: path.join(gs, n) });
  }
  return out;
}

export function findThunderSources(workspaceRoots: string[]): ThunderSource[] {
  const out: ThunderSource[] = [];
  const describe = (label: string, dir: string) => {
    const s = scanThunderDir(dir);
    if (!s.cols.length && !s.reqs.length && !s.envs.length) return;
    const nCols = s.cols.length; const nReqs = s.cols.reduce((n, c) => n + (Array.isArray(c.requests) ? c.requests.length : 0), 0) + s.reqs.filter((r) => r.colId && r.colId !== 'history').length;
    out.push({ label, path: dir, files: s.files, summary: `${nCols} collection${nCols === 1 ? '' : 's'}, ${nReqs} request${nReqs === 1 ? '' : 's'}, ${s.envs.length} environment${s.envs.length === 1 ? '' : 's'}` });
  };
  for (const root of workspaceRoots) {
    const candidates = ['thunder-tests', '.vscode/thunder-tests', 'thunder-client', '.thunder-client', 'thunderclient'];
    // thunder-client.workspaceRelativePath can move the git sync folder
    const settings = readJsonLoose(path.join(root, '.vscode', 'settings.json'));
    const rel = settings?.['thunder-client.workspaceRelativePath'];
    if (typeof rel === 'string' && rel.trim()) candidates.unshift(path.join(rel.trim(), 'thunder-tests'), rel.trim());
    const seen = new Set<string>();
    for (const name of candidates) {
      const d = path.resolve(root, name);
      if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) continue;
      // skip a folder that is inside (or contains) one we already listed, so nothing shows up twice
      if ([...seen].some((s) => s === d || d.startsWith(s + path.sep) || s.startsWith(d + path.sep))) continue;
      seen.add(d);
      describe(`Thunder Client data in this project (${path.relative(root, d) || '.'}/)`, d);
    }
  }
  for (const { editor, dir } of thunderStorageDirs()) describe(`Thunder Client data saved by ${editor}`, dir);
  return out;
}

/** settings.json may contain comments and trailing commas. */
function readJsonLoose(file: string): any {
  try {
    const t = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1');
    return JSON.parse(t);
  } catch { return undefined; }
}
