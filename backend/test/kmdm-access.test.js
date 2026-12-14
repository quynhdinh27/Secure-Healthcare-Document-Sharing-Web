const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createAppFetch } = require('./helpers/app-fetch');
const { createApp } = require('../src/server');
const { createMysqlDocumentRepository } = require('../src/documents/mysql-document-repository');
const { hasFolderPermission, folderCapabilities, canDeleteNote, roleListSql } = require('../src/kmdm/access-policy');
const { folderCryptoState, isFolderReady } = require('../src/kmdm/session-coordinator');

const folderId = '11111111-1111-4111-8111-111111111111';
const folder = { folderId, cryptoState: 'READY' };
const active = (role) => ({ role, status: 'ACTIVE' });
const folderApi = '/api/v1/folders';
const folderPath = `${folderApi}/${folderId}`;
const reader = ['canOpenDocument'];
const writer = [...reader, 'canUpload', 'canUploadVersion', 'canEditFolder', 'canEditDocument', 'canAddNote', 'canPrepareRotation'];
const allowed = {
  OWNER: [...writer, 'canDeleteFolder', 'canDeleteDocument', 'canAddMember', 'canManageMembers', 'canViewFolderActivity', 'canCommitRotation'],
  EDITOR: writer,
  VIEWER: reader,
};

function assertCapabilities(caps, expected) {
  assert.deepEqual(new Set(Object.keys(caps)), new Set(allowed.OWNER));
  for (const [name, value] of Object.entries(caps)) assert.equal(value, expected.includes(name), name);
}

test('KMDM uses active folder roles for every capability and restricts note deletion to owner or editor-author', () => {
  for (const [role, names] of Object.entries(allowed)) {
    const membership = active(role);
    assertCapabilities(folderCapabilities({ membership, folder }), names);
    assert.equal(canDeleteNote(membership, '1', 1), role !== 'VIEWER');
    assert.equal(canDeleteNote(membership, '1', '2'), role === 'OWNER');
    assert.equal(hasFolderPermission(membership, 'viewKeySessionHistory'), role === 'OWNER');
    assert.equal(hasFolderPermission(membership, 'retryRotation'), role === 'OWNER');
  }
  assert.equal(hasFolderPermission({ role: 'OWNER', status: 'REVOKED' }, 'viewKeySessionHistory'), false);
  assert.equal(canDeleteNote(active('EDITOR'), null, null), false);
  assert.equal(canDeleteNote({ role: 'OWNER', status: 'REVOKED' }, 1, 1), false);
});

test('KMDM denies unknown actions, missing, inactive and admin access', () => {
  const membership = active('OWNER');
  for (const action of ['constructor', '__proto__', 'unrecognized', ['read'], null]) {
    assert.equal(hasFolderPermission(membership, action), false);
    assert.throws(() => roleListSql(action), /Unknown KMDM action/);
  }
  for (const input of [
    {}, { membership: { role: 'OWNER' } }, { membership: active('UNKNOWN') },
    { membership: { ...membership, status: 'REVOKED' } },
    { membership, isAdmin: true }, { membership, folder: { status: 'DELETED' } },
  ]) assertCapabilities(folderCapabilities(input), []);
});

test('blocked key sessions prevent content access while members and rotation remain manageable', () => {
  for (const state of ['PENDING', 'IN_PROGRESS', 'WAITING_FOR_KEY', 'WAITING_FOR_OWNER', 'FAILED', 'CANCELLED', 'INVALID']) {
    const cryptoState = folderCryptoState(state, 0, 0);
    assert.equal(isFolderReady({ rotationStatus: state, policyVersion: 2, deleting: 0 }), false);
    const caps = folderCapabilities({ membership: active('OWNER'), folder: { cryptoState } });
    assertCapabilities(caps, allowed.OWNER.filter((key) =>
      !['canUpload', 'canUploadVersion', 'canOpenDocument', 'canDeleteDocument'].includes(key)));
  }
  assert.equal(isFolderReady({ rotationStatus: 'COMPLETED', policyVersion: 2, deleting: 1 }), false);
  assert.equal(isFolderReady({ rotationStatus: null, policyVersion: 0, deleting: 0 }), false);
});

test('folder list and detail expose the same opt-in KMDM capabilities only to authorized staff', async () => {
  const entry = { folder, membership: active('OWNER') };
  const user = { id: '7', accountType: 'STAFF', accountStatus: 'ACTIVE' };
  const request = createAppFetch(createApp({
    authenticate(req, res, next) { req.user = user; next(); },
    folderRepository: { async listForUser() { return [entry]; }, async findForUser() { return entry; } },
  }));
  for (const [role, names] of Object.entries(allowed)) {
    entry.membership = active(role);
    const list = await request(folderApi + '?include=capabilities');
    assert.equal(list.headers.get('cache-control'), 'no-store');
    const detail = await (await request(folderPath + '?include=capabilities')).json();
    assert.deepEqual((await list.json()).folders, [detail]);
    assertCapabilities(detail.capabilities, names);
    const plain = await (await request(folderPath)).json();
    assert.deepEqual(plain, { ...folder, role, permissions: detail.permissions });
    assert.equal(plain.permissions.upload, detail.capabilities.canUpload);
    assert.equal(plain.permissions.manageMembers, detail.capabilities.canManageMembers);
  }
  entry.membership.status = 'REVOKED';
  assert.equal((await request(folderPath + '?include=capabilities')).status, 403);
  assert.deepEqual(await (await request(folderApi + '?include=capabilities')).json(), { folders: [] });
  entry.membership = active('OWNER');
  user.accountType = 'ADMIN';
  assert.equal((await request(folderPath + '?include=capabilities')).status, 403);
});

test('old Editor capability cannot create a context or publish after the locked membership becomes Viewer', async () => {
  const membership = active('EDITOR');
  const calls = [];
  const connection = {
    async beginTransaction() { calls.push('begin'); },
    async execute(sql, parameters) {
      assert.match(sql, /FOR UPDATE/);
      if (sql.includes('FROM Treatment_Folder')) {
        assert.deepEqual(parameters, [folderId]);
        calls.push('folder');
        return [[{ folderId }]];
      }
      assert.match(sql, /FROM Folder_Membership/);
      assert.deepEqual(parameters, [folderId, '7']);
      calls.push('member');
      return [[{ ...membership }]];
    },
    async rollback() { calls.push('rollback'); },
    release() { calls.push('release'); },
  };
  const documents = createMysqlDocumentRepository({ async getConnection() { return connection; } }, { keyDirectory: {} });
  const request = createAppFetch(createApp({
    authenticate(req, res, next) { req.user = { id: '7', accountType: 'STAFF', accountStatus: 'ACTIVE' }; next(); },
    folderRepository: { async findForUser() { return { folder, membership }; } },
    documentRepository: documents, objectStorage: {},
  }));
  const old = await (await request(folderPath + '?include=capabilities')).json();
  assert.equal(old.capabilities.canUpload, true);
  membership.role = 'VIEWER';
  const post = (body) => request(folderPath + '/upload-contexts', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const input = { purpose: 'NEW_DOCUMENT' };
  assert.equal((await post({ ...input, capabilities: old.capabilities, role: old.role })).status, 400);
  for (const body of [input, { purpose: 'NEW_VERSION', documentId: folderId, baseVersionId: folderId }]) {
    const response = await post(body);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'FORBIDDEN');
  }
  assert.deepEqual(await documents.publishUpload({
    ...input, contextId: 'before-downgrade', folderId, userId: '7',
  }), { code: 'FORBIDDEN' });
  assert.deepEqual(calls, Array(3).fill(['begin', 'folder', 'member', 'rollback', 'release']).flat());
});
