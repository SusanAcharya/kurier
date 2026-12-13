import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseCurl, shellSplit, toCurl, looksLikeCurl } from '../../src/importers/curl';
import { buildVarMap, resolve, unresolved } from '../../src/vars';
import { jsonQuery, runAssertions, extractVars } from '../../src/tests';
import { prepare, normalizeUrl, effectiveAuth } from '../../src/http';
import { Store, slug } from '../../src/store';
import { newRequest, newCollection, Folder, ResponseData, normalizeCollection } from '../../src/model';

// ---------- cURL ----------
test('shellSplit handles quotes, escapes and line continuations', () => {
  assert.deepEqual(shellSplit(`curl -H 'A: b c' "x\\"y" \\\n --data $'a\\nb'`), ['curl', '-H', 'A: b c', 'x"y', '--data', 'a\nb']);
});

test('parseCurl: JSON POST with bearer header', () => {
  const r = parseCurl(`curl 'https://api.example.com/users?page=2' -H 'Authorization: Bearer abc' -H 'Content-Type: application/json' --data-raw '{"name":"Ann"}'`);
  assert.equal(r.method, 'POST');
  assert.equal(r.url, 'https://api.example.com/users?page=2');
  assert.deepEqual(r.params, [{ name: 'page', value: '2' }]);
  assert.deepEqual(r.auth, { type: 'bearer', bearer: { token: 'abc' } });
  assert.deepEqual(r.headers, []);
  assert.deepEqual(r.body, { type: 'json', raw: '{\n  "name": "Ann"\n}' });
  assert.equal(r.name, 'POST /users');
});

test('parseCurl: form, multipart, basic auth, -G, -I, -X', () => {
  assert.deepEqual(parseCurl('curl -d a=1 -d b=2 https://x.example.com').body, { type: 'form', form: [{ name: 'a', value: '1' }, { name: 'b', value: '2' }] });
  const mp = parseCurl('curl -F name=x -F file=@/tmp/a.png;type=image/png https://x.example.com');
  assert.deepEqual(mp.body, { type: 'multipart', multipart: [{ name: 'name', value: 'x', type: 'text' }, { name: 'file', value: '/tmp/a.png', type: 'file' }] });
  assert.deepEqual(parseCurl('curl -u me:pw https://x.example.com').auth, { type: 'basic', basic: { username: 'me', password: 'pw' } });
  const g = parseCurl('curl -G -d q=1 https://x.example.com/s');
  assert.equal(g.method, 'GET');
  assert.equal(g.url, 'https://x.example.com/s?q=1');
  assert.equal(parseCurl('curl -I https://x.example.com').method, 'HEAD');
  assert.equal(parseCurl('curl -XDELETE https://x.example.com/1').method, 'DELETE');
  assert.equal(parseCurl('curl --request=PATCH --url https://x.example.com/1 --json \'{"a":1}\'').method, 'PATCH');
  assert.ok(looksLikeCurl('  curl https://a'));
  assert.throws(() => parseCurl('wget https://x'));
});

test('toCurl round-trips through parseCurl', () => {
  const req = newRequest({ method: 'PUT', url: 'https://x.example.com/a?b=1', headers: [{ name: 'X-Test', value: "it's" }], body: { type: 'json', raw: '{"a":1}' } });
  const curl = toCurl(prepare(req, new Map()));
  const back = parseCurl(curl);
  assert.equal(back.method, 'PUT');
  assert.equal(back.url, 'https://x.example.com/a?b=1');
  assert.deepEqual(back.headers.find((h) => h.name === 'X-Test'), { name: 'X-Test', value: "it's" });
  assert.equal(JSON.parse(back.body.raw!).a, 1);
});

// ---------- variables ----------
test('variables: layering, nesting, dynamic, unknown left alone', () => {
  const vars = buildVarMap([{ name: 'host', value: 'global.example.com' }, { name: 'off', value: 'x', enabled: false }], [{ name: 'host', value: 'env.example.com' }, { name: 'url', value: 'https://{{host}}/v1' }]);
  assert.equal(resolve('{{url}}/users', vars), 'https://env.example.com/v1/users');
  assert.equal(resolve('{{ host }}', vars), 'env.example.com');
  assert.equal(resolve('{{off}}', vars), '{{off}}');
  assert.equal(resolve('{{nope}}', vars), '{{nope}}');
  assert.match(resolve('{{$guid}}', vars), /^[0-9a-f-]{36}$/);
  assert.match(resolve('{{#guid}}', vars), /^[0-9a-f-]{36}$/);
  assert.match(resolve('{{$timestamp}}', vars), /^\d{10}$/);
  const n = Number(resolve('{{$randomInt 5 6}}', vars));
  assert.equal(n, 5);
  process.env.KURIER_TEST_VAR = 'fromenv';
  assert.equal(resolve('{{process.env.KURIER_TEST_VAR}}', vars), 'fromenv');
  const loop = buildVarMap([{ name: 'a', value: '{{b}}' }, { name: 'b', value: '{{a}}' }]);
  assert.ok(resolve('{{a}}', loop).includes('{{')); // stops, no hang
  assert.deepEqual(unresolved('{{a}} and {{ b }}'), ['a', 'b']);
});

// ---------- assertions ----------
const res = (body: string, extra: Partial<ResponseData> = {}): ResponseData => ({ status: 201, statusText: 'Created', headers: [['content-type', 'application/json'], ['x-id', 'abc']], body, bodyEncoding: 'utf8', size: body.length, time: 42, url: 'https://x', redirects: 0, contentType: 'application/json', ...extra });

test('jsonQuery paths', () => {
  const j = { data: { items: [{ id: 1 }, { id: 2 }], 'a-b': 3 } };
  assert.equal(jsonQuery(j, 'json.data.items[1].id'), 2);
  assert.equal(jsonQuery(j, '$.data.items[-1].id'), 2);
  assert.equal(jsonQuery(j, 'data.items.length'), 2);
  assert.equal(jsonQuery(j, 'data["a-b"]'), 3);
  assert.equal(jsonQuery(j, 'data.nope.x'), undefined);
  assert.deepEqual(jsonQuery(j, 'json'), j);
});

test('runAssertions and extractVars', () => {
  const r = res(JSON.stringify({ token: 'T', list: [1, 2, 3], ok: true, name: 'Rex' }));
  const results = runAssertions([
    { source: 'status', op: 'eq', value: '201' },
    { source: 'status', op: 'lt', value: '300' },
    { source: 'time', op: 'lt', value: '1000' },
    { source: 'json', path: 'json.list', op: 'count', value: '3' },
    { source: 'json', path: 'json.ok', op: 'eq', value: 'true' },
    { source: 'json', path: 'json.list', op: 'type', value: 'array' },
    { source: 'json', path: 'json.missing', op: 'notExists' },
    { source: 'header', path: 'X-ID', op: 'eq', value: 'abc' },
    { source: 'contentType', op: 'contains', value: 'json' },
    { source: 'body', op: 'regex', value: 'R.x' },
    { source: 'status', op: 'eq', value: '200' },
    { source: 'status', op: 'eq', value: '500', enabled: false },
  ], r);
  assert.equal(results.length, 11);
  assert.deepEqual(results.map((x) => x.passed), [true, true, true, true, true, true, true, true, true, true, false]);
  assert.equal(results[10].actual, '201');
  assert.deepEqual(extractVars([{ source: 'json', path: 'json.token', variable: 'token' }, { source: 'header', path: 'x-id', variable: '{{rid}}' }, { source: 'json', path: 'json.nope', variable: 'x' }], r), [{ name: 'token', value: 'T' }, { name: 'rid', value: 'abc' }]);
});

// ---------- prepare ----------
test('prepare: url, headers, auth inheritance, bodies', () => {
  const col = newCollection('c');
  col.auth = { type: 'bearer', bearer: { token: '{{t}}' } };
  col.headers = [{ name: 'X-Team', value: 'a' }, { name: 'Accept', value: 'text/plain' }];
  const folder: Folder = { type: 'folder', id: 'f', name: 'f', headers: [{ name: 'X-Folder', value: '1' }], items: [] };
  const vars = buildVarMap([{ name: 't', value: 'secret' }, { name: 'host', value: 'localhost:9' }]);
  const req = newRequest({ method: 'post', url: '{{host}}/a b?q=1', headers: [{ name: 'accept', value: 'application/json' }, { name: 'X-Off', value: '1', enabled: false }], body: { type: 'json', raw: '{"t":"{{t}}"}' } });
  const p = prepare(req, vars, [folder], col);
  assert.equal(p.method, 'POST');
  assert.equal(p.url, 'http://localhost:9/a%20b?q=1');
  assert.deepEqual(p.headers, [['X-Team', 'a'], ['X-Folder', '1'], ['accept', 'application/json'], ['Authorization', 'Bearer secret'], ['Content-Type', 'application/json']]);
  assert.equal(p.body!.toString(), '{"t":"secret"}');

  folder.auth = { type: 'none' };
  assert.deepEqual(effectiveAuth(req, [folder], col), { type: 'none' });
  assert.equal(normalizeUrl('example.com/x'), 'https://example.com/x');
  assert.throws(() => normalizeUrl('ftp://x'));

  const form = prepare(newRequest({ url: 'https://x', body: { type: 'form', form: [{ name: 'a', value: '1 2' }, { name: 'b', value: '&' }] } }), vars);
  assert.equal(form.body!.toString(), 'a=1+2&b=%26');
  const key = prepare(newRequest({ url: 'https://x/p', auth: { type: 'apikey', apikey: { key: 'k', value: '{{t}}', in: 'query' } } }), vars);
  assert.equal(key.url, 'https://x/p?k=secret');
  const basic = prepare(newRequest({ url: 'https://x', auth: { type: 'basic', basic: { username: 'a', password: 'b' } } }), vars);
  assert.deepEqual(basic.headers, [['Authorization', 'Basic ' + Buffer.from('a:b').toString('base64')]]);
  const gql = prepare(newRequest({ url: 'https://x', body: { type: 'graphql', graphql: { query: '{ a }', variables: '{"x":1}' } } }), vars);
  assert.deepEqual(JSON.parse(gql.body!.toString()), { query: '{ a }', variables: { x: 1 } });
  assert.throws(() => prepare(newRequest({ url: 'https://x', body: { type: 'graphql', graphql: { query: '{ a }', variables: '{bad' } } }), vars), /GraphQL variables/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kurier-mp-'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
  const mp = prepare(newRequest({ url: 'https://x', body: { type: 'multipart', multipart: [{ name: 'n', value: 'v' }, { name: 'f', value: 'a.txt', type: 'file' }] } }), vars, [], undefined, dir);
  const ct = mp.headers.find(([k]) => k === 'Content-Type')![1];
  assert.match(ct, /^multipart\/form-data; boundary=/);
  const text = mp.body!.toString();
  assert.ok(text.includes('name="n"\r\n\r\nv\r\n'));
  assert.ok(text.includes('filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n'));
});

// ---------- store ----------
test('store: save, reload, rename, local private variables, gitignore, history', () => {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kurier-store-')), '.kurier');
  const s = new Store(root, { historyLimit: 3, historyInGit: false });
  s.load();
  const col = newCollection('My API');
  col.items.push(newRequest({ name: 'one', url: 'https://x' }));
  s.saveCollection(col);
  assert.ok(fs.existsSync(path.join(root, 'collections', 'my-api.json')));
  assert.equal(slug('My API / v2!'), 'my-api-v2');
  const gi = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
  assert.ok(gi.includes('*.local.json') && gi.includes('history.json'));

  s.saveEnvironment({ kurier: 1, name: 'dev', variables: [{ name: 'host', value: 'a' }] });
  s.saveLocalVariables('dev', [{ name: 'token', value: 'secret' }]);
  s.setVariable('dev', 'token', 'secret2');
  s.setVariable('dev', 'newvar', 'n');

  const s2 = new Store(root, { historyLimit: 3, historyInGit: false });
  s2.load();
  assert.equal(s2.collections.length, 1);
  assert.equal(s2.collections[0].items[0].name, 'one');
  const vars = Object.fromEntries(s2.envVariables('dev').map((v) => [v.name, v.value]));
  assert.deepEqual(vars, { host: 'a', token: 'secret2', newvar: 'n' });
  const shared = JSON.parse(fs.readFileSync(path.join(root, 'environments', 'dev.json'), 'utf8'));
  assert.ok(!JSON.stringify(shared).includes('secret'), 'private value leaked into the shared file');

  s2.saveEnvironment({ kurier: 1, name: 'development', variables: s2.environments[0].variables }, 'dev');
  assert.ok(fs.existsSync(path.join(root, 'environments', 'development.local.json')));
  assert.ok(!fs.existsSync(path.join(root, 'environments', 'dev.json')));

  s2.renameCollection(s2.collections[0], 'Renamed');
  assert.ok(fs.existsSync(path.join(root, 'collections', 'renamed.json')));
  assert.ok(!fs.existsSync(path.join(root, 'collections', 'my-api.json')));

  for (let i = 0; i < 5; i++) s2.addHistory({ id: String(i), at: new Date().toISOString(), request: newRequest({ url: 'https://h/' + i }) });
  const s3 = new Store(root, { historyLimit: 3, historyInGit: false });
  s3.load();
  assert.equal(s3.history.length, 3);
  assert.equal(s3.history[0].request.url, 'https://h/4');

  // a hand-edited, partial collection file still loads
  fs.writeFileSync(path.join(root, 'collections', 'hand.json'), JSON.stringify({ name: 'Hand', items: [{ url: 'https://x' }, { type: 'folder', name: 'F' }] }));
  s3.load();
  const hand = s3.collections.find((c) => c.name === 'Hand')!;
  assert.equal(hand.items.length, 2);
  assert.equal(normalizeCollection({}).name, 'Collection');
});
