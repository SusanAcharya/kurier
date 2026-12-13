import { Assertion, ResponseData, SetVar, TestResult, isEnabled } from './model';

/** Read a value from parsed JSON with a simple path: json.data[0].id, $.data.items.length, items[2]["a b"] */
export function jsonQuery(root: unknown, path: string): unknown {
  let p = (path || '').trim();
  p = p.replace(/^json\.?/, '').replace(/^\$\.?/, '');
  if (!p) return root;
  const tokens: string[] = [];
  const re = /([^.[\]]+)|\[(\d+|-\d+)\]|\["([^"]*)"\]|\['([^']*)'\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(p))) tokens.push(m[1] ?? m[2] ?? m[3] ?? m[4]);
  let cur: any = root;
  for (const t of tokens) {
    if (cur === null || cur === undefined) return undefined;
    if (t === 'length' && (Array.isArray(cur) || typeof cur === 'string')) { cur = cur.length; continue; }
    if (Array.isArray(cur) && /^-?\d+$/.test(t)) {
      const i = Number(t);
      cur = cur[i < 0 ? cur.length + i : i];
      continue;
    }
    cur = typeof cur === 'object' ? cur[t] : undefined;
  }
  return cur;
}

function parseJson(res: ResponseData): unknown {
  if (res.bodyEncoding !== 'utf8') return undefined;
  try { return JSON.parse(res.body); } catch { return undefined; }
}

function header(res: ResponseData, name: string): string | undefined {
  const n = (name || '').toLowerCase();
  const h = res.headers.find(([k]) => k.toLowerCase() === n);
  return h ? h[1] : undefined;
}

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function toText(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}

function looseEqual(actual: unknown, expected: string): boolean {
  if (typeof actual === 'string') return actual === expected;
  if (typeof actual === 'number') return actual === Number(expected);
  if (typeof actual === 'boolean') return String(actual) === expected.trim();
  if (actual === null) return expected.trim() === 'null';
  if (actual === undefined) return false;
  try { return JSON.stringify(actual) === JSON.stringify(JSON.parse(expected)); } catch { return toText(actual) === expected; }
}

const OP_LABEL: Record<string, string> = {
  eq: 'equals', neq: 'not equal', contains: 'contains', notContains: 'does not contain', lt: '<', lte: '<=', gt: '>', gte: '>=',
  exists: 'exists', notExists: 'does not exist', type: 'is type', count: 'count is', regex: 'matches',
};

const SOURCE_LABEL: Record<string, string> = {
  status: 'Status code', time: 'Response time', size: 'Response size', body: 'Body', json: 'JSON', header: 'Header', contentType: 'Content-Type',
};

export function runAssertions(list: Assertion[] | undefined, res: ResponseData): TestResult[] {
  const out: TestResult[] = [];
  if (!list || !list.length) return out;
  const json = parseJson(res);
  for (const a of list) {
    if (!isEnabled(a)) continue;
    let actual: unknown;
    switch (a.source) {
      case 'status': actual = res.status; break;
      case 'time': actual = res.time; break;
      case 'size': actual = res.size; break;
      case 'body': actual = res.bodyEncoding === 'utf8' ? res.body : ''; break;
      case 'json': actual = jsonQuery(json, a.path || ''); break;
      case 'header': actual = header(res, a.path || ''); break;
      case 'contentType': actual = res.contentType; break;
    }
    const exp = a.value ?? '';
    let passed = false;
    switch (a.op) {
      case 'eq': passed = looseEqual(actual, exp); break;
      case 'neq': passed = !looseEqual(actual, exp); break;
      case 'contains': passed = actual !== undefined && toText(actual).includes(exp); break;
      case 'notContains': passed = actual === undefined || !toText(actual).includes(exp); break;
      case 'lt': passed = Number(actual) < Number(exp); break;
      case 'lte': passed = Number(actual) <= Number(exp); break;
      case 'gt': passed = Number(actual) > Number(exp); break;
      case 'gte': passed = Number(actual) >= Number(exp); break;
      case 'exists': passed = actual !== undefined; break;
      case 'notExists': passed = actual === undefined; break;
      case 'type': passed = typeOf(actual) === exp.trim().toLowerCase(); break;
      case 'count': passed = (Array.isArray(actual) ? actual.length : actual && typeof actual === 'object' ? Object.keys(actual).length : -1) === Number(exp); break;
      case 'regex': try { passed = new RegExp(exp).test(toText(actual)); } catch { passed = false; } break;
    }
    const where = a.source === 'json' || a.source === 'header' ? `${SOURCE_LABEL[a.source]} ${a.path || ''}` : SOURCE_LABEL[a.source];
    const needsValue = !['exists', 'notExists'].includes(a.op);
    out.push({ label: `${where} ${OP_LABEL[a.op] || a.op}${needsValue ? ' ' + exp : ''}`.trim(), passed, actual: toText(actual).slice(0, 200) });
  }
  return out;
}

/** Pull values out of a response into variables (e.g. save a login token). */
export function extractVars(list: SetVar[] | undefined, res: ResponseData): { name: string; value: string }[] {
  const out: { name: string; value: string }[] = [];
  if (!list || !list.length) return out;
  const json = parseJson(res);
  for (const s of list) {
    if (!isEnabled(s) || !s.variable) continue;
    let v: unknown;
    switch (s.source) {
      case 'json': v = jsonQuery(json, s.path || ''); break;
      case 'header': v = header(res, s.path || ''); break;
      case 'body': v = res.bodyEncoding === 'utf8' ? res.body : undefined; break;
      case 'status': v = res.status; break;
    }
    if (v === undefined) continue;
    out.push({ name: s.variable.replace(/^\{\{|\}\}$/g, '').trim(), value: typeof v === 'string' ? v : JSON.stringify(v) });
  }
  return out;
}
