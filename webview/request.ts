import { vscode, h, select, kvTable, KVRow, formatBytes, highlightJson, codeArea, jsonQuery, escapeHtml } from './dom';

type Req = any;
let req: Req;
let dirty = false;
let isNew = false;
let collection: string | null = null;
let colPath: string[] = [];
let envName: string | null = null;
let varNames: string[] = [];
let sending = false;
let lastResponse: any = null;
let reqTab = vscode.getState()?.reqTab || 'query';
let resTab = vscode.getState()?.resTab || 'body';
let pretty = true;
let filter = '';

const app = document.getElementById('app')!;
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

function saveUiState() { vscode.setState({ reqTab, resTab }); }

let changeTimer: any;
function changed() {
  dirty = true;
  saveBtn?.classList.add('dirty');
  clearTimeout(changeTimer);
  changeTimer = setTimeout(() => vscode.postMessage({ type: 'change', request: req, dirty }), 150);
}

// ---------- URL <-> params ----------
function splitUrl(url: string): { base: string; query: string; hash: string } {
  const hi = url.indexOf('#');
  const hash = hi >= 0 ? url.slice(hi) : '';
  const noHash = hi >= 0 ? url.slice(0, hi) : url;
  const qi = noHash.indexOf('?');
  return qi >= 0 ? { base: noHash.slice(0, qi), query: noHash.slice(qi + 1), hash } : { base: noHash, query: '', hash };
}

function paramsFromUrl(url: string): KVRow[] {
  const { query } = splitUrl(url);
  if (!query) return [];
  return query.split('&').filter(Boolean).map((p) => {
    const eq = p.indexOf('=');
    return eq < 0 ? { name: p, value: '', enabled: true } : { name: p.slice(0, eq), value: p.slice(eq + 1), enabled: true };
  });
}

function urlFromParams(url: string, params: KVRow[]): string {
  const { base, hash } = splitUrl(url);
  const q = params.filter((p) => p.enabled !== false && (p.name || p.value)).map((p) => (p.value !== '' ? `${p.name}=${p.value}` : p.name));
  return base + (q.length ? '?' + q.join('&') : '') + hash;
}

// ---------- layout ----------
let urlInput: HTMLInputElement;
let saveBtn: HTMLButtonElement;
let sendBtn: HTMLButtonElement;
let reqBody: HTMLElement;
let resPane: HTMLElement;
let paramsTable: any;
let tabsBar: HTMLElement;
let envPill: HTMLElement;

function render() {
  app.textContent = '';
  const nameInput = h('input', { class: 'req-name', value: req.name, spellcheck: 'false', title: 'Request name', oninput: () => { req.name = nameInput.value; changed(); } });
  envPill = h('button', { class: 'pill', title: 'Active environment. Click to change.', onclick: () => vscode.postMessage({ type: 'selectEnv' }) });
  updateEnvPill();
  saveBtn = h('button', { class: 'secondary' + (dirty ? ' dirty' : ''), title: 'Save (Ctrl/Cmd+S)', onclick: save }, 'Save');
  const where = collection ? h('span', { class: 'crumbs' }, [collection, ...colPath].join(' / ')) : h('span', { class: 'crumbs muted' }, isNew ? 'not saved yet' : '');

  const method = select(req.method, METHODS.map((m) => [m, m]), (v) => { req.method = v; method.className = 'method m-' + v; changed(); }, { class: 'method m-' + req.method, title: 'HTTP method' });
  urlInput = h('input', { class: 'url', value: req.url, placeholder: 'https://api.example.com/users  or paste a cURL command', spellcheck: 'false', autofocus: true,
    oninput: () => {
      req.url = urlInput.value;
      const fromUrl = paramsFromUrl(req.url);
      const disabled = (req.params || []).filter((p: KVRow) => p.enabled === false);
      req.params = [...fromUrl, ...disabled];
      paramsTable?.setRows(req.params);
      updateTabCounts();
      changed();
    },
    onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') { e.preventDefault(); sendNow(); } },
    onpaste: (e: ClipboardEvent) => {
      const t = e.clipboardData?.getData('text') || '';
      if (/^\s*curl(\.exe)?\s/i.test(t)) { e.preventDefault(); vscode.postMessage({ type: 'curlPaste', text: t }); }
    },
  });
  sendBtn = h('button', { class: 'primary send', onclick: () => (sending ? vscode.postMessage({ type: 'cancel' }) : sendNow()), title: 'Send (Enter or Ctrl/Cmd+Enter)' }, 'Send');

  tabsBar = h('div', { class: 'tabs' });
  reqBody = h('div', { class: 'tab-body' });
  resPane = h('section', { class: 'response' });

  app.append(
    h('div', { class: 'layout' },
      h('section', { class: 'request' },
        h('div', { class: 'top' }, nameInput, where, h('span', { class: 'spacer' }), envPill, saveBtn),
        h('div', { class: 'urlbar' }, method, urlInput, sendBtn),
        tabsBar,
        reqBody,
      ),
      resPane,
    ),
  );
  renderTabs();
  renderResponse();
}

function updateEnvPill() {
  if (!envPill) return;
  envPill.textContent = envName ? `env: ${envName}` : 'no environment';
  envPill.classList.toggle('muted', !envName);
}

const REQ_TABS: [string, string][] = [['query', 'Query'], ['headers', 'Headers'], ['auth', 'Auth'], ['body', 'Body'], ['tests', 'Tests'], ['settings', 'Settings']];

function count(tab: string): string {
  const n = (l: any[] | undefined) => (l || []).filter((x) => x.enabled !== false && (x.name || x.value || x.variable || x.source)).length;
  switch (tab) {
    case 'query': return n(req.params) ? String(n(req.params)) : '';
    case 'headers': return n(req.headers) ? String(n(req.headers)) : '';
    case 'auth': return req.auth?.type && req.auth.type !== 'inherit' && req.auth.type !== 'none' ? '•' : '';
    case 'body': return req.body?.type && req.body.type !== 'none' ? '•' : '';
    case 'tests': { const t = n(req.tests) + n(req.setVars); return t ? String(t) : ''; }
    default: return '';
  }
}

function updateTabCounts() {
  tabsBar.querySelectorAll<HTMLElement>('[data-tab]').forEach((b) => {
    const c = count(b.dataset.tab!);
    const badge = b.querySelector('.badge')!;
    badge.textContent = c;
  });
}

function renderTabs() {
  tabsBar.textContent = '';
  for (const [id, label] of REQ_TABS) {
    tabsBar.append(h('button', { class: 'tab' + (reqTab === id ? ' active' : ''), 'data-tab': id, onclick: () => { reqTab = id; saveUiState(); renderTabs(); } }, label, h('span', { class: 'badge' }, count(id))));
  }
  renderReqTab();
}

function renderReqTab() {
  reqBody.textContent = '';
  paramsTable = null;
  switch (reqTab) {
    case 'query':
      paramsTable = kvTable(req.params || [], (rows) => {
        req.params = rows;
        req.url = urlFromParams(req.url, rows);
        urlInput.value = req.url;
        updateTabCounts();
        changed();
      }, { namePh: 'parameter', valuePh: 'value' });
      reqBody.append(paramsTable, h('p', { class: 'hint' }, 'Use {{variable}} anywhere. Unticked rows are kept but not sent.'));
      break;
    case 'headers':
      reqBody.append(kvTable(req.headers || [], (rows) => { req.headers = rows; updateTabCounts(); changed(); }, { namePh: 'header', valuePh: 'value' }));
      reqBody.append(h('p', { class: 'hint' }, 'Content-Type is set from the body type unless you add your own.'));
      break;
    case 'auth': renderAuth(); break;
    case 'body': renderBody(); break;
    case 'tests': renderTests(); break;
    case 'settings': renderSettings(); break;
  }
}

function renderAuth() {
  const a = req.auth || { type: 'inherit' };
  const box = h('div', { class: 'form' });
  const fields = h('div', { class: 'form' });
  const draw = () => {
    fields.textContent = '';
    if (a.type === 'basic') {
      a.basic = a.basic || { username: '', password: '' };
      fields.append(
        field('Username', h('input', { value: a.basic.username, oninput: (e: any) => { a.basic.username = e.target.value; changed(); } })),
        field('Password', h('input', { type: 'password', value: a.basic.password, oninput: (e: any) => { a.basic.password = e.target.value; changed(); } })),
      );
    } else if (a.type === 'bearer') {
      a.bearer = a.bearer || { token: '' };
      fields.append(
        field('Token', h('input', { value: a.bearer.token, placeholder: '{{token}}', spellcheck: 'false', oninput: (e: any) => { a.bearer.token = e.target.value; changed(); } })),
        field('Prefix', h('input', { value: a.bearer.prefix || '', placeholder: 'Bearer', oninput: (e: any) => { a.bearer.prefix = e.target.value || undefined; changed(); } })),
      );
    } else if (a.type === 'apikey') {
      a.apikey = a.apikey || { key: 'x-api-key', value: '', in: 'header' };
      fields.append(
        field('Key', h('input', { value: a.apikey.key, oninput: (e: any) => { a.apikey.key = e.target.value; changed(); } })),
        field('Value', h('input', { value: a.apikey.value, placeholder: '{{apiKey}}', oninput: (e: any) => { a.apikey.value = e.target.value; changed(); } })),
        field('Add to', select(a.apikey.in, [['header', 'Header'], ['query', 'Query string']], (v) => { a.apikey.in = v; changed(); })),
      );
    } else if (a.type === 'inherit') {
      fields.append(h('p', { class: 'hint' }, 'Uses the auth set on the parent folder or collection (none if nothing is set there).'));
    }
  };
  box.append(field('Type', select(a.type, [['inherit', 'Inherit from parent'], ['none', 'No auth'], ['bearer', 'Bearer token'], ['basic', 'Basic auth'], ['apikey', 'API key']], (v) => { a.type = v; req.auth = a; draw(); updateTabCounts(); changed(); })), fields);
  req.auth = a;
  draw();
  reqBody.append(box);
}

function field(label: string, control: HTMLElement): HTMLElement {
  return h('label', { class: 'field' }, h('span', null, label), control);
}

function renderBody() {
  const b = req.body || { type: 'none' };
  req.body = b;
  const area = h('div', { class: 'body-area' });
  const types: [string, string][] = [['none', 'None'], ['json', 'JSON'], ['text', 'Text'], ['xml', 'XML'], ['form', 'Form URL-encoded'], ['multipart', 'Multipart form'], ['graphql', 'GraphQL'], ['binary', 'Binary file']];
  const bar = h('div', { class: 'body-types' }, ...types.map(([v, l]) => h('label', { class: 'radio' }, h('input', { type: 'radio', name: 'bt', value: v, checked: b.type === v, onchange: () => { b.type = v; drawArea(); updateTabCounts(); changed(); } }), l)));
  const drawArea = () => {
    area.textContent = '';
    if (b.type === 'json' || b.type === 'text' || b.type === 'xml') {
      const ta = codeArea(b.raw || '', (v) => { b.raw = v; validate(); changed(); }, { rows: 14, placeholder: b.type === 'json' ? '{\n  "name": "{{name}}"\n}' : '' });
      const status = h('span', { class: 'hint' });
      const validate = () => {
        if (b.type !== 'json' || !ta.value.trim()) { status.textContent = ''; return; }
        try { JSON.parse(ta.value.replace(/\{\{[^}]+\}\}/g, '0')); status.textContent = ''; status.classList.remove('err'); }
        catch (e: any) { status.textContent = 'JSON: ' + e.message; status.classList.add('err'); }
      };
      const tools = h('div', { class: 'row-tools' }, status, h('span', { class: 'spacer' }));
      if (b.type === 'json') tools.append(h('button', { class: 'link', onclick: () => {
        // keep {{vars}} intact while formatting
        const holders: string[] = [];
        const masked = ta.value.replace(/\{\{[^}]+\}\}/g, (m) => { holders.push(m); return `"__KURIER_${holders.length - 1}__"`; });
        try {
          let out = JSON.stringify(JSON.parse(masked), null, 2);
          out = out.replace(/"__KURIER_(\d+)__"/g, (_m, i) => holders[Number(i)]);
          ta.value = out; b.raw = out; changed(); validate();
        } catch (e: any) { status.textContent = 'Cannot format: ' + e.message; status.classList.add('err'); }
      } }, 'Format'));
      area.append(ta, tools);
      validate();
    } else if (b.type === 'form') {
      area.append(kvTable(b.form || [], (rows) => { b.form = rows; changed(); }, { namePh: 'field', valuePh: 'value' }));
    } else if (b.type === 'multipart') {
      const table: any = kvTable(b.multipart || [], (rows) => { b.multipart = rows; changed(); }, { namePh: 'field', valuePh: 'value', files: true, onPickFile: (i) => { pendingFile = (p) => table.setFile(i, p); vscode.postMessage({ type: 'pickFile', field: i }); } });
      area.append(table, h('p', { class: 'hint' }, 'File paths are saved relative to the project folder.'));
    } else if (b.type === 'graphql') {
      b.graphql = b.graphql || { query: '', variables: '' };
      area.append(
        h('div', { class: 'gql' },
          h('div', null, h('div', { class: 'label' }, 'Query'), codeArea(b.graphql.query || '', (v) => { b.graphql.query = v; changed(); }, { rows: 12, placeholder: 'query {\n  users { id name }\n}' })),
          h('div', null, h('div', { class: 'label' }, 'Variables (JSON)'), codeArea(b.graphql.variables || '', (v) => { b.graphql.variables = v; changed(); }, { rows: 12, placeholder: '{ "id": 1 }' })),
        ),
      );
    } else if (b.type === 'binary') {
      const inp = h('input', { value: b.file || '', placeholder: 'choose a file…', readonly: true, class: 'file', onclick: () => { pendingFile = (p) => { b.file = p; inp.value = p; changed(); }; vscode.postMessage({ type: 'pickFile', field: 'binary' }); } });
      area.append(field('File', inp));
    } else {
      area.append(h('p', { class: 'hint' }, 'This request has no body.'));
    }
  };
  reqBody.append(bar, area);
  drawArea();
}

let pendingFile: ((p: string) => void) | null = null;

const SOURCES: [string, string][] = [['status', 'Status code'], ['json', 'JSON path'], ['header', 'Header'], ['body', 'Body text'], ['time', 'Response time (ms)'], ['size', 'Size (bytes)'], ['contentType', 'Content-Type']];
const OPS: [string, string][] = [['eq', 'equals'], ['neq', 'not equal'], ['contains', 'contains'], ['notContains', 'not contains'], ['lt', '<'], ['lte', '<='], ['gt', '>'], ['gte', '>='], ['exists', 'exists'], ['notExists', 'not exists'], ['type', 'is type'], ['count', 'count'], ['regex', 'matches regex']];

function renderTests() {
  req.tests = req.tests || [];
  req.setVars = req.setVars || [];
  const list = h('div', { class: 'tests' });
  const drawTests = () => {
    list.textContent = '';
    req.tests.forEach((t: any, i: number) => {
      const needsPath = t.source === 'json' || t.source === 'header';
      const row = h('div', { class: 'test-row' + (t.enabled === false ? ' off' : '') },
        h('input', { type: 'checkbox', checked: t.enabled !== false, onchange: (e: any) => { t.enabled = e.target.checked; row.classList.toggle('off', !e.target.checked); changed(); } }),
        select(t.source, SOURCES, (v) => { t.source = v; if (v === 'json' && !t.path) t.path = 'json.'; drawTests(); changed(); }),
        needsPath ? h('input', { class: 'path', value: t.path || '', placeholder: t.source === 'json' ? 'json.data[0].id' : 'header name', spellcheck: 'false', oninput: (e: any) => { t.path = e.target.value; changed(); } }) : h('span', { class: 'path' }),
        select(t.op, OPS, (v) => { t.op = v; drawTests(); changed(); }),
        t.op === 'exists' || t.op === 'notExists' ? h('span', { class: 'val' }) : h('input', { class: 'val', value: t.value ?? '', placeholder: t.op === 'type' ? 'string, number, array…' : 'expected', spellcheck: 'false', oninput: (e: any) => { t.value = e.target.value; changed(); } }),
        h('button', { class: 'icon', title: 'Remove', onclick: () => { req.tests.splice(i, 1); drawTests(); updateTabCounts(); changed(); } }, '✕'),
      );
      list.append(row);
    });
    list.append(h('button', { class: 'link', onclick: () => { req.tests.push({ source: 'status', op: 'eq', value: '200' }); drawTests(); updateTabCounts(); changed(); } }, '+ Add check'));
  };
  const vars = h('div', { class: 'tests' });
  const drawVars = () => {
    vars.textContent = '';
    req.setVars.forEach((s: any, i: number) => {
      const needsPath = s.source === 'json' || s.source === 'header';
      vars.append(h('div', { class: 'test-row' + (s.enabled === false ? ' off' : '') },
        h('input', { type: 'checkbox', checked: s.enabled !== false, onchange: (e: any) => { s.enabled = e.target.checked; changed(); } }),
        select(s.source, [['json', 'JSON path'], ['header', 'Header'], ['body', 'Body text'], ['status', 'Status code']], (v) => { s.source = v; drawVars(); changed(); }),
        needsPath ? h('input', { class: 'path', value: s.path || '', placeholder: s.source === 'json' ? 'json.token' : 'header name', spellcheck: 'false', oninput: (e: any) => { s.path = e.target.value; changed(); } }) : h('span', { class: 'path' }),
        h('span', { class: 'arrow' }, '→ save to'),
        h('input', { class: 'val', value: s.variable || '', placeholder: 'variable name', spellcheck: 'false', oninput: (e: any) => { s.variable = e.target.value; changed(); } }),
        h('button', { class: 'icon', title: 'Remove', onclick: () => { req.setVars.splice(i, 1); drawVars(); updateTabCounts(); changed(); } }, '✕'),
      ));
    });
    vars.append(h('button', { class: 'link', onclick: () => { req.setVars.push({ source: 'json', path: 'json.', variable: '' }); drawVars(); updateTabCounts(); changed(); } }, '+ Save a value to a variable'));
  };
  drawTests(); drawVars();
  reqBody.append(
    h('div', { class: 'label' }, 'Checks (no scripts needed)'), list,
    h('div', { class: 'label', style: { marginTop: '14px' } }, 'Set variables from the response'), vars,
    h('p', { class: 'hint' }, `Saved into the active environment${envName ? ` (${envName})` : ' (Global when none is active)'}. Handy for login tokens.`),
  );
}

function renderSettings() {
  req.settings = req.settings || {};
  const s = req.settings;
  const tri = (v: boolean | undefined) => (v === undefined ? 'default' : v ? 'on' : 'off');
  const fromTri = (v: string) => (v === 'default' ? undefined : v === 'on');
  reqBody.append(h('div', { class: 'form' },
    field('Follow redirects', select(tri(s.followRedirects), [['default', 'Use setting'], ['on', 'Yes'], ['off', 'No']], (v) => { s.followRedirects = fromTri(v); changed(); })),
    field('Verify TLS certificate', select(tri(s.strictSSL), [['default', 'Use setting'], ['on', 'Yes'], ['off', 'No (self-signed OK)']], (v) => { s.strictSSL = fromTri(v); changed(); })),
    field('Timeout (ms)', h('input', { type: 'number', min: '0', value: s.timeout ?? '', placeholder: 'use setting', oninput: (e: any) => { s.timeout = e.target.value === '' ? undefined : Number(e.target.value); changed(); } })),
    h('button', { class: 'link', onclick: () => vscode.postMessage({ type: 'openSettings' }) }, 'Open Kurier settings'),
  ));
}

// ---------- response ----------
function renderResponse() {
  resPane.textContent = '';
  if (sending) {
    resPane.append(h('div', { class: 'empty' }, h('div', { class: 'spinner' }), 'Sending…', h('button', { class: 'link', onclick: () => vscode.postMessage({ type: 'cancel' }) }, 'Cancel')));
    return;
  }
  if (!lastResponse) {
    resPane.append(h('div', { class: 'empty' },
      h('div', { class: 'big' }, 'Hit Send to see the response'),
      h('div', { class: 'keys' }, 'Enter in the URL bar sends. Ctrl/Cmd+S saves. Paste a cURL command into the URL bar to import it.'),
      h('div', { class: 'keys' }, h('button', { class: 'link', onclick: () => vscode.postMessage({ type: 'copyCurl', request: req }) }, 'Copy this request as cURL')),
    ));
    return;
  }
  const r = lastResponse;
  for (const w of r.warnings || []) resPane.append(h('div', { class: 'warn' }, w));
  if (!r.ok) {
    resPane.append(h('div', { class: 'error-box' }, h('strong', null, 'Request failed'), h('div', null, r.error)));
    return;
  }
  const res = r.response;
  const cls = res.status >= 500 ? 's5' : res.status >= 400 ? 's4' : res.status >= 300 ? 's3' : 's2';
  const passed = r.tests.filter((t: any) => t.passed).length;
  const meta = h('div', { class: 'res-meta' },
    h('span', { class: 'status ' + cls }, `${res.status} ${res.statusText}`),
    h('span', null, `${res.time} ms`),
    h('span', null, formatBytes(res.size)),
    res.redirects ? h('span', { class: 'muted' }, `${res.redirects} redirect${res.redirects > 1 ? 's' : ''}`) : null,
    r.tests.length ? h('span', { class: passed === r.tests.length ? 'ok' : 'bad' }, `tests ${passed}/${r.tests.length}`) : null,
    r.setVars.length ? h('span', { class: 'muted', title: r.setVars.map((v: any) => `${v.name} = ${v.value}`).join('\n') }, `set ${r.setVars.map((v: any) => v.name).join(', ')}`) : null,
  );
  const isJson = /json/i.test(res.contentType) || looksJson(res.body);
  const tabs = h('div', { class: 'tabs' });
  const body = h('div', { class: 'res-body' });
  const T: [string, string][] = [['body', 'Response'], ['headers', `Headers ${res.headers.length}`], ['cookies', 'Cookies'], ['tests', `Tests${r.tests.length ? ` ${passed}/${r.tests.length}` : ''}`]];
  const draw = () => {
    tabs.textContent = '';
    for (const [id, label] of T) tabs.append(h('button', { class: 'tab' + (resTab === id ? ' active' : ''), onclick: () => { resTab = id; saveUiState(); draw(); } }, label));
    body.textContent = '';
    if (resTab === 'body') drawBody(body, res, isJson);
    else if (resTab === 'headers') body.append(h('table', { class: 'grid' }, ...res.headers.map(([k, v]: [string, string]) => h('tr', null, h('td', { class: 'k' }, k), h('td', null, v)))));
    else if (resTab === 'cookies') {
      const cookies = res.headers.filter(([k]: [string, string]) => k.toLowerCase() === 'set-cookie');
      body.append(cookies.length ? h('table', { class: 'grid' }, ...cookies.map(([, v]: [string, string]) => { const [pair, ...rest] = v.split(';'); const eq = pair.indexOf('='); return h('tr', null, h('td', { class: 'k' }, pair.slice(0, eq)), h('td', null, pair.slice(eq + 1)), h('td', { class: 'muted' }, rest.join(';').trim())); })) : h('p', { class: 'hint' }, 'No cookies set by this response. Cookies are remembered for the session and sent with later requests to the same host.'));
    } else {
      body.append(r.tests.length ? h('div', { class: 'test-results' }, ...r.tests.map((t: any) => h('div', { class: 'tr ' + (t.passed ? 'ok' : 'bad') }, h('span', { class: 'mark' }, t.passed ? '✓' : '✗'), h('span', null, t.label), t.passed ? null : h('span', { class: 'muted' }, ` (got ${t.actual})`)))) : h('p', { class: 'hint' }, 'No checks on this request. Add them in the Tests tab.'));
    }
  };
  resPane.append(meta, tabs, body);
  draw();
}

function looksJson(s: string): boolean {
  const t = (s || '').trim();
  if (!(t.startsWith('{') || t.startsWith('['))) return false;
  try { JSON.parse(t); return true; } catch { return false; }
}

function drawBody(el: HTMLElement, res: any, isJson: boolean) {
  const ext = isJson ? 'json' : /html/i.test(res.contentType) ? 'html' : /xml/i.test(res.contentType) ? 'xml' : /image\/(\w+)/i.test(res.contentType) ? RegExp.$1 : res.bodyEncoding === 'base64' ? 'bin' : 'txt';
  const tools = h('div', { class: 'row-tools' });
  if (isJson) {
    const f = h('input', { class: 'filter', value: filter, placeholder: 'Filter: json.data.name', spellcheck: 'false', oninput: () => { filter = f.value; drawContent(); } });
    tools.append(f);
  }
  if (res.bodyEncoding === 'utf8') {
    const mode = (v: boolean, label: string) => h('button', { class: 'seg' + (pretty === v ? ' on' : ''), title: v ? 'Formatted view' : 'Exactly as received', onclick: () => { if (pretty !== v) { pretty = v; drawBody((el.textContent = '', el), res, isJson); } } }, label);
    tools.append(h('span', { class: 'segs' }, mode(true, 'Pretty'), mode(false, 'Raw')));
  }
  tools.append(h('span', { class: 'spacer' }),
    h('button', { class: 'link', onclick: () => vscode.postMessage({ type: 'copy', text: currentText() }) }, 'Copy'),
    h('button', { class: 'link', onclick: () => vscode.postMessage({ type: 'openInEditor', content: currentText(), language: ext === 'txt' || ext === 'bin' ? 'plaintext' : ext }) }, 'Open in editor'),
    h('button', { class: 'link', onclick: () => vscode.postMessage({ type: 'saveResponse', content: res.body, encoding: res.bodyEncoding, ext }) }, 'Save'),
    h('button', { class: 'link', title: 'Copy the request as a cURL command', onclick: () => vscode.postMessage({ type: 'copyCurl', request: req }) }, 'cURL'),
  );
  const content = h('div', { class: 'content' });
  const currentText = (): string => {
    if (res.bodyEncoding !== 'utf8') return res.body;
    if (isJson) {
      try {
        const parsed = JSON.parse(res.body);
        const v = filter.trim() ? jsonQuery(parsed, filter) : parsed;
        return pretty || filter.trim() ? JSON.stringify(v, null, 2) ?? 'undefined' : res.body;
      } catch { return res.body; }
    }
    return res.body;
  };
  const drawContent = () => {
    content.textContent = '';
    if (res.bodyEncoding === 'base64') {
      if (/^image\//i.test(res.contentType)) content.append(h('img', { class: 'preview', src: `data:${res.contentType.split(';')[0]};base64,${res.body}` }));
      else content.append(h('p', { class: 'hint' }, `Binary response (${res.contentType || 'unknown type'}). Use Save to write it to a file.`));
      return;
    }
    const text = currentText();
    const pre = h('pre', { class: 'code-view' });
    if (isJson && (pretty || filter.trim()) && text.length < 2_000_000) pre.innerHTML = highlightJson(text);
    else if (!isJson && pretty && /xml|html/i.test(res.contentType) && text.length < 2_000_000) pre.innerHTML = escapeHtml(indentXml(text));
    else pre.textContent = text;
    if (!text) pre.textContent = '(empty body)';
    content.append(pre);
  };
  el.append(tools, content);
  drawContent();
}

function indentXml(xml: string): string {
  if (xml.length > 500_000 || xml.includes('\n<')) return xml; // already formatted or large
  let depth = 0;
  return xml.replace(/>\s*</g, '>\n<').split('\n').map((line) => {
    if (/^<\/\w/.test(line)) depth = Math.max(0, depth - 1);
    const out = '  '.repeat(depth) + line;
    if (/^<\w[^>]*[^/]>.*$/.test(line) && !/<\/\w[^>]*>$/.test(line) && !/^<(br|hr|img|input|meta|link)\b/i.test(line)) depth++;
    return out;
  }).join('\n');
}

// ---------- actions ----------
function sendNow() {
  if (sending) return;
  if (!req.url.trim()) { urlInput.focus(); return; }
  sending = true;
  sendBtn.textContent = 'Cancel';
  sendBtn.classList.add('cancel');
  renderResponse();
  vscode.postMessage({ type: 'send', request: req });
}

function save() { vscode.postMessage({ type: 'save', request: req }); }

window.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
  else if (mod && e.key === 'Enter') { e.preventDefault(); sendNow(); }
});

window.addEventListener('message', (ev) => {
  const m = ev.data;
  switch (m.type) {
    case 'load':
      req = m.request;
      collection = m.collection;
      colPath = m.path || [];
      isNew = m.isNew;
      dirty = !!m.keepDirty;
      if (m.keepDirty) changed();
      render();
      vscode.postMessage({ type: 'rendered' });
      break;
    case 'env':
      envName = m.env;
      varNames = m.vars || [];
      updateEnvPill();
      urlInput?.setAttribute('title', varNames.length ? `Variables: ${varNames.map((v) => `{{${v}}}`).join(' ')}` : 'No variables defined');
      break;
    case 'response':
      sending = false;
      lastResponse = m;
      sendBtn.textContent = 'Send';
      sendBtn.classList.remove('cancel');
      renderResponse();
      break;
    case 'error':
      sending = false;
      if (sendBtn) { sendBtn.textContent = 'Send'; sendBtn.classList.remove('cancel'); }
      lastResponse = { ok: false, error: m.message, tests: [], setVars: [], warnings: [] };
      renderResponse();
      break;
    case 'saved':
      dirty = false;
      saveBtn?.classList.remove('dirty');
      break;
    case 'filePicked':
      if (pendingFile) { pendingFile(m.path); pendingFile = null; }
      break;
  }
});

vscode.postMessage({ type: 'ready' });
