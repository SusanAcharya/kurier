import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'http';
import * as zlib from 'zlib';
import { AddressInfo } from 'net';
import { send, prepare, CookieJar, SendOptions } from '../../src/http';
import { newRequest } from '../../src/model';

let server: http.Server;
let base = '';
const opts: SendOptions = { timeout: 3000, followRedirects: true, strictSSL: true };

before(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://x');
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      switch (u.pathname) {
        case '/echo':
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ method: req.method, headers: req.headers, body, query: u.search }));
          break;
        case '/gzip':
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Content-Encoding', 'gzip');
          res.end(zlib.gzipSync(JSON.stringify({ zipped: true })));
          break;
        case '/br':
          res.setHeader('Content-Type', 'text/plain');
          res.setHeader('Content-Encoding', 'br');
          res.end(zlib.brotliCompressSync('brotli ok'));
          break;
        case '/redirect':
          res.statusCode = Number(u.searchParams.get('code') || 302);
          res.setHeader('Location', '/echo');
          res.end();
          break;
        case '/loop':
          res.statusCode = 302;
          res.setHeader('Location', '/loop');
          res.end();
          break;
        case '/slow':
          setTimeout(() => res.end('late'), 2000);
          break;
        case '/png':
          res.setHeader('Content-Type', 'image/png');
          res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
          break;
        case '/login':
          res.setHeader('Set-Cookie', ['sid=abc123; Path=/; HttpOnly', 'theme=dark']);
          res.end('ok');
          break;
        case '/status':
          res.statusCode = 418;
          res.statusMessage = "I'm a teapot";
          res.end('');
          break;
        default:
          res.statusCode = 404;
          res.end('not found');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => { server.closeAllConnections?.(); server.close(); });

const go = (r: Parameters<typeof newRequest>[0], o: Partial<SendOptions> = {}) => send(prepare(newRequest(r), new Map()), { ...opts, ...o });

test('sends method, headers, body and query', async () => {
  const res = await go({ method: 'POST', url: `${base}/echo?a=1&b=two%20words`, headers: [{ name: 'X-Test', value: 'yes' }], body: { type: 'json', raw: '{"x":1}' } });
  assert.equal(res.status, 200);
  const j = JSON.parse(res.body);
  assert.equal(j.method, 'POST');
  assert.equal(j.headers['x-test'], 'yes');
  assert.equal(j.headers['content-type'], 'application/json');
  assert.equal(j.headers['content-length'], '7');
  assert.match(j.headers['user-agent'], /^Kurier/);
  assert.equal(j.body, '{"x":1}');
  assert.equal(j.query, '?a=1&b=two%20words');
  assert.equal(res.bodyEncoding, 'utf8');
  assert.ok(res.time >= 0);
  assert.ok(res.headers.some(([k]) => k.toLowerCase() === 'content-type'));
});

test('decompresses gzip and brotli', async () => {
  assert.deepEqual(JSON.parse((await go({ url: `${base}/gzip` })).body), { zipped: true });
  assert.equal((await go({ url: `${base}/br` })).body, 'brotli ok');
});

test('follows redirects: 302 turns POST into GET, 307 keeps it, can be turned off, stops loops', async () => {
  const r302 = await go({ method: 'POST', url: `${base}/redirect?code=302`, body: { type: 'text', raw: 'hi' } });
  assert.equal(r302.redirects, 1);
  assert.equal(JSON.parse(r302.body).method, 'GET');
  const r307 = await go({ method: 'POST', url: `${base}/redirect?code=307`, body: { type: 'text', raw: 'hi' } });
  const j = JSON.parse(r307.body);
  assert.equal(j.method, 'POST');
  assert.equal(j.body, 'hi');
  const off = await go({ url: `${base}/redirect` }, { followRedirects: false });
  assert.equal(off.status, 302);
  const loop = await go({ url: `${base}/loop` });
  assert.equal(loop.status, 302);
  assert.equal(loop.redirects, 10);
});

test('binary bodies come back as base64', async () => {
  const res = await go({ url: `${base}/png` });
  assert.equal(res.bodyEncoding, 'base64');
  assert.deepEqual([...Buffer.from(res.body, 'base64')], [0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
});

test('cookie jar stores and sends cookies', async () => {
  const jar = new CookieJar();
  await go({ url: `${base}/login` }, { cookieJar: jar });
  const res = await go({ url: `${base}/echo` }, { cookieJar: jar });
  assert.equal(JSON.parse(res.body).headers.cookie, 'sid=abc123; theme=dark');
});

test('timeout, cancel, refused and status text', async () => {
  await assert.rejects(go({ url: `${base}/slow` }, { timeout: 200 }), /timed out after 200 ms/);
  const ac = new AbortController();
  const p = go({ url: `${base}/slow` }, { signal: ac.signal });
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(p, /cancelled/);
  await assert.rejects(go({ url: 'http://127.0.0.1:1/' }), /Connection refused/);
  const t = await go({ url: `${base}/status` });
  assert.equal(t.status, 418);
  assert.equal(t.statusText, "I'm a teapot");
});
