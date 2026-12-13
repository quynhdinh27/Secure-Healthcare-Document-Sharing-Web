const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { IncomingMessage, ServerResponse } = require('node:http');
const { Duplex } = require('node:stream');
const { test } = require('node:test');
const { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } = require('../src/auth/cookies');
const { createMysqlFolderRepository } = require('../src/folders/mysql-folder-repository');
const { createMysqlRotationRepository } = require('../src/kmdm/rotations/mysql-rotation-repository');
const { createApp } = require('../src/server');
const { createFakeMysql } = require('./helpers/fake-mysql');

async function requestJson(app, method, url, headers = {}) {
  const chunks = [];
  const socket = new Duplex({
    read() { this.push(null); },
    write(chunk, _encoding, callback) { chunks.push(chunk); callback(); },
  });
  const request = Object.assign(new IncomingMessage(socket), { method, url, headers, httpVersionMajor: 1, httpVersionMinor: 1 });
  const response = new ServerResponse(request);
  response.assignSocket(socket);
  const finished = once(response, 'finish');
  app(request, response);
  await finished;
  const body = JSON.parse(Buffer.concat(chunks).toString().split('\r\n\r\n')[1]);
  socket.destroy();
  return { status: response.statusCode, body };
}

test('the production retry route verifies CSRF and requeues only a failed current job for its active Owner', async () => {
  const rotationId = '00000000-0000-0000-0000-000000000001';
  const folderId = '00000000-0000-0000-0000-000000000002';
  const retryUrl = `/api/v1/rotations/${rotationId}/retry`;
  const roles = { '7': 'OWNER', '8': 'EDITOR' };
  const job = { folderId, policyVersion: 2, generation: 3, status: 'FAILED', executorId: '8', leaseActive: 1 };
  const leaseExpiresAt = '2026-12-01T06:05:00.000000Z';
  let currentPolicy = job.policyVersion;
  let deleting = false;
  let writes = 0;
  const { events, pool } = createFakeMysql((sql, args) => {
    if (sql.includes('SELECT folder_id AS folderId')) {
      return [args[0] === rotationId ? [{ folderId }] : []];
    }
    if (sql.includes('FROM Treatment_Folder')) {
      assert.deepEqual(args, [folderId]);
      assert.match(sql, /FOR UPDATE$/);
      events.push('lock folder');
      return [[{ folderId }]];
    }
    if (sql.includes('JOIN Folder_Membership AS m') && sql.includes('FOR UPDATE')) {
      assert.match(sql, /m.status = 'ACTIVE'/);
      events.push('lock membership and job');
      return [roles[args[1]] ? [{ ...job, role: roles[args[1]] }] : []];
    }
    if (sql.includes('JOIN Folder_Membership AS m')) {
      assert.deepEqual(args, ['8', rotationId]);
      return [[{ ...job, role: 'EDITOR' }]];
    }
    if (sql.includes('FROM Folder_Policy')) return [[{ version: currentPolicy }]];
    if (sql.includes('FROM Folder_Deletion_Operation')) return [deleting ? [{ operation_id: 'op' }] : []];
    if (sql.includes("SET status = 'PENDING'")) {
      assert.deepEqual(args, [rotationId]);
      assert.match(sql, /executor_id = NULL, lease_expires_at = NULL, finished_at = NULL WHERE rotation_id = \? AND status = 'FAILED'$/);
      assert.equal(job.status, 'FAILED');
      Object.assign(job, { status: 'PENDING', executorId: null, leaseActive: 0 });
      events.push('reset failed job');
      writes += 1;
      return [{ affectedRows: 1 }];
    }
    if (sql.includes('generation = generation + 1')) {
      job.generation += 1;
      job.status = 'IN_PROGRESS';
      job.executorId = args[0];
      job.leaseActive = 1;
      return [{ affectedRows: 1 }];
    }
    assert.match(sql, /^SELECT generation,/);
    return [[{ generation: job.generation, leaseExpiresAt }]];
  });

  const csrfToken = 'retry-csrf-token';
  const csrfTokenHash = createHash('sha256').update(csrfToken).digest('hex');
  const audit = [];
  const app = createApp({
    mysqlPool: pool,
    userService: {},
    authService: {
      async verifySession(token) {
        if (!['7', '8', '9'].includes(token)) return null;
        return { user: { id: token, accountType: 'STAFF' }, session: { csrfTokenHash } };
      },
    },
    auditService: { async record(entry) { audit.push(entry); } },
  });
  const post = (userId, token = csrfToken, url = retryUrl, cookieToken = csrfToken) => requestJson(app, 'POST', url, {
    cookie: `${SESSION_COOKIE_NAME}=${userId}; ${CSRF_COOKIE_NAME}=${cookieToken}`,
    ...(token && { 'x-csrf-token': token }),
  });
  const expectError = async (response, status, code) => {
    const result = await response;
    assert.equal(result.status, status);
    assert.equal(result.body.code, code);
  };

  await expectError(post('unknown'), 401, 'UNAUTHENTICATED');
  await expectError(post('7', ''), 403, 'CSRF_INVALID');
  await expectError(post('7', 'wrong', retryUrl, 'wrong'), 403, 'CSRF_INVALID');
  await expectError(post('7', csrfToken, '/api/v1/rotations/invalid/retry'), 400, 'INVALID_ROTATION_ID');
  assert.deepEqual(events, []);
  await expectError(post('8'), 403, 'FORBIDDEN');
  await expectError(post('9'), 404, 'ROTATION_NOT_FOUND');
  currentPolicy += 1;
  await expectError(post('7'), 409, 'ROTATION_NOT_CURRENT');
  currentPolicy = job.policyVersion;
  deleting = true;
  await expectError(post('7'), 409, 'ROTATION_NOT_CURRENT');
  deleting = false;
  assert.equal(writes, 0);
  assert.deepEqual(audit, []);

  events.length = 0;
  assert.deepEqual(await post('7'), { status: 200, body: { rotationId, folderId, status: 'PENDING' } });
  assert.deepEqual(events, ['begin', 'lock folder', 'lock membership and job', 'reset failed job', 'commit', 'release']);
  assert.equal(job.generation, 3);
  assert.equal(job.executorId, null);
  assert.equal(job.leaseActive, 0);
  await expectError(post('7'), 409, 'ROTATION_NOT_RETRYABLE');
  assert.equal(writes, 1);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actionType, 'ROTATION_RETRIED');
  assert.equal(audit[0].actorId, '7');
  assert.equal(audit[0].targetId, rotationId);
  assert.equal(audit[0].folderId, folderId);

  const folders = createMysqlFolderRepository(pool);
  assert.deepEqual(await folders.claimRotationForUser('7', rotationId, async () => true), {
    rotationId, generation: 4, leaseExpiresAt, status: 'IN_PROGRESS',
  });
  const rotations = createMysqlRotationRepository(pool);
  assert.deepEqual(await rotations.canStageItem({ rotationId, userId: '8', generation: 3 }), { code: 'LEASE_EXPIRED' });
});

test('folder and list summaries give complete current staging priority over an expired lease', async () => {
  let awaitingOwner = 1;
  let leaseExpired = 1;
  const { pool } = createFakeMysql((sql) => {
    assert.match(sql, /COUNT\(\*\) > 0 AND COUNT\(\*\) = COUNT\(r.revision_id\)/);
    assert.match(sql, /r.rotation_id = j.rotation_id AND r.rotation_generation = j.generation AND r.status = 'STAGED'/);
    assert.match(sql, /NOT EXISTS \( SELECT r.revision_id AS obsoleteRevision/);
    if (sql.includes('AS rotationStatus')) {
      return [[{ folderId: 'folder-a', role: 'VIEWER', status: 'ACTIVE', rotationStatus: 'IN_PROGRESS', awaitingOwner, leaseExpired }]];
    }
    assert.match(sql, /AS canAttemptClaim/);
    return [[{ rotationId: 'rotation-a', status: 'IN_PROGRESS', awaitingOwner, canAttemptClaim: leaseExpired }]];
  });
  const folders = createMysqlFolderRepository(pool);
  const folderState = async () => (await folders.findForUser('9', 'folder-a')).folder.cryptoState;
  const list = async () => (await folders.listRotationsForUser('7', 1)).rotations;
  assert.equal(await folderState(), 'WAITING_FOR_OWNER');
  assert.deepEqual(await list(), [{ rotationId: 'rotation-a', status: 'WAITING_FOR_OWNER', canClaim: false }]);

  leaseExpired = 0;
  assert.equal(await folderState(), 'WAITING_FOR_OWNER');
  assert.deepEqual(await list(), [{ rotationId: 'rotation-a', status: 'WAITING_FOR_OWNER', canClaim: false }]);

  awaitingOwner = 0;
  leaseExpired = 1;
  assert.equal(await folderState(), 'WAITING_FOR_CLIENT');
  assert.deepEqual(await list(), [{ rotationId: 'rotation-a', status: 'IN_PROGRESS', canClaim: null }]);

  leaseExpired = 0;
  assert.equal(await folderState(), 'ROTATING');
  assert.deepEqual(await list(), [{ rotationId: 'rotation-a', status: 'IN_PROGRESS', canClaim: false }]);
});

test('an expired prepared generation is protected from re-claim and renewable by its current Owner', async () => {
  const folderId = 'folder-a';
  const rotationId = 'rotation-a';
  const generation = 3;
  const leaseExpiresAt = '2026-12-01T06:05:00.000000Z';
  const job = { folderId, policyVersion: 2, generation, status: 'IN_PROGRESS', executorId: '8', leaseActive: 0 };
  let policyVersion = job.policyVersion;
  let done = 1;
  let stagedKeysCurrent = true;
  let sourceAvailable = true;
  let reviewWrites = 0;
  const item = { itemId: 'v1', status: 'STAGED' };
  const connection = {
    async beginTransaction() {},
    async execute(sql, args) {
      if (sql.includes('SELECT folder_id AS folderId')) return [[{ folderId }]];
      if (sql.includes('FROM Treatment_Folder')) return [[{ folderId }]];
      if (sql.includes('JOIN Folder_Membership AS m') && sql.includes('FOR UPDATE')) {
        return [[{ ...job, role: args[1] === '7' ? 'OWNER' : 'EDITOR' }]];
      }
      if (sql.includes('FROM Folder_Policy')) return [[{ version: policyVersion }]];
      if (sql.includes('FROM Folder_Deletion_Operation')) return [[]];
      if (sql.includes('COUNT(r.revision_id)')) {
        assert.deepEqual(args, [rotationId, generation, folderId]);
        assert.match(sql, /r\.rotation_generation = \? AND r\.status = 'STAGED'/);
        return [[{ total: 1, done }]];
      }
      if (sql.includes('AS obsoleteRevision')) {
        assert.deepEqual(args, ['8', rotationId, generation]);
        return [stagedKeysCurrent ? [] : [{ obsoleteRevision: 'stale' }]];
      }
      if (sql.includes('ownKeyId')) return [[{ revisionId: 'source', ownKeyId: sourceAvailable ? 'key' : null }]];
      if (sql.includes('UPDATE Folder_Rotation_Job')) {
        if (sql.includes('generation = generation + 1')) {
          assert.deepEqual(args, ['7', rotationId]);
          job.executorId = '7';
          job.generation += 1;
          job.leaseActive = 1;
          return [{ affectedRows: 1 }];
        }
        assert.deepEqual(args, [rotationId, generation]);
        assert.match(sql, /SET lease_expires_at = UTC_TIMESTAMP\(3\) \+ INTERVAL 5 MINUTE\s+WHERE rotation_id = \? AND generation = \? AND status = 'IN_PROGRESS'\s*$/);
        reviewWrites += 1;
        job.leaseActive = 1;
        return [{ affectedRows: 1 }];
      }
      assert.match(sql, /SELECT generation/);
      return [[{ generation: job.generation, leaseExpiresAt }]];
    },
    async query(sql, args) {
      assert.match(sql, /ORDER BY v.version_id LIMIT \?/);
      assert.deepEqual(args, [rotationId, generation, folderId, 100]);
      return [[item]];
    },
    async commit() {},
    async rollback() {},
    release() {},
  };
  const pool = { async getConnection() { return connection; } };
  const folders = createMysqlFolderRepository(pool);
  const rotations = createMysqlRotationRepository(pool);
  const input = { userId: '7', rotationId, generation };

  assert.deepEqual(await rotations.readProgress(input), {
    items: [item], total: 1, done: 1, awaitingOwner: true, canCommit: true,
  });
  assert.deepEqual(await folders.claimRotationForUser('8', rotationId, async () => true), {
    code: 'ROTATION_AWAITING_OWNER',
  });
  assert.deepEqual(await rotations.renewReviewLease({ ...input, userId: '8' }), { code: 'FORBIDDEN' });
  assert.deepEqual(await rotations.renewReviewLease({ ...input, generation: 2 }), { code: 'LEASE_EXPIRED' });
  policyVersion += 1;
  assert.deepEqual(await rotations.renewReviewLease(input), { code: 'ROTATION_NOT_CURRENT' });
  policyVersion = job.policyVersion;
  done = 0;
  assert.deepEqual(await rotations.renewReviewLease(input), { code: 'ROTATION_INCOMPLETE' });
  done = 1;
  stagedKeysCurrent = false;
  assert.deepEqual(await rotations.renewReviewLease(input), { code: 'ROTATION_RESULT_STALE' });
  stagedKeysCurrent = true;
  sourceAvailable = false;
  assert.deepEqual(await rotations.renewReviewLease(input), { code: 'ROTATION_SOURCE_UNAVAILABLE' });
  sourceAvailable = true;
  assert.equal(reviewWrites, 0);
  assert.deepEqual(await rotations.renewReviewLease(input), { rotationId, generation, leaseExpiresAt, status: 'IN_PROGRESS' });
  assert.equal(reviewWrites, 1);
  assert.equal(job.executorId, '8');

  job.leaseActive = 0;
  stagedKeysCurrent = false;
  assert.deepEqual(await folders.claimRotationForUser('7', rotationId, async () => true), {
    rotationId, generation: 4, leaseExpiresAt, status: 'IN_PROGRESS',
  });
});
