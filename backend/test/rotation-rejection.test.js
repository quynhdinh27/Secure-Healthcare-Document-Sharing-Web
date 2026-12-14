const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createAuthService } = require('../src/auth/auth-service');
const { SESSION_COOKIE_NAME, CSRF_COOKIE_NAME } = require('../src/auth/cookies');
const { createMysqlRotationRepository } = require('../src/kmdm/rotations/mysql-rotation-repository');
const { createApp } = require('../src/server');
const { createAppFetch } = require('./helpers/app-fetch');
const { createFakeMysql } = require('./helpers/fake-mysql');

const rotationId = '00000000-0000-0000-0000-000000000001';
const folderId = '00000000-0000-0000-0000-000000000002';
const itemId = '00000000-0000-0000-0000-000000000003';
const foreignId = '00000000-0000-0000-0000-000000000004';
const rejection = { generation: 3, rejectedItemIds: [itemId], reason: 'Review found a mismatch' };
const token = 'csrf-for-rotation';
const digest = (data) => createHash('sha256').update(data).digest('hex');

function setup() {
  const state = {
    status: 'IN_PROGRESS', generation: 3, role: 'OWNER', done: 2, current: true, keysCurrent: true,
    reauthenticatedAt: new Date().toISOString(),
  };
  const audit = [];
  const { pool, events } = createFakeMysql((sql, args) => {
    if (sql.startsWith('SELECT folder_id AS folderId')) return [[{ folderId }]];
    if (sql.includes('FROM Treatment_Folder')) return [[{ folderId }]];
    if (sql.includes('JOIN Folder_Membership AS m') && sql.endsWith('FOR UPDATE')) {
      assert.match(sql, /m\.status = 'ACTIVE' AND m\.role IN \('OWNER', 'EDITOR'\)/);
      if (state.role === 'VIEWER') return [[]];
      return [[{
        folderId, policyVersion: 4, status: state.status, generation: state.generation,
        role: state.role, executorId: '8', leaseActive: 0,
      }]];
    }
    if (sql.includes('FROM Folder_Policy')) return [[{ version: 4 }]];
    if (sql.includes('FROM Folder_Deletion_Operation')) return [[]];
    if (sql.startsWith('SELECT rotation_id AS rotationId')) return [state.current ? [{ rotationId }] : []];
    if (sql.includes('COUNT(r.revision_id)')) return [[{ total: 2, done: state.done }]];
    if (sql.includes('AS obsoleteRevision')) return [state.keysCurrent ? [] : [{}]];
    if (sql.startsWith('UPDATE Folder_Rotation_Job')) {
      assert.match(sql, /status = 'PENDING', executor_id = NULL, lease_expires_at = NULL, finished_at = NULL/);
      assert.match(sql, /WHERE rotation_id = \? AND generation = \? AND status = \?$/);
      assert.deepEqual(args, [rotationId, 3, state.status]);
      events.push('reset');
      if (state.lostUpdate) return [{ affectedRows: 0 }];
      state.status = 'PENDING';
      return [{ affectedRows: 1 }];
    }
    assert.match(sql, /d\.folder_id = \? AND r\.rotation_id = \? AND r\.rotation_generation = \? AND r\.status = 'STAGED'/);
    assert.deepEqual(args.slice(0, 3), [folderId, rotationId, 3]);
    if (sql.startsWith('SELECT r.version_id AS itemId')) {
      assert.match(sql, /r\.version_id IN \(\?(, \?)*\) FOR UPDATE$/);
      return [args.slice(3).includes(itemId) ? [{ itemId }] : []];
    }
    if (sql.startsWith('INSERT INTO Pending_Object_Deletion')) {
      assert.match(sql, /SELECT r.storage_object_key, d.folder_id, NULL, UTC_TIMESTAMP\(3\)/);
      events.push('queue');
      if (state.failQueue) throw new Error('queue unavailable');
    } else if (sql.startsWith('DELETE e FROM DEK_Envelope')) {
      events.push('discard envelopes');
    } else {
      assert.match(sql, /^DELETE r FROM Crypto_Revision/);
      events.push('discard unpublished revisions');
    }
    return [{ affectedRows: 2 }];
  });

  const authService = createAuthService({
    sessionRepository: {
      async findActiveSessionWithUserByTokenHash() {
        return {
          user: { userId: '7', accountType: 'STAFF', accountStatus: 'ACTIVE' },
          session: {
            lastSeenAt: new Date().toISOString(), reauthenticatedAt: state.reauthenticatedAt, csrfTokenHash: digest(token),
          },
        };
      },
    },
  });
  const request = createAppFetch(createApp({
    mysqlPool: pool, authService, userService: {}, auditService: { async record(event) { audit.push(event); } },
  }));
  async function post(body = rejection, { route = 'rotations', csrf = token, type = 'application/json' } = {}) {
    const response = await request(`/api/v1/${route}/${rotationId}/retry`, {
      method: 'POST',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=session; ${CSRF_COOKIE_NAME}=${token}`,
        'x-csrf-token': csrf,
        'content-type': type,
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  return { post, events, state, audit, rotations: createMysqlRotationRepository(pool) };
}

test('Owner rejection requires recent session reauthentication, CSRF and a specific bounded JSON request', async () => {
  const { post, events, state, audit } = setup();
  const invalid = { status: 400, body: { code: 'INVALID_ROTATION_REJECTION' } };
  const stale = { status: 403, body: { code: 'REAUTHENTICATION_REQUIRED' } };
  assert.equal((await post(rejection, { csrf: 'wrong' })).body.code, 'CSRF_INVALID');
  state.reauthenticatedAt = null;
  assert.deepEqual(await post(), stale);
  state.reauthenticatedAt = new Date(Date.now() - 600_000).toISOString();
  assert.deepEqual(await post(rejection, { route: 'key-rotations' }), stale);
  state.reauthenticatedAt = new Date().toISOString();
  assert.deepEqual(await post(rejection, { type: 'text/plain' }), invalid);
  assert.deepEqual(await post([]), invalid);
  for (const changes of [
    { generation: 0 }, { generation: 1.2 }, { generation: 2 ** 32 }, { generation: undefined },
    { rejectedItemIds: [] }, { rejectedItemIds: [itemId, itemId] }, { rejectedItemIds: ['bad'] },
    { rejectedItemIds: undefined }, { reason: undefined }, { reason: '  ' }, { reason: 'x'.repeat(501) },
    { reason: 7 }, { role: 'OWNER' },
  ]) assert.deepEqual(await post({ ...rejection, ...changes }), invalid);
  assert.deepEqual(events, []);
  assert.deepEqual(audit, []);
});

test('only an Owner can reject a fully staged current generation and every rejected item must belong to it', async () => {
  for (const [changes, request, status, code] of [
    [{ role: 'EDITOR' }, rejection, 403, 'FORBIDDEN'],
    [{ role: 'VIEWER' }, rejection, 404, 'ROTATION_NOT_FOUND'],
    [{ current: false }, rejection, 409, 'ROTATION_NOT_CURRENT'],
    [{ generation: 4 }, rejection, 409, 'LEASE_EXPIRED'],
    [{ status: 'COMPLETED' }, rejection, 409, 'ROTATION_NOT_RETRYABLE'],
    [{ status: 'FAILED' }, rejection, 409, 'ROTATION_NOT_RETRYABLE'],
    [{ done: 1 }, rejection, 409, 'ROTATION_NOT_RETRYABLE'],
    [{ keysCurrent: false }, rejection, 409, 'ROTATION_RESULT_STALE'],
    [{}, {}, 409, 'ROTATION_NOT_RETRYABLE'],
    [{}, { ...rejection, rejectedItemIds: [itemId, foreignId] }, 404, 'ROTATION_ITEM_NOT_FOUND'],
  ]) {
    const { post, events, state, audit } = setup();
    Object.assign(state, changes);
    assert.deepEqual(await post(request), { status, body: { code } });
    assert.deepEqual(events, ['begin', 'rollback', 'release']);
    assert.deepEqual(audit, []);
  }
});

test('Owner rejection after executor lease expiry requeues the whole frozen generation, redacts the reason and blocks replay', async () => {
  const { post, events, audit, rotations, state } = setup();
  const result = await post(rejection, { route: 'key-rotations' });
  assert.deepEqual(result, { status: 200, body: { rotationId, folderId, status: 'PENDING' } });
  assert.deepEqual(events, ['begin', 'queue', 'discard envelopes', 'discard unpublished revisions', 'reset', 'commit', 'release']);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actionType, 'ROTATION_RETRIED');
  assert.equal(audit[0].details.action, 'REJECT_STAGED_RESULTS');
  assert.equal(audit[0].details.rejectedItemCount, 1);
  assert.equal(audit[0].details.generation, 3);
  assert.match(audit[0].details.rejectionSha256, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(audit).includes(rejection.reason));
  assert.equal((await post()).body.code, 'ROTATION_NOT_RETRYABLE');
  const stale = { rotationId, userId: '7', generation: 3 };
  assert.deepEqual(await rotations.commit(stale), { code: 'LEASE_EXPIRED' });
  state.status = 'IN_PROGRESS';
  state.generation++;
  assert.deepEqual(await rotations.commit(stale), { code: 'LEASE_EXPIRED' });
  assert.equal((await post()).body.code, 'LEASE_EXPIRED');
  assert.equal(audit.length, 1);
});

test('rejection rolls back on an unavailable cleanup queue or a lost status update', async () => {
  const { state, post, events, audit, rotations } = setup();
  state.failQueue = true;
  await assert.rejects(rotations.rejectStaged({ ...rejection, userId: '7', rotationId }), /queue unavailable/);
  assert.deepEqual(events, ['begin', 'queue', 'rollback', 'release']);
  state.failQueue = false;
  state.lostUpdate = true;
  events.length = 0;
  assert.equal((await post()).body.code, 'ROTATION_NOT_RETRYABLE');
  assert.deepEqual(events, ['begin', 'queue', 'discard envelopes', 'discard unpublished revisions', 'reset', 'rollback', 'release']);
  assert.deepEqual(audit, []);
});
