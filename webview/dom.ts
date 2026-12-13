// Tiny DOM helpers shared by the webviews. No framework: keeps the panels fast to open.

declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState(): any; setState(s: any): void };
export const vscode = acquireVsCodeApi();

// report script errors to the extension's output channel instead of failing silently
window.addEventListener('error', (e) => vscode.postMessage({ type: 'webviewError', message: String(e.message), where: `${e.filename}:${e.lineno}` }));
window.addEventListener('unhandledrejection', (e) => vscode.postMessage({ type: 'webviewError', message: String((e as PromiseRejectionEvent).reason) }));

type Attrs = Record<string, any> | null;
type Child = Node | string | number | null | undefined | false | Child[];

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attrs, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'value') (el as any).value = v;
      else if (k === 'checked') (el as any).checked = !!v;
      else if (k === 'selected') (el as any).selected = !!v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, children);
  return el;
}

function append(el: Node, children: Child[]) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
}

export function select(value: string, options: [string, string][], onChange: (v: string) => void, attrs: Attrs = {}): HTMLSelectElement {
  const s = h('select', { ...attrs, onchange: () => onChange(s.value) }, ...options.map(([v, label]) => h('option', { value: v, selected: v === value }, label)));
  s.value = value;
  return s;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export interface KVRow { name: string; value: string; enabled?: boolean; type?: string; private?: boolean }

/**
 * Editable key/value table. Always keeps one empty row at the end for adding.
 * onChange gets the rows without the trailing empty one.
 */
export function kvTable(rows: KVRow[], onChange: (rows: KVRow[]) => void, opts: { namePh?: string; valuePh?: string; files?: boolean; privateCol?: boolean; onPickFile?: (index: number) => void } = {}): HTMLElement {
  const wrap = h('div', { class: 'kv' });
  let data = rows.map((r) => ({ ...r }));
  const emit = () => onChange(data.filter((r) => r.name || r.value || r.type === 'file'));
  const render = () => {
    wrap.textContent = '';
    const list = [...data, { name: '', value: '', enabled: true }];
    list.forEach((r, i) => {
      const isNew = i === data.length;
      const ensure = () => { if (isNew) { data.push(r); render(); } };
      const row = h('div', { class: 'kv-row' + (r.enabled === false ? ' off' : '') });
      const cb = h('input', { type: 'checkbox', checked: r.enabled !== false, title: 'Enabled', disabled: isNew, onchange: () => { r.enabled = cb.checked; row.classList.toggle('off', !cb.checked); emit(); } });
      const name = h('input', { class: 'kv-name', value: r.name, placeholder: opts.namePh || 'name', spellcheck: 'false', oninput: () => { r.name = name.value; if (isNew) { data.push(r); emit(); render(); focusLast(wrap, 'kv-name'); } else emit(); } });
      const isFile = r.type === 'file';
      const value = h('input', { class: 'kv-value' + (isFile ? ' file' : ''), value: r.value, placeholder: isFile ? 'choose a file…' : opts.valuePh || 'value', spellcheck: 'false', readonly: isFile ? true : undefined, oninput: () => { r.value = value.value; if (isNew) { data.push(r); emit(); render(); focusLast(wrap, 'kv-value'); } else emit(); } });
      if (isFile) value.addEventListener('click', () => opts.onPickFile?.(i));
      row.append(cb, name);
      if (opts.files) {
        row.append(select(r.type || 'text', [['text', 'Text'], ['file', 'File']], (v) => { ensure(); r.type = v; if (v === 'file') r.value = ''; emit(); render(); }, { class: 'kv-type', title: 'Field type' }));
      }
      row.append(value);
      if (opts.privateCol) {
        const pv = h('label', { class: 'kv-private', title: 'Private values are saved in a .local.json file that git ignores. Use it for tokens and passwords.' },
          h('input', { type: 'checkbox', checked: !!r.private, disabled: isNew, onchange: (e: Event) => { r.private = (e.target as HTMLInputElement).checked; emit(); } }), 'private');
        row.append(pv);
      }
      row.append(h('button', { class: 'icon', title: 'Remove', disabled: isNew, onclick: () => { data.splice(i, 1); emit(); render(); } }, '✕'));
      wrap.append(row);
    });
  };
  (wrap as any).setRows = (r: KVRow[]) => { data = r.map((x) => ({ ...x })); render(); };
  (wrap as any).setFile = (i: number, p: string) => { if (data[i]) { data[i].value = p; emit(); render(); } };
  render();
  return wrap;
}

function focusLast(wrap: HTMLElement, cls: string) {
  const inputs = wrap.querySelectorAll<HTMLInputElement>('.' + cls);
  const el = inputs[inputs.length - 2];
  if (el) { el.focus(); const v = el.value; el.setSelectionRange(v.length, v.length); }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

/** Same path rules as the extension: json.a.b[0], $.a, a.length */
export function jsonQuery(root: unknown, path: string): unknown {
  let p = (path || '').trim().replace(/^json\.?/, '').replace(/^\$\.?/, '');
  if (!p) return root;
  const tokens: string[] = [];
  const re = /([^.[\]]+)|\[(\d+|-\d+)\]|\["([^"]*)"\]|\['([^']*)'\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(p))) tokens.push(m[1] ?? m[2] ?? m[3] ?? m[4]);
  let cur: any = root;
  for (const t of tokens) {
    if (cur === null || cur === undefined) return undefined;
    if (t === 'length' && (Array.isArray(cur) || typeof cur === 'string')) { cur = cur.length; continue; }
    if (Array.isArray(cur) && /^-?\d+$/.test(t)) { const i = Number(t); cur = cur[i < 0 ? cur.length + i : i]; continue; }
    cur = typeof cur === 'object' ? cur[t] : undefined;
  }
  return cur;
}

/** Colour JSON text. Input must already be pretty-printed JSON. */
export function highlightJson(text: string): string {
  return escapeHtml(text).replace(/("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*")(\s*:)?|\b(true|false)\b|\bnull\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?/g, (m, str, colon, bool) => {
    if (str) return colon ? `<span class="j-key">${str}</span>${colon}` : `<span class="j-str">${str}</span>`;
    if (bool) return `<span class="j-bool">${m}</span>`;
    if (m === 'null') return `<span class="j-null">${m}</span>`;
    return `<span class="j-num">${m}</span>`;
  });
}

/** Insert two spaces on Tab inside code areas. */
export function codeArea(value: string, onInput: (v: string) => void, attrs: Attrs = {}): HTMLTextAreaElement {
  const ta = h('textarea', { spellcheck: 'false', ...attrs, class: 'code ' + (attrs?.class || ''), oninput: () => onInput(ta.value) });
  ta.value = value;
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      const s = ta.selectionStart, en = ta.selectionEnd;
      ta.value = ta.value.slice(0, s) + '  ' + ta.value.slice(en);
      ta.selectionStart = ta.selectionEnd = s + 2;
      onInput(ta.value);
    }
  });
  return ta;
}
