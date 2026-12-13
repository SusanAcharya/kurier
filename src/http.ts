import * as http from 'http';
import * as https from 'https';
import * as zlib from 'zlib';
import * as fs from 'fs';
import * as path from 'path';
import { Auth, Collection, Folder, KV, RequestDef, ResponseData, isEnabled } from './model';
import { VarMap, resolve } from './vars';

export interface PreparedRequest {
  method: string;
  url: string;
  headers: [string, string][];
  body?: Buffer;
}

export interface SendOptions {
  timeout: number;
  followRedirects: boolean;
  strictSSL: boolean;
  signal?: AbortSignal;
  cookieJar?: CookieJar;
  userAgent?: string;
}

/** Effective auth: request -> parent folders (nearest first) -> collection. */
export function effectiveAuth(req: RequestDef, parents: Folder[], col?: Collection): Auth {
  if (req.auth && req.auth.type !== 'inherit') return req.auth;
  for (let i = parents.length - 1; i >= 0; i--) {
    const a = parents[i].auth;
    if (a && a.type !== 'inherit') return a;
  }
  if (col?.auth && col.auth.type !== 'inherit') return col.auth;
  return { type: 'none' };
}

function hasHeader(headers: [string, string][], name: string): boolean {
  const n = name.toLowerCase();
  return headers.some(([k]) => k.toLowerCase() === n);
}

export function normalizeUrl(raw: string): string {
  let u = raw.trim();
  if (!u) throw new Error('Enter a URL first.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    u = (/^(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(u) ? 'http://' : 'https://') + u;
  }
  const parsed = new URL(u);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`Unsupported protocol ${parsed.protocol}`);
  return parsed.toString();
}

export function prepare(req: RequestDef, vars: VarMap, parents: Folder[] = [], col?: Collection, baseDir?: string): PreparedRequest {
  const r = (s: string | undefined) => resolve(s ?? '', vars);
  let url = normalizeUrl(r(req.url));

  const headers: [string, string][] = [];
  const addHeaders = (list?: KV[]) => {
    for (const h of list || []) {
      if (!isEnabled(h) || !h.name?.trim()) continue;
      const name = r(h.name).trim();
      // request-level headers override inherited ones with the same name
      for (let i = headers.length - 1; i >= 0; i--) if (headers[i][0].toLowerCase() === name.toLowerCase()) headers.splice(i, 1);
      headers.push([name, r(h.value)]);
    }
  };
  addHeaders(col?.headers);
  for (const f of parents) addHeaders(f.headers);
  addHeaders(req.headers);

  const auth = effectiveAuth(req, parents, col);
  if (auth.type === 'basic' && auth.basic) {
    const token = Buffer.from(`${r(auth.basic.username)}:${r(auth.basic.password)}`).toString('base64');
    if (!hasHeader(headers, 'authorization')) headers.push(['Authorization', `Basic ${token}`]);
  } else if (auth.type === 'bearer' && auth.bearer) {
    const prefix = auth.bearer.prefix === undefined || auth.bearer.prefix === '' ? 'Bearer' : r(auth.bearer.prefix);
    if (!hasHeader(headers, 'authorization')) headers.push(['Authorization', `${prefix} ${r(auth.bearer.token)}`.trim()]);
  } else if (auth.type === 'apikey' && auth.apikey && auth.apikey.key) {
    if (auth.apikey.in === 'query') {
      const u = new URL(url);
      u.searchParams.append(r(auth.apikey.key), r(auth.apikey.value));
      url = u.toString();
    } else if (!hasHeader(headers, auth.apikey.key)) {
      headers.push([r(auth.apikey.key), r(auth.apikey.value)]);
    }
  }

  let body: Buffer | undefined;
  const setType = (t: string) => { if (!hasHeader(headers, 'content-type')) headers.push(['Content-Type', t]); };
  const b = req.body || { type: 'none' };
  switch (b.type) {
    case 'json': body = Buffer.from(r(b.raw)); setType('application/json'); break;
    case 'text': body = Buffer.from(r(b.raw)); setType('text/plain'); break;
    case 'xml': body = Buffer.from(r(b.raw)); setType('application/xml'); break;
    case 'form': {
      const p = new URLSearchParams();
      for (const kv of b.form || []) if (isEnabled(kv) && kv.name) p.append(r(kv.name), r(kv.value));
      body = Buffer.from(p.toString());
      setType('application/x-www-form-urlencoded');
      break;
    }
    case 'multipart': {
      const boundary = '----KurierBoundary' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      const parts: Buffer[] = [];
      for (const f of b.multipart || []) {
        if (!isEnabled(f) || !f.name) continue;
        const name = r(f.name).replace(/"/g, '%22');
        if (f.type === 'file') {
          const filePath = resolvePath(r(f.value), baseDir);
          const data = fs.readFileSync(filePath);
          parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${path.basename(filePath).replace(/"/g, '%22')}"\r\nContent-Type: ${guessMime(filePath)}\r\n\r\n`));
          parts.push(data, Buffer.from('\r\n'));
        } else {
          parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${r(f.value)}\r\n`));
        }
      }
      parts.push(Buffer.from(`--${boundary}--\r\n`));
      body = Buffer.concat(parts);
      // multipart needs our boundary, so replace any content-type the user typed
      for (let i = headers.length - 1; i >= 0; i--) if (headers[i][0].toLowerCase() === 'content-type') headers.splice(i, 1);
      headers.push(['Content-Type', `multipart/form-data; boundary=${boundary}`]);
      break;
    }
    case 'graphql': {
      let variables: unknown = undefined;
      const vtext = r(b.graphql?.variables || '').trim();
      if (vtext) {
        try { variables = JSON.parse(vtext); } catch { throw new Error('GraphQL variables are not valid JSON.'); }
      }
      body = Buffer.from(JSON.stringify({ query: r(b.graphql?.query || ''), ...(variables !== undefined ? { variables } : {}) }));
      setType('application/json');
      break;
    }
    case 'binary': {
      if (b.file) {
        const filePath = resolvePath(r(b.file), baseDir);
        body = fs.readFileSync(filePath);
        setType(guessMime(filePath));
      }
      break;
    }
  }
  return { method: (req.method || 'GET').toUpperCase(), url, headers, body };
}

function resolvePath(p: string, baseDir?: string): string {
  if (!p) throw new Error('A file field has no file selected.');
  if (path.isAbsolute(p) || !baseDir) return p;
  return path.join(baseDir, p);
}

const MIME: Record<string, string> = {
  '.json': 'application/json', '.txt': 'text/plain', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.pdf': 'application/pdf', '.csv': 'text/csv', '.xml': 'application/xml', '.zip': 'application/zip',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.html': 'text/html', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg',
};
export function guessMime(p: string): string { return MIME[path.extname(p).toLowerCase()] || 'application/octet-stream'; }

/** Small in-memory cookie jar, one per editor session. */
export class CookieJar {
  private cookies = new Map<string, Map<string, { value: string; path: string; expires?: number }>>();

  store(url: string, setCookie: string[] | string | undefined): void {
    if (!setCookie) return;
    const host = new URL(url).hostname;
    for (const line of Array.isArray(setCookie) ? setCookie : [setCookie]) {
      const [pair, ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      let domain = host; let cpath = '/'; let expires: number | undefined;
      for (const a of attrs) {
        const [k, v = ''] = a.split('=');
        const key = k.trim().toLowerCase();
        if (key === 'domain' && v.trim()) domain = v.trim().replace(/^\./, '').toLowerCase();
        else if (key === 'path' && v.trim()) cpath = v.trim();
        else if (key === 'max-age') expires = Date.now() + Number(v) * 1000;
        else if (key === 'expires' && expires === undefined) { const t = Date.parse(v); if (!isNaN(t)) expires = t; }
      }
      if (!this.cookies.has(domain)) this.cookies.set(domain, new Map());
      const jar = this.cookies.get(domain)!;
      if (expires !== undefined && expires <= Date.now()) jar.delete(name);
      else jar.set(name, { value, path: cpath, expires });
    }
  }

  header(url: string): string | undefined {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const out: string[] = [];
    for (const [domain, jar] of this.cookies) {
      if (host !== domain && !host.endsWith('.' + domain)) continue;
      for (const [name, c] of jar) {
        if (c.expires !== undefined && c.expires <= Date.now()) { jar.delete(name); continue; }
        if (!u.pathname.startsWith(c.path)) continue;
        out.push(`${name}=${c.value}`);
      }
    }
    return out.length ? out.join('; ') : undefined;
  }

  clear(): void { this.cookies.clear(); }
}

const MAX_BODY = 50 * 1024 * 1024;

function isTextual(contentType: string, buf: Buffer): boolean {
  const ct = contentType.toLowerCase();
  if (/json|text|xml|javascript|html|csv|yaml|graphql|x-www-form-urlencoded/.test(ct)) return true;
  if (/image|audio|video|pdf|zip|octet-stream|font|protobuf|gzip/.test(ct)) return false;
  // unknown: sniff for NUL bytes
  const n = Math.min(buf.length, 1024);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return false;
  return true;
}

function decompress(buf: Buffer, encoding: string | undefined): Buffer {
  const enc = (encoding || '').toLowerCase().trim();
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
    if (enc === 'deflate') { try { return zlib.inflateSync(buf); } catch { return zlib.inflateRawSync(buf); } }
    if (enc === 'br') return zlib.brotliDecompressSync(buf);
  } catch { /* fall through: show raw */ }
  return buf;
}

export function send(prep: PreparedRequest, opts: SendOptions): Promise<ResponseData> {
  const started = Date.now();
  let redirects = 0;

  const once = (method: string, url: string, headers: [string, string][], body?: Buffer): Promise<ResponseData> =>
    new Promise((resolvePromise, reject) => {
      const u = new URL(url);
      const lib = u.protocol === 'https:' ? https : http;
      const outHeaders: Record<string, string | string[]> = {};
      for (const [k, v] of headers) {
        const existing = outHeaders[k];
        if (existing === undefined) outHeaders[k] = v;
        else outHeaders[k] = Array.isArray(existing) ? [...existing, v] : [existing, v];
      }
      const lower = new Set(headers.map(([k]) => k.toLowerCase()));
      if (!lower.has('user-agent')) outHeaders['User-Agent'] = opts.userAgent || 'Kurier (https://github.com/SusanAcharya/kurier)';
      if (!lower.has('accept')) outHeaders['Accept'] = '*/*';
      if (!lower.has('accept-encoding')) outHeaders['Accept-Encoding'] = 'gzip, deflate, br';
      if (body && !lower.has('content-length')) outHeaders['Content-Length'] = String(body.length);
      if (opts.cookieJar && !lower.has('cookie')) {
        const c = opts.cookieJar.header(url);
        if (c) outHeaders['Cookie'] = c;
      }

      const req = lib.request(
        {
          method,
          hostname: u.hostname.replace(/^\[|\]$/g, ''),
          port: u.port || undefined,
          path: u.pathname + u.search,
          headers: outHeaders,
          ...(u.protocol === 'https:' ? { rejectUnauthorized: opts.strictSSL } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (c: Buffer) => {
            total += c.length;
            if (total <= MAX_BODY) chunks.push(c);
          });
          res.on('error', reject);
          res.on('end', () => {
            if (opts.cookieJar) opts.cookieJar.store(url, res.headers['set-cookie']);
            const status = res.statusCode || 0;
            const loc = res.headers.location;
            if (opts.followRedirects && loc && [301, 302, 303, 307, 308].includes(status) && redirects < 10) {
              redirects++;
              const next = new URL(loc, url).toString();
              const keep = status === 307 || status === 308;
              const nextMethod = keep ? method : method === 'HEAD' ? 'HEAD' : 'GET';
              let nextHeaders = keep ? headers : headers.filter(([k]) => !/^content-(type|length)$/i.test(k));
              if (new URL(next).host !== u.host) nextHeaders = nextHeaders.filter(([k]) => !/^(authorization|cookie)$/i.test(k));
              once(nextMethod, next, nextHeaders, keep ? body : undefined).then(resolvePromise, reject);
              return;
            }
            const raw = Buffer.concat(chunks);
            const data = decompress(raw, res.headers['content-encoding'] as string | undefined);
            const contentType = String(res.headers['content-type'] || '');
            const text = isTextual(contentType, data);
            const hdrs: [string, string][] = [];
            for (let i = 0; i < res.rawHeaders.length; i += 2) hdrs.push([res.rawHeaders[i], res.rawHeaders[i + 1]]);
            resolvePromise({
              status,
              statusText: res.statusMessage || '',
              headers: hdrs,
              body: text ? data.toString('utf8') : data.toString('base64'),
              bodyEncoding: text ? 'utf8' : 'base64',
              size: total,
              time: Date.now() - started,
              url,
              redirects,
              contentType,
            });
          });
        },
      );
      if (opts.timeout > 0) {
        req.setTimeout(opts.timeout, () => req.destroy(new Error(`Request timed out after ${opts.timeout} ms`)));
      }
      const onAbort = () => req.destroy(new Error('Request cancelled'));
      if (opts.signal) {
        if (opts.signal.aborted) { onAbort(); }
        else opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      req.on('error', (e: NodeJS.ErrnoException) => reject(friendlyError(e, url)));
      if (body && body.length) req.write(body); // GET with a body is allowed: some APIs (e.g. Elasticsearch) need it
      req.end();
    });

  return once(prep.method, prep.url, prep.headers, prep.body);
}

function friendlyError(e: NodeJS.ErrnoException, url: string): Error {
  const host = (() => { try { return new URL(url).host; } catch { return url; } })();
  switch (e.code) {
    case 'ECONNREFUSED': return new Error(`Connection refused by ${host}. Is the server running?`);
    case 'ENOTFOUND': return new Error(`Could not find ${host}. Check the URL or your network.`);
    case 'ETIMEDOUT': return new Error(`Connection to ${host} timed out.`);
    case 'ECONNRESET': return new Error(`${host} closed the connection.`);
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'CERT_HAS_EXPIRED':
      return new Error(`TLS certificate problem (${e.code}). For local servers you can turn off "Kurier: Strict SSL" in settings.`);
    default: return e;
  }
}
