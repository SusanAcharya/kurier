import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { importThunderJson, importThunderDir, isThunderJson, findThunderSources, readDocs } from '../../src/importers/thunder';
import { Collection, Folder, RequestDef, walk } from '../../src/model';

function tmp(): string { return fs.mkdtempSync(path.join(os.tmpdir(), 'kurier-tc-')); }
function write(file: string, data: unknown) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data, null, 2)); }
function requests(col: Collection): RequestDef[] { const out: RequestDef[] = []; walk(col.items, (i) => { if (i.type === 'request') out.push(i); }); return out; }
function byName(col: Collection, name: string): RequestDef { const r = requests(col).find((x) => x.name === name); assert.ok(r, `request ${name} missing`); return r!; }

// Shape of a Thunder Client collection export (v1.2, clientName key). Values are made up.
const exportV12 = {
  clientName: 'Thunder Client',
  collectionName: 'Pets API',
  collectionId: 'c-pets',
  dateExported: '2026-09-01T10:00:00.000Z',
  version: '1.2',
  folders: [
    { _id: 'f-admin', name: 'Admin', containerId: '', created: '2026-01-01', sortNum: 30000, settings: { auth: { type: 'bearer', bearer: '{{adminToken}}' }, headers: [{ name: 'X-Admin', value: '1' }] } },
    { _id: 'f-deep', name: 'Deep', containerId: 'f-admin', created: '2026-01-01', sortNum: 10000 },
  ],
  requests: [
    {
      _id: 'r1', colId: 'c-pets', containerId: '', name: 'List pets', url: '{{baseUrl}}/pets', method: 'GET', sortNum: 20000,
      headers: [{ name: 'Accept', value: 'application/json' }, { name: 'X-Off', value: '1', isDisabled: true }],
      params: [{ name: 'limit', value: '10', isPath: false }],
      tests: [
        { type: 'res-code', custom: '', action: 'equal', value: '200' },
        { type: 'json-query', custom: 'json.items.length', action: '>', value: '0' },
        { type: 'set-env-var', custom: 'json.items[0].id', action: 'setto', value: '{{petId, local}}' },
        { type: 'Content-Type', custom: '', action: 'contains', value: 'json' },
        { type: 'res-body', custom: '', action: 'isjson', value: '' },
        { type: 'something-new', custom: '', action: 'weird', value: '' },
      ],
    },
    {
      _id: 'r2', colId: 'c-pets', containerId: 'f-admin', name: 'Create pet', url: '{{baseUrl}}/pets/{owner}', method: 'post', sortNum: 10000,
      params: [{ name: 'owner', value: '', isPath: true }],
      body: { type: 'json', raw: ['{', '  "name": "Rex"', '}'], form: [] },
      auth: { type: 'basic', basic: { username: 'u', password: 'p' } },
    },
    {
      _id: 'r3', colId: 'c-pets', containerId: 'f-deep', name: 'Upload', url: 'https://example.com/up', method: 'POST', sortNum: 10000,
      body: { type: 'formdata', form: [{ name: 'title', value: 'cat' }], files: [{ name: 'file', value: './cat.png' }] },
      auth: { type: 'oauth2', oauth2: { grantType: 'client_credentials' } },
      preReq: { runRequests: [{ reqId: 'r1', colId: 'c-pets' }] },
    },
    {
      _id: 'r4', colId: 'c-pets', containerId: '', name: 'Form login', url: 'https://example.com/login', method: 'POST', sortNum: 5000,
      body: { type: 'formencoded', form: [{ name: 'user', value: 'a' }, { name: 'pw', value: 'b', isDisabled: true }] },
      auth: { type: 'none' },
    },
    {
      _id: 'r5', colId: 'c-pets', containerId: '', name: 'GQL', url: 'https://example.com/graphql', method: 'POST', sortNum: 40000,
      body: { type: 'graphql', raw: '', graphql: { query: 'query { pets { id } }', variables: '{"a":1}' } },
    },
  ],
  settings: { auth: { type: 'bearer', bearer: '{{token}}', bearerPrefix: 'Token' }, headers: [{ name: 'X-Team', value: 'core' }], envVars: [{ name: 'baseUrl', value: 'https://pets.example.com' }] },
};

test('detects Thunder files', () => {
  assert.ok(isThunderJson(exportV12));
  assert.ok(isThunderJson({ client: 'Thunder Client', collectionName: 'x', requests: [] }));
  assert.ok(isThunderJson({ clientName: 'Thunder Client', environmentName: 'dev', variables: [] }));
  assert.ok(!isThunderJson({ info: { schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [] }));
  assert.ok(!isThunderJson([1, 2]));
});

test('imports a v1.2 collection export with folders, auth, body, tests', () => {
  const rep = importThunderJson(exportV12);
  assert.equal(rep.collections.length, 1);
  assert.equal(rep.requests, 5);
  const col = rep.collections[0];
  assert.equal(col.name, 'Pets API');
  assert.deepEqual(col.auth, { type: 'bearer', bearer: { token: '{{token}}', prefix: 'Token' } });
  assert.deepEqual(col.headers, [{ name: 'X-Team', value: 'core' }]);
  assert.deepEqual(col.variables, [{ name: 'baseUrl', value: 'https://pets.example.com' }]);

  // order by sortNum at the root: Form login (5000), List pets (20000), Admin folder (30000), GQL (40000)
  assert.deepEqual(col.items.map((i) => i.name), ['Form login', 'List pets', 'Admin', 'GQL']);
  const admin = col.items[2] as Folder;
  assert.equal(admin.type, 'folder');
  assert.deepEqual(admin.auth, { type: 'bearer', bearer: { token: '{{adminToken}}' } });
  assert.deepEqual(admin.headers, [{ name: 'X-Admin', value: '1' }]);
  assert.deepEqual(admin.items.map((i) => i.name), ['Deep', 'Create pet']);
  assert.equal((admin.items[0] as Folder).items[0].name, 'Upload');

  const list = byName(col, 'List pets');
  assert.equal(list.url, '{{baseUrl}}/pets?limit=10');
  assert.deepEqual(list.params, [{ name: 'limit', value: '10' }]);
  assert.deepEqual(list.headers[1], { name: 'X-Off', value: '1', enabled: false });
  assert.equal(list.auth.type, 'inherit');
  assert.deepEqual(list.tests, [
    { source: 'status', op: 'eq', value: '200' },
    { source: 'json', path: 'json.items.length', op: 'gt', value: '0' },
    { source: 'contentType', op: 'contains', value: 'json' },
    { source: 'json', path: 'json', op: 'exists' },
  ]);
  assert.deepEqual(list.setVars, [{ source: 'json', path: 'json.items[0].id', variable: 'petId' }]);
  assert.ok(rep.notes.some((n) => n.includes('List pets') && n.includes('1 test not converted')));

  const create = byName(col, 'Create pet');
  assert.equal(create.method, 'POST');
  assert.equal(create.url, '{{baseUrl}}/pets/{{owner}}');
  assert.deepEqual(create.body, { type: 'json', raw: '{\n  "name": "Rex"\n}' });
  assert.deepEqual(create.auth, { type: 'basic', basic: { username: 'u', password: 'p' } });

  const up = byName(col, 'Upload');
  assert.deepEqual(up.body, { type: 'multipart', multipart: [{ name: 'title', value: 'cat', type: 'text' }, { name: 'file', value: './cat.png', type: 'file' }] });
  assert.equal(up.auth.type, 'bearer');
  assert.ok(rep.notes.some((n) => n.includes('Upload') && n.includes('OAuth')));
  assert.ok(rep.notes.some((n) => n.includes('Upload') && n.includes('scripts')));

  assert.deepEqual(byName(col, 'Form login').body, { type: 'form', form: [{ name: 'user', value: 'a' }, { name: 'pw', value: 'b', enabled: false }] });
  assert.deepEqual(byName(col, 'Form login').auth, { type: 'none' });
  assert.deepEqual(byName(col, 'GQL').body, { type: 'graphql', graphql: { query: 'query { pets { id } }', variables: '{"a":1}' } });
});

test('imports a v1.0 export that uses the "client" key and a baseUrl option', () => {
  const rep = importThunderJson({
    client: 'Thunder Client', collectionName: 'Old', dateExported: '2022-01-01', version: '1.1', folders: [],
    settings: { options: { baseUrl: 'https://api.example.com/v1/' } },
    requests: [
      { _id: 'a', colId: 'x', containerId: '', name: 'Rel', url: '/users', method: 'GET', sortNum: 1 },
      { _id: 'b', colId: 'x', containerId: '', name: 'Abs', url: 'http://other.example.com/x', method: 'GET', sortNum: 2 },
    ],
  });
  const col = rep.collections[0];
  assert.equal(byName(col, 'Rel').url, 'https://api.example.com/v1/users');
  assert.equal(byName(col, 'Abs').url, 'http://other.example.com/x');
});

test('imports environment exports, including Global and encrypted values', () => {
  const dev = importThunderJson({ clientName: 'Thunder Client', environmentName: 'dev', dateExported: '', version: '1.1', variables: [{ name: 'baseUrl', value: 'http://localhost:3000' }, { name: 'n', value: 5 }] });
  assert.deepEqual(dev.environments, [{ kurier: 1, name: 'dev', variables: [{ name: 'baseUrl', value: 'http://localhost:3000' }, { name: 'n', value: '5' }] }]);
  const glob = importThunderJson({ clientName: 'Thunder Client', environmentName: '(Global Env)', variables: [{ name: 'a', value: '1' }, { name: 'secret', value: 'xxx', encrypted: true }] });
  assert.equal(glob.environments[0].name, 'Global');
  assert.deepEqual(glob.environments[0].variables, [{ name: 'a', value: '1' }]);
  assert.ok(glob.notes[0].includes('encrypted'));
});

test('reads the old NeDB .db layout (last write wins, deleted docs dropped)', () => {
  const dir = tmp();
  const lines = (docs: unknown[]) => docs.map((d) => JSON.stringify(d)).join('\n') + '\n';
  write(path.join(dir, 'thunderCollection.db'), lines([
    { _id: 'c1', colName: 'Shop', created: '2021', sortNum: 10000, folders: [{ _id: 'fo1', name: 'Orders', containerId: '', sortNum: 1 }] },
    { _id: 'c2', colName: 'Gone', created: '2021', sortNum: 20000, folders: [] },
    { $$deleted: true, _id: 'c2' },
    { $$indexCreated: { fieldName: 'colName' } },
  ]));
  write(path.join(dir, 'thunderclient.db'), lines([
    { _id: 'q1', colId: 'c1', containerId: 'fo1', name: 'Get order', url: 'https://shop.example.com/orders/1', method: 'GET', sortNum: 1 },
    { _id: 'q1', colId: 'c1', containerId: 'fo1', name: 'Get order v2', url: 'https://shop.example.com/orders/2', method: 'GET', sortNum: 1 },
    { _id: 'q2', colId: 'history', containerId: '', name: 'activity item', url: 'https://x.example.com', method: 'GET' },
    { _id: 'q3', colId: 'c1', containerId: '', name: 'Health', url: 'https://shop.example.com/health', method: 'GET', sortNum: 2 },
  ]));
  write(path.join(dir, 'thunderEnvironment.db'), lines([
    { _id: 'e0', name: '(Global Env)', global: true, data: [] },
    { _id: 'e1', name: 'staging', default: false, data: [{ name: 'host', value: 'staging.example.com' }] },
  ]));
  write(path.join(dir, 'thunderActivity.db'), lines([{ _id: 'act', colId: 'history', name: 'x', url: 'https://a.example.com', method: 'GET' }]));
  const rep = importThunderDir(dir);
  assert.deepEqual(rep.collections.map((c) => c.name), ['Shop']);
  assert.equal(rep.requests, 2);
  const shop = rep.collections[0];
  assert.equal((shop.items.find((i) => i.name === 'Orders') as Folder).items[0].name, 'Get order v2');
  assert.deepEqual(rep.environments.map((e) => e.name), ['staging']); // empty Global skipped
});

test('reads the v1.16 JSON array layout and prefers .json over .db in the same folder', () => {
  const dir = tmp();
  write(path.join(dir, 'thunderCollection.json'), [{ _id: 'c1', colName: 'Billing', created: '2023', sortNum: 1, folders: [], settings: { auth: { type: 'apikey', apikey: { key: 'X-Key', value: '{{key}}' } } } }]);
  write(path.join(dir, 'thunderclient.json'), [
    { _id: 'r1', colId: 'c1', containerId: '', name: 'Invoices', url: 'https://billing.example.com/invoices', method: 'GET', sortNum: 1 },
    { _id: 'r2', colId: 'c-missing', containerId: '', name: 'Loose', url: 'https://loose.example.com', method: 'DELETE', sortNum: 1 },
  ]);
  write(path.join(dir, 'thunderEnvironment.json'), [{ _id: 'e1', name: 'prod', data: [{ name: 'key', value: 'abc' }] }]);
  // stale NeDB copy from before the migration: must be ignored
  write(path.join(dir, 'thunderCollection.db'), JSON.stringify({ _id: 'old', colName: 'Stale', folders: [] }) + '\n');
  // Thunder's own backup folder: must be ignored
  write(path.join(dir, '_db-backup', 'thunderCollection.json'), [{ _id: 'c1b', colName: 'Billing backup', folders: [] }]);
  const rep = importThunderDir(dir);
  assert.deepEqual(rep.collections.map((c) => c.name).sort(), ['Billing', 'Thunder Client (unsorted)']);
  assert.deepEqual(rep.collections.find((c) => c.name === 'Billing')!.auth, { type: 'apikey', apikey: { key: 'X-Key', value: '{{key}}', in: 'header' } });
  assert.equal(rep.requests, 2);
  assert.deepEqual(rep.environments, [{ kurier: 1, name: 'prod', variables: [{ name: 'key', value: 'abc' }] }]);
});

test('reads the DB v3 layout (one file per collection and environment)', () => {
  const dir = tmp();
  write(path.join(dir, 'collections', 'tc_col_payments.json'), {
    _id: 'cp', colName: 'Payments', created: '2025', sortNum: 1,
    folders: [{ _id: 'fx', name: 'Refunds', containerId: '', sortNum: 2 }],
    settings: { headers: [{ name: 'X-Client', value: 'kurier-test' }] },
    requests: [
      { _id: 'p1', colId: 'cp', containerId: 'fx', name: 'Refund', url: '{{host}}/refunds', method: 'POST', sortNum: 1, body: { type: 'json', raw: '{"amount": 5}' } },
      { _id: 'p2', colId: 'cp', containerId: '', name: 'Charges', url: '{{host}}/charges', method: 'GET', sortNum: 1 },
    ],
  });
  write(path.join(dir, 'environments', 'tc_env_local.json'), { _id: 'el', name: 'local', default: false, sortNum: 1, data: [{ name: 'host', value: 'http://localhost:8080' }] });
  write(path.join(dir, 'environments', 'tc_env_global.json'), { _id: 'eg', name: '(Global Env)', global: true, data: [{ name: 'g', value: '1' }] });
  write(path.join(dir, '_db-backupv3', 'collections', 'tc_col_payments.json'), { _id: 'cp-old', colName: 'Payments (old)', folders: [], requests: [] });
  write(path.join(dir, 'thunderActivity.json'), [{ _id: 'h', colId: 'history', url: 'https://x', method: 'GET' }]);
  const rep = importThunderDir(dir);
  assert.deepEqual(rep.collections.map((c) => c.name), ['Payments']);
  const pay = rep.collections[0];
  assert.deepEqual(pay.items.map((i) => i.name), ['Charges', 'Refunds']);
  assert.deepEqual(pay.headers, [{ name: 'X-Client', value: 'kurier-test' }]);
  assert.equal(rep.requests, 2);
  assert.deepEqual(rep.environments.map((e) => e.name).sort(), ['Global', 'local']);
});

test('reads export files dropped into a thunder-tests folder and finds it via workspaceRelativePath', () => {
  const ws = tmp();
  write(path.join(ws, '.vscode', 'settings.json'), '{\n  // comment\n  "thunder-client.workspaceRelativePath": "api",\n}\n');
  write(path.join(ws, 'api', 'thunder-tests', 'thunderCollection.json'), [{ _id: 'c', colName: 'Team', folders: [] }]);
  write(path.join(ws, 'api', 'thunder-tests', 'thunderclient.json'), [{ _id: 'r', colId: 'c', containerId: '', name: 'Ping', url: 'https://t.example.com/ping', method: 'GET' }]);
  const found = findThunderSources([ws]).filter((s) => s.path.startsWith(ws));
  assert.equal(found.length, 1);
  assert.match(found[0].summary, /1 collection, 1 request, 0 environments/);
  const rep = importThunderDir(found[0].path);
  assert.equal(rep.collections[0].name, 'Team');
});

test('readDocs tolerates a BOM, blank lines and broken lines', () => {
  const dir = tmp();
  const f = path.join(dir, 'x.db');
  fs.writeFileSync(f, '﻿{"_id":"a","v":1}\n\nnot json\n{"_id":"a","v":2}\n');
  assert.deepEqual(readDocs(f), [{ _id: 'a', v: 2 }]);
});
