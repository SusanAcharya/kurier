import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importPostmanCollection, importPostmanEnvironment, isPostmanCollection, isPostmanEnvironment, exportPostman } from '../../src/importers/postman';
import { Folder, RequestDef, walk, Collection } from '../../src/model';

function requests(col: Collection): RequestDef[] { const out: RequestDef[] = []; walk(col.items, (i) => { if (i.type === 'request') out.push(i); }); return out; }

const v21 = {
  info: { _postman_id: 'x', name: 'Store', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
  auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}', type: 'string' }] },
  variable: [{ key: 'baseUrl', value: 'https://store.example.com' }],
  item: [
    {
      name: 'Auth',
      item: [
        {
          name: 'Login',
          event: [{ listen: 'test', script: { exec: ['pm.test("ok", function () { pm.response.to.have.status(200); });', 'var data = pm.response.json();', 'pm.environment.set("token", data.token);', 'pm.expect(pm.response.responseTime).to.be.below(500);'] } }],
          request: {
            method: 'POST',
            header: [{ key: 'Content-Type', value: 'application/json' }],
            body: { mode: 'raw', raw: '{"user":"{{user}}"}', options: { raw: { language: 'json' } } },
            url: { raw: '{{baseUrl}}/login', host: ['{{baseUrl}}'], path: ['login'] },
            auth: { type: 'noauth' },
          },
        },
      ],
    },
    {
      name: 'Get item',
      request: {
        method: 'GET',
        header: [{ key: 'X-Old', value: '1', disabled: true }],
        url: { raw: '{{baseUrl}}/items/:id?expand=true', host: ['{{baseUrl}}'], path: ['items', ':id'], query: [{ key: 'expand', value: 'true' }, { key: 'debug', value: '1', disabled: true }], variable: [{ key: 'id', value: '42' }] },
      },
    },
    { name: 'Upload', request: { method: 'POST', url: 'https://store.example.com/up', body: { mode: 'formdata', formdata: [{ key: 'name', value: 'a', type: 'text' }, { key: 'f', type: 'file', src: '/tmp/a.png' }] } } },
    { name: 'Form', request: { method: 'POST', url: 'https://store.example.com/f', body: { mode: 'urlencoded', urlencoded: [{ key: 'a', value: '1' }] } } },
    { name: 'Key', request: { method: 'GET', url: 'https://store.example.com/k', auth: { type: 'apikey', apikey: [{ key: 'key', value: 'api_key' }, { key: 'value', value: '{{k}}' }, { key: 'in', value: 'query' }] } } },
    { name: 'Pre', event: [{ listen: 'prerequest', script: { exec: ['pm.variables.set("x", 1)'] } }], request: { method: 'GET', url: 'https://store.example.com/p' } },
  ],
};

test('detects Postman files', () => {
  assert.ok(isPostmanCollection(v21));
  assert.ok(isPostmanEnvironment({ name: 'dev', values: [], _postman_variable_scope: 'environment' }));
  assert.ok(!isPostmanEnvironment(v21));
});

test('imports a v2.1 collection', () => {
  const rep = importPostmanCollection(v21);
  const col = rep.collections[0];
  assert.equal(rep.requests, 6);
  assert.equal(col.name, 'Store');
  assert.deepEqual(col.auth, { type: 'bearer', bearer: { token: '{{token}}' } });
  assert.deepEqual(col.variables, [{ name: 'baseUrl', value: 'https://store.example.com' }]);
  const folder = col.items[0] as Folder;
  assert.equal(folder.type, 'folder');
  const login = folder.items[0] as RequestDef;
  assert.equal(login.method, 'POST');
  assert.deepEqual(login.body, { type: 'json', raw: '{"user":"{{user}}"}' });
  assert.deepEqual(login.auth, { type: 'none' });
  assert.deepEqual(login.tests, [{ source: 'status', op: 'eq', value: '200' }, { source: 'time', op: 'lt', value: '500' }]);
  assert.deepEqual(login.setVars, [{ source: 'json', path: 'json.token', variable: 'token' }]);

  const r = requests(col);
  const get = r.find((x) => x.name === 'Get item')!;
  assert.equal(get.url, '{{baseUrl}}/items/42?expand=true');
  assert.deepEqual(get.params, [{ name: 'expand', value: 'true' }, { name: 'debug', value: '1', enabled: false }]);
  assert.deepEqual(get.headers, [{ name: 'X-Old', value: '1', enabled: false }]);
  assert.equal(get.auth.type, 'inherit');
  assert.deepEqual(r.find((x) => x.name === 'Upload')!.body, { type: 'multipart', multipart: [{ name: 'name', value: 'a', type: 'text' }, { name: 'f', value: '/tmp/a.png', type: 'file' }] });
  assert.deepEqual(r.find((x) => x.name === 'Form')!.body, { type: 'form', form: [{ name: 'a', value: '1' }] });
  assert.deepEqual(r.find((x) => x.name === 'Key')!.auth, { type: 'apikey', apikey: { key: 'api_key', value: '{{k}}', in: 'query' } });
  assert.ok(rep.notes.some((n) => n.includes('Pre')));
});

test('imports v2.0 auth objects and environments', () => {
  const rep = importPostmanCollection({ info: { name: 'Old', schema: 'https://schema.getpostman.com/json/collection/v2.0.0/collection.json' }, auth: { type: 'basic', basic: { username: 'u', password: 'p' } }, item: [] });
  assert.deepEqual(rep.collections[0].auth, { type: 'basic', basic: { username: 'u', password: 'p' } });
  const env = importPostmanEnvironment({ name: 'dev', values: [{ key: 'a', value: '1', enabled: true }, { key: 'b', value: '2', enabled: false }] });
  assert.deepEqual(env.environments[0], { kurier: 1, name: 'dev', variables: [{ name: 'a', value: '1' }, { name: 'b', value: '2', enabled: false }] });
  assert.equal(importPostmanEnvironment({ name: 'My Workspace Globals', values: [], _postman_variable_scope: 'globals' }).environments[0].name, 'Global');
});

test('export then import gives the same requests back', () => {
  const col = importPostmanCollection(v21).collections[0];
  const again = importPostmanCollection(exportPostman(col)).collections[0];
  const strip = (c: Collection) => requests(c).map((r) => ({ name: r.name, method: r.method, url: r.url, body: r.body, auth: r.auth }));
  assert.deepEqual(strip(again), strip(col));
});
