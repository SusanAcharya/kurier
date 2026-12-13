import { randomUUID } from 'crypto';
import { KV, isEnabled } from './model';

export type VarMap = Map<string, string>;

/** Later layers win: global < collection < environment. */
export function buildVarMap(...layers: (KV[] | undefined)[]): VarMap {
  const m: VarMap = new Map();
  for (const layer of layers) {
    for (const kv of layer || []) {
      if (kv && kv.name && isEnabled(kv)) m.set(kv.name.trim(), kv.value ?? '');
    }
  }
  return m;
}

const FIRST = ['Ana', 'Bikash', 'Chen', 'Diego', 'Ema', 'Farah', 'Gita', 'Hugo', 'Ines', 'Jonas'];
const LAST = ['Acharya', 'Nowak', 'Silva', 'Kim', 'Okafor', 'Rossi', 'Larsen', 'Patel', 'Moreau', 'Tanaka'];

function pick<T>(a: T[]): T { return a[Math.floor(Math.random() * a.length)]; }

/** Dynamic variables. Supports {{$guid}} (Postman/REST Client style) and {{#guid}} (Thunder Client style). */
export function dynamicValue(name: string): string | undefined {
  const n = name.replace(/^[$#]/, '');
  const [fn, ...args] = n.split(/\s+/);
  switch (fn) {
    case 'guid': case 'uuid': case 'randomUUID': return randomUUID();
    case 'timestamp': return String(Math.floor(Date.now() / 1000));
    case 'isoTimestamp': case 'isoDate': case 'date': return new Date().toISOString();
    case 'unixMs': case 'timestampMs': return String(Date.now());
    case 'randomInt': {
      const min = args[0] !== undefined ? Number(args[0]) : 0;
      const max = args[1] !== undefined ? Number(args[1]) : 1000;
      return String(Math.floor(min + Math.random() * (max - min)));
    }
    case 'randomEmail': case 'email': return `user${Math.floor(Math.random() * 100000)}@example.com`;
    case 'randomFirstName': return pick(FIRST);
    case 'randomLastName': return pick(LAST);
    case 'randomFullName': case 'name': return `${pick(FIRST)} ${pick(LAST)}`;
    case 'randomBoolean': case 'bool': return String(Math.random() < 0.5);
    case 'randomString': case 'string': {
      const len = args[0] ? Number(args[0]) : 10;
      let s = '';
      while (s.length < len) s += Math.random().toString(36).slice(2);
      return s.slice(0, len);
    }
    default: return undefined;
  }
}

const VAR_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;

/** Replace {{name}} using the map. Unknown names are left as they are. Resolves nested references. */
export function resolve(text: string, vars: VarMap, depth = 0): string {
  if (!text || text.indexOf('{{') === -1) return text;
  const out = text.replace(VAR_RE, (whole, name: string) => {
    if (name.startsWith('$') || name.startsWith('#')) {
      const d = dynamicValue(name);
      return d === undefined ? whole : d;
    }
    if (name.startsWith('process.env.')) {
      const v = process.env[name.slice('process.env.'.length)];
      return v === undefined ? whole : v;
    }
    const v = vars.get(name);
    return v === undefined ? whole : v;
  });
  if (out !== text && depth < 5 && out.indexOf('{{') !== -1) return resolve(out, vars, depth + 1);
  return out;
}

/** Names used in text that have no value. Used to warn the user before sending. */
export function unresolved(text: string): string[] {
  const names: string[] = [];
  let m: RegExpExecArray | null;
  const re = new RegExp(VAR_RE.source, 'g');
  while ((m = re.exec(text))) names.push(m[1]);
  return names;
}
