import { KV, RequestDef, newRequest } from '../model';
import { PreparedRequest } from '../http';

/** Split a shell command line into words (handles '...', "...", $'...', backslash escapes and line continuations). */
export function shellSplit(input: string): string[] {
  const s = input.replace(/\\\r?\n/g, ' ').replace(/\^\r?\n/g, ' ');
  const out: string[] = [];
  let cur = '';
  let has = false;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { if (has) { out.push(cur); cur = ''; has = false; } i++; continue; }
    has = true;
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      cur += s.slice(i + 1, end === -1 ? s.length : end);
      i = end === -1 ? s.length : end + 1;
    } else if (c === '$' && s[i + 1] === "'") {
      i += 2;
      while (i < s.length && s[i] !== "'") {
        if (s[i] === '\\' && i + 1 < s.length) {
          const n = s[i + 1];
          cur += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '\r' : n;
          i += 2;
        } else cur += s[i++];
      }
      i++;
    } else if (c === '"') {
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) { cur += s[i + 1]; i += 2; }
        else cur += s[i++];
      }
      i++;
    } else if (c === '\\' && i + 1 < s.length) {
      cur += s[i + 1]; i += 2;
    } else { cur += c; i++; }
  }
  if (has) out.push(cur);
  return out;
}

export function looksLikeCurl(text: string): boolean {
  return /^\s*curl(\.exe)?\s/i.test(text);
}

export function parseCurl(cmd: string): RequestDef {
  const words = shellSplit(cmd.trim());
  if (!words.length || !/^curl(\.exe)?$/i.test(words[0])) throw new Error('This does not look like a cURL command.');
  let method: string | undefined;
  let url = '';
  const headers: KV[] = [];
  const data: string[] = [];
  const urlencoded: string[] = [];
  const form: { name: string; value: string; file: boolean }[] = [];
  let user: string | undefined;
  let getMode = false;
  let head = false;

  const takesValue = new Set(['-X', '--request', '-H', '--header', '-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode', '-F', '--form', '--form-string', '-u', '--user', '--url', '-A', '--user-agent', '-b', '--cookie', '-e', '--referer', '-o', '--output', '-m', '--max-time', '--connect-timeout', '-x', '--proxy', '-w', '--write-out', '--retry', '-c', '--cookie-jar', '--cert', '--key', '--cacert', '-T', '--upload-file', '--json']);

  for (let i = 1; i < words.length; i++) {
    let w = words[i];
    let val: string | undefined;
    if (w.startsWith('--') && w.includes('=')) { const eq = w.indexOf('='); val = w.slice(eq + 1); w = w.slice(0, eq); }
    else if (/^-[a-zA-Z]./.test(w) && takesValue.has(w.slice(0, 2))) { val = w.slice(2); w = w.slice(0, 2); }
    const next = () => (val !== undefined ? val : words[++i] ?? '');
    switch (w) {
      case '-X': case '--request': method = next().toUpperCase(); break;
      case '-H': case '--header': {
        const h = next(); const c = h.indexOf(':');
        if (c > 0) headers.push({ name: h.slice(0, c).trim(), value: h.slice(c + 1).trim() });
        break;
      }
      case '-d': case '--data': case '--data-raw': case '--data-binary': case '--data-ascii': data.push(next()); break;
      case '--json': data.push(next()); headers.push({ name: 'Content-Type', value: 'application/json' }); break;
      case '--data-urlencode': urlencoded.push(next()); break;
      case '-F': case '--form': case '--form-string': {
        const f = next(); const eq = f.indexOf('=');
        if (eq > 0) {
          const v = f.slice(eq + 1);
          const isFile = w !== '--form-string' && v.startsWith('@');
          form.push({ name: f.slice(0, eq), value: isFile ? v.slice(1).replace(/;type=.*$/, '') : v, file: isFile });
        }
        break;
      }
      case '-u': case '--user': user = next(); break;
      case '--url': url = next(); break;
      case '-A': case '--user-agent': headers.push({ name: 'User-Agent', value: next() }); break;
      case '-b': case '--cookie': headers.push({ name: 'Cookie', value: next() }); break;
      case '-e': case '--referer': headers.push({ name: 'Referer', value: next() }); break;
      case '-G': case '--get': getMode = true; break;
      case '-I': case '--head': head = true; break;
      default:
        if (takesValue.has(w)) { next(); break; }
        if (!w.startsWith('-') && !url) url = w;
    }
  }
  if (!url) throw new Error('No URL found in the cURL command.');

  const req = newRequest({ name: 'Imported from cURL' });
  req.headers = headers;

  const encoded = urlencoded.map((p) => {
    const eq = p.indexOf('=');
    if (eq < 0) return encodeURIComponent(p);
    return `${p.slice(0, eq)}=${encodeURIComponent(p.slice(eq + 1))}`;
  });
  const allData = [...data, ...encoded].join('&');

  if (getMode && allData) {
    url += (url.includes('?') ? '&' : '?') + allData;
  } else if (form.length) {
    req.body = { type: 'multipart', multipart: form.map((f) => ({ name: f.name, value: f.value, type: f.file ? 'file' : 'text' })) };
  } else if (allData) {
    const ct = headers.find((h) => h.name.toLowerCase() === 'content-type')?.value.toLowerCase() || '';
    const trimmed = allData.trim();
    if (ct.includes('json') || ((trimmed.startsWith('{') || trimmed.startsWith('[')) && !ct.includes('x-www-form-urlencoded'))) {
      let raw = allData;
      try { raw = JSON.stringify(JSON.parse(allData), null, 2); } catch { /* keep as typed */ }
      req.body = { type: 'json', raw };
    } else if (ct.includes('xml')) {
      req.body = { type: 'xml', raw: allData };
    } else if (!ct || ct.includes('x-www-form-urlencoded')) {
      const p = new URLSearchParams(allData);
      req.body = { type: 'form', form: [...p.entries()].map(([name, value]) => ({ name, value })) };
    } else {
      req.body = { type: 'text', raw: allData };
    }
    // the body type sets Content-Type itself
    req.headers = req.headers.filter((h) => !(h.name.toLowerCase() === 'content-type' && /json|x-www-form-urlencoded/.test(h.value.toLowerCase())));
  }

  if (user !== undefined) {
    const c = user.indexOf(':');
    req.auth = { type: 'basic', basic: { username: c >= 0 ? user.slice(0, c) : user, password: c >= 0 ? user.slice(c + 1) : '' } };
  } else {
    const authIdx = req.headers.findIndex((h) => h.name.toLowerCase() === 'authorization' && /^bearer\s+/i.test(h.value));
    if (authIdx >= 0) {
      req.auth = { type: 'bearer', bearer: { token: req.headers[authIdx].value.replace(/^bearer\s+/i, '') } };
      req.headers.splice(authIdx, 1);
    } else req.auth = { type: 'none' };
  }

  req.method = method || (head ? 'HEAD' : (req.body.type !== 'none' ? 'POST' : 'GET'));
  req.url = url;
  req.params = paramsFromUrl(url);
  try { req.name = `${req.method} ${new URL(/^https?:\/\//.test(url) ? url : 'http://' + url).pathname}`; } catch { /* keep default */ }
  return req;
}

export function paramsFromUrl(url: string): KV[] {
  const q = url.indexOf('?');
  if (q < 0) return [];
  const query = url.slice(q + 1).split('#')[0];
  if (!query) return [];
  return query.split('&').filter(Boolean).map((pair) => {
    const eq = pair.indexOf('=');
    // kept exactly as written in the URL, so editing the table and the URL stay in sync
    return eq < 0 ? { name: pair, value: '' } : { name: pair.slice(0, eq), value: pair.slice(eq + 1) };
  });
}

function shQuote(s: string): string {
  if (/^[A-Za-z0-9_\-./:=@%+,]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, `'\\''`) + "'";
}

/** Generate a cURL command from a prepared (variables resolved) request. */
export function toCurl(p: PreparedRequest, multipartNote = false): string {
  const parts = ['curl'];
  if (p.method !== 'GET' || (p.body && p.body.length)) parts.push('-X', p.method);
  parts.push(shQuote(p.url));
  for (const [k, v] of p.headers) {
    if (/^content-length$/i.test(k)) continue;
    parts.push('-H', shQuote(`${k}: ${v}`));
  }
  if (p.body && p.body.length) {
    const text = p.body.toString('utf8');
    if (multipartNote) parts.push('--data-binary', shQuote(text));
    else parts.push('--data-raw', shQuote(text));
  }
  return parts.join(' \\\n  ');
}
