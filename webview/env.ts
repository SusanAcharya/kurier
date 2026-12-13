import { vscode, h, kvTable, KVRow } from './dom';

const app = document.getElementById('app')!;
let rows: KVRow[] = [];
let dirty = false;
let saveBtn: HTMLButtonElement;

function render(m: { name: string; active: boolean; isGlobal: boolean; file: string | null }) {
  app.textContent = '';
  saveBtn = h('button', { class: 'primary', title: 'Save (Ctrl/Cmd+S)', onclick: save }, 'Save');
  const head = h('div', { class: 'top' },
    h('span', { class: 'env-title' }, m.name),
    m.isGlobal ? h('span', { class: 'pill muted' }, 'always applied') : m.active ? h('span', { class: 'pill' }, 'active') : h('button', { class: 'secondary', onclick: () => vscode.postMessage({ type: 'activate' }) }, 'Make active'),
    h('span', { class: 'spacer' }),
    saveBtn,
  );
  const table = kvTable(rows, (r) => { rows = r; dirty = true; saveBtn.classList.add('dirty'); }, { namePh: 'variable', valuePh: 'value', privateCol: true });
  app.append(
    h('div', { class: 'env-page' },
      head,
      m.file ? h('div', { class: 'crumbs' }, m.file) : null,
      table,
      h('p', { class: 'hint' }, 'Use a variable as {{name}} in URLs, headers, auth and bodies.'),
      h('p', { class: 'hint' }, 'Tick "private" for tokens and passwords. Private values go in a .local.json file next to the environment, and git ignores it. Everything else is saved in the environment file so your team gets it from git.'),
      m.isGlobal ? h('p', { class: 'hint' }, 'Global variables apply to every request. An active environment overrides them.') : null,
    ),
  );
}

function save() {
  vscode.postMessage({ type: 'save', rows });
}

window.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
});

window.addEventListener('message', (ev) => {
  const m = ev.data;
  if (m.type === 'load') { rows = m.rows || []; dirty = false; render(m); vscode.postMessage({ type: 'rendered' }); }
  else if (m.type === 'saved') { dirty = false; saveBtn?.classList.remove('dirty'); }
});

vscode.postMessage({ type: 'ready' });
void dirty;
