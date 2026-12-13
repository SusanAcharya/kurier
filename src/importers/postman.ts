import { Assertion, Auth, Body, Collection, Environment, Folder, Item, KV, RequestDef, SetVar, newId, newRequest } from '../model';
import { paramsFromUrl } from './curl';

export interface ImportReport {
  collections: Collection[];
  environments: Environment[];
  requests: number;
  notes: string[];
}

export function isPostmanCollection(j: any): boolean {
  return !!(j && j.info && (typeof j.info.schema === 'string' && j.info.schema.includes('getpostman.com') || j.info._postman_id) && Array.isArray(j.item));
}

export function isPostmanEnvironment(j: any): boolean {
  return !!(j && Array.isArray(j.values) && (j._postman_variable_scope || j.name !== undefined) && !j.item);
}

function kvList(list: any): KV[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && (x.key !== undefined || x.name !== undefined))
    .map((x) => ({
      name: String(x.key ?? x.name ?? ''),
      value: x.value === undefined || x.value === null ? '' : typeof x.value === 'string' ? x.value : JSON.stringify(x.value),
      ...(x.disabled === true || x.enabled === false ? { enabled: false } : {}),
    }));
}

/** Postman auth params come as [{key, value}] in v2.1 and as a plain object in v2.0. */
function authParam(a: any, type: string, key: string): string {
  const p = a?.[type];
  if (Array.isArray(p)) {
    const f = p.find((x: any) => x && x.key === key);
    return f && f.value !== undefined && f.value !== null ? String(f.value) : '';
  }
  if (p && typeof p === 'object' && p[key] !== undefined) return String(p[key]);
  return '';
}

export function convertAuth(a: any, notes: string[], where: string): Auth | undefined {
  if (!a || !a.type) return undefined;
  switch (a.type) {
    case 'noauth': return { type: 'none' };
    case 'inherit': return { type: 'inherit' };
    case 'basic': return { type: 'basic', basic: { username: authParam(a, 'basic', 'username'), password: authParam(a, 'basic', 'password') } };
    case 'bearer': return { type: 'bearer', bearer: { token: authParam(a, 'bearer', 'token') } };
    case 'apikey': {
      const loc = authParam(a, 'apikey', 'in');
      return { type: 'apikey', apikey: { key: authParam(a, 'apikey', 'key') || 'x-api-key', value: authParam(a, 'apikey', 'value'), in: loc === 'query' ? 'query' : 'header' } };
    }
    case 'oauth2': {
      const token = authParam(a, 'oauth2', 'accessToken');
      notes.push(`${where}: OAuth 2.0 imported as a Bearer token${token ? '' : ' (empty, paste a token)'}. The OAuth flow itself is not supported yet.`);
      return { type: 'bearer', bearer: { token, prefix: authParam(a, 'oauth2', 'headerPrefix') || undefined } };
    }
    default:
      notes.push(`${where}: auth type "${a.type}" is not supported yet and was skipped.`);
      return { type: 'none' };
  }
}

function urlFromPostman(u: any): { url: string; params: KV[] } {
  if (!u) return { url: '', params: [] };
  if (typeof u === 'string') return { url: u, params: paramsFromUrl(u) };
  let raw: string = u.raw || '';
  if (!raw) {
    const host = Array.isArray(u.host) ? u.host.join('.') : u.host || '';
    const p = Array.isArray(u.path) ? u.path.join('/') : u.path || '';
    raw = `${u.protocol ? u.protocol + '://' : ''}${host}${u.port ? ':' + u.port : ''}${p ? '/' + p : ''}`;
    const q = (u.query || []).filter((x: any) => x && !x.disabled).map((x: any) => `${x.key}${x.value !== undefined && x.value !== null ? '=' + x.value : ''}`);
    if (q.length) raw += '?' + q.join('&');
  }
  // Path variables (:id) get their saved value, or become {{id}}
  if (Array.isArray(u.variable)) {
    for (const v of u.variable) {
      if (!v || !v.key) continue;
      const val = v.value !== undefined && v.value !== null && v.value !== '' ? String(v.value) : `{{${v.key}}}`;
      raw = raw.replace(new RegExp(`/:${escapeRe(v.key)}(?=/|\\?|#|$)`, 'g'), '/' + val);
    }
  }
  const params: KV[] = Array.isArray(u.query) ? kvList(u.query) : paramsFromUrl(raw);
  return { url: raw, params };
}

function escapeRe(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function bodyFromPostman(b: any, notes: string[], where: string): Body {
  if (!b || !b.mode || b.disabled) return { type: 'none' };
  switch (b.mode) {
    case 'raw': {
      const lang = b.options?.raw?.language;
      const raw = typeof b.raw === 'string' ? b.raw : '';
      if (lang === 'json') return { type: 'json', raw };
      if (lang === 'xml' || lang === 'html') return { type: 'xml', raw };
      if (!lang) {
        const t = raw.trim();
        if (t.startsWith('{') || t.startsWith('[')) { try { JSON.parse(t); return { type: 'json', raw }; } catch { /* text */ } }
      }
      return { type: 'text', raw };
    }
    case 'urlencoded': return { type: 'form', form: kvList(b.urlencoded) };
    case 'formdata':
      return {
        type: 'multipart',
        multipart: (b.formdata || []).filter((f: any) => f && f.key !== undefined).map((f: any) => ({
          name: String(f.key),
          value: f.type === 'file' ? (Array.isArray(f.src) ? f.src[0] || '' : f.src || '') : String(f.value ?? ''),
          type: f.type === 'file' ? 'file' : 'text',
          ...(f.disabled ? { enabled: false } : {}),
        })),
      };
    case 'graphql': return { type: 'graphql', graphql: { query: b.graphql?.query || '', variables: typeof b.graphql?.variables === 'string' ? b.graphql.variables : b.graphql?.variables ? JSON.stringify(b.graphql.variables, null, 2) : '' } };
    case 'file': return { type: 'binary', file: b.file?.src || '' };
    default:
      notes.push(`${where}: body mode "${b.mode}" not supported, skipped.`);
      return { type: 'none' };
  }
}

/** Turn the most common Postman test snippets into scriptless tests. Everything else is reported. */
export function convertScripts(events: any, req: RequestDef, notes: string[], where: string): void {
  if (!Array.isArray(events)) return;
  let skipped = 0;
  for (const ev of events) {
    if (!ev || ev.disabled) continue;
    const exec = ev.script?.exec;
    const code: string = Array.isArray(exec) ? exec.join('\n') : typeof exec === 'string' ? exec : '';
    if (!code.trim()) continue;
    if (ev.listen !== 'test') { skipped++; continue; }
    const tests: Assertion[] = [];
    const sets: SetVar[] = [];
    let m: RegExpExecArray | null;
    const statusRe = /pm\.response\.to\.have\.status\((\d{3})\)|pm\.expect\(pm\.response\.code\)\.to\.(?:eql|equal|be\.equal)\((\d{3})\)/g;
    while ((m = statusRe.exec(code))) tests.push({ source: 'status', op: 'eq', value: m[1] || m[2] });
    const timeRe = /pm\.expect\(pm\.response\.responseTime\)\.to\.be\.below\((\d+)\)/g;
    while ((m = timeRe.exec(code))) tests.push({ source: 'time', op: 'lt', value: m[1] });
    // var x = pm.response.json(); ... pm.environment.set("token", x.data.token)
    const jsonVars = new Set<string>(['pm.response.json()']);
    const declRe = /(?:var|let|const)\s+(\w+)\s*=\s*(?:pm\.response\.json\(\)|JSON\.parse\(responseBody\))/g;
    while ((m = declRe.exec(code))) jsonVars.add(m[1]);
    const setRe = /pm\.(?:environment|collectionVariables|globals|variables)\.set\(\s*["'`]([^"'`]+)["'`]\s*,\s*([\w.()[\]"']+)\s*\)/g;
    while ((m = setRe.exec(code))) {
      const expr = m[2];
      for (const jv of jsonVars) {
        if (expr === jv || expr.startsWith(jv + '.') || expr.startsWith(jv + '[')) {
          sets.push({ source: 'json', path: 'json' + expr.slice(jv.length), variable: m[1] });
          break;
        }
      }
    }
    req.tests = [...(req.tests || []), ...tests];
    req.setVars = [...(req.setVars || []), ...sets];
    if (/pm\.|postman\./.test(code)) skipped++;
  }
  if (skipped) notes.push(`${where}: has scripts. Common checks (status, response time, saving JSON values to variables) were converted; review the rest.`);
}

function convertItems(items: any[], notes: string[], counter: { n: number }, path: string): Item[] {
  const out: Item[] = [];
  for (const it of items || []) {
    if (!it) continue;
    const name = String(it.name || 'Untitled');
    if (Array.isArray(it.item)) {
      const f: Folder = { type: 'folder', id: newId(), name, items: convertItems(it.item, notes, counter, `${path}/${name}`) };
      const auth = convertAuth(it.auth, notes, `${path}/${name}`);
      if (auth) f.auth = auth;
      out.push(f);
      continue;
    }
    const pr = it.request;
    if (!pr) continue;
    const where = `${path}/${name}`;
    const r = typeof pr === 'string' ? { url: pr, method: 'GET' } : pr;
    const { url, params } = urlFromPostman(r.url);
    const req = newRequest({
      name,
      method: String(r.method || 'GET').toUpperCase(),
      url,
      params,
      headers: kvList(r.header),
      body: bodyFromPostman(r.body, notes, where),
      auth: convertAuth(r.auth, notes, where) || { type: 'inherit' },
    });
    if (r.description) req.docs = typeof r.description === 'string' ? r.description : r.description.content || '';
    convertScripts(it.event, req, notes, where);
    counter.n++;
    out.push(req);
  }
  return out;
}

export function importPostmanCollection(j: any): ImportReport {
  const notes: string[] = [];
  const counter = { n: 0 };
  const name = String(j.info?.name || 'Postman collection');
  const col: Collection = {
    kurier: 1,
    id: newId(),
    name,
    variables: kvList(j.variable),
    items: convertItems(j.item, notes, counter, name),
  };
  const auth = convertAuth(j.auth, notes, name);
  if (auth) col.auth = auth;
  if (Array.isArray(j.event) && j.event.some((e: any) => e?.script?.exec?.length)) notes.push(`${name}: collection-level scripts were not imported.`);
  return { collections: [col], environments: [], requests: counter.n, notes };
}

export function importPostmanEnvironment(j: any): ImportReport {
  const scope = j._postman_variable_scope === 'globals' ? 'Global' : String(j.name || 'Postman environment');
  return { collections: [], environments: [{ kurier: 1, name: scope, variables: kvList(j.values) }], requests: 0, notes: [] };
}

// ---------- Export (so nobody is locked in) ----------

function toPmKv(list: KV[] | undefined) {
  return (list || []).map((kv) => ({ key: kv.name, value: kv.value, ...(kv.enabled === false ? { disabled: true } : {}) }));
}

function toPmAuth(a: Auth | undefined): any {
  if (!a) return undefined;
  switch (a.type) {
    case 'inherit': return undefined;
    case 'none': return { type: 'noauth' };
    case 'basic': return { type: 'basic', basic: [{ key: 'username', value: a.basic?.username || '', type: 'string' }, { key: 'password', value: a.basic?.password || '', type: 'string' }] };
    case 'bearer': return { type: 'bearer', bearer: [{ key: 'token', value: a.bearer?.token || '', type: 'string' }] };
    case 'apikey': return { type: 'apikey', apikey: [{ key: 'key', value: a.apikey?.key || '', type: 'string' }, { key: 'value', value: a.apikey?.value || '', type: 'string' }, { key: 'in', value: a.apikey?.in || 'header', type: 'string' }] };
  }
}

function toPmBody(b: Body): any {
  switch (b.type) {
    case 'none': return undefined;
    case 'json': return { mode: 'raw', raw: b.raw || '', options: { raw: { language: 'json' } } };
    case 'xml': return { mode: 'raw', raw: b.raw || '', options: { raw: { language: 'xml' } } };
    case 'text': return { mode: 'raw', raw: b.raw || '', options: { raw: { language: 'text' } } };
    case 'form': return { mode: 'urlencoded', urlencoded: toPmKv(b.form) };
    case 'multipart': return { mode: 'formdata', formdata: (b.multipart || []).map((f) => f.type === 'file' ? { key: f.name, type: 'file', src: f.value, ...(f.enabled === false ? { disabled: true } : {}) } : { key: f.name, value: f.value, type: 'text', ...(f.enabled === false ? { disabled: true } : {}) }) };
    case 'graphql': return { mode: 'graphql', graphql: { query: b.graphql?.query || '', variables: b.graphql?.variables || '' } };
    case 'binary': return { mode: 'file', file: { src: b.file || '' } };
  }
}

function toPmItems(items: Item[]): any[] {
  return items.map((it) => {
    if (it.type === 'folder') return { name: it.name, item: toPmItems(it.items), ...(it.auth ? { auth: toPmAuth(it.auth) } : {}) };
    const auth = toPmAuth(it.auth);
    return {
      name: it.name,
      request: {
        method: it.method,
        header: toPmKv(it.headers),
        url: { raw: it.url },
        ...(auth ? { auth } : {}),
        ...(toPmBody(it.body) ? { body: toPmBody(it.body) } : {}),
        ...(it.docs ? { description: it.docs } : {}),
      },
    };
  });
}

export function exportPostman(col: Collection): any {
  return {
    info: { name: col.name, _postman_id: col.id, schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    item: toPmItems(col.items),
    ...(col.auth ? { auth: toPmAuth(col.auth) } : {}),
    variable: toPmKv(col.variables),
  };
}
