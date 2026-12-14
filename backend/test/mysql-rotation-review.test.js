const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } = require('../src/auth/cookies');
const { createMysqlFolderRepository } = require('../src/folders/mysql-folder-repository');
const { queueMysqlFolderRotation } = require('../src/kmdm/rotations/mysql-folder-rotation-queue');
const { createMysqlRotationRepository } = require('../src/kmdm/rotations/mysql-rotation-repository');
const { createApp } = require('../src/server');
const { createFakeMysql } = require('./helpers/fake-mysql');

const { createAppFetch } = require('./helpers/app-fetch');

test('a disabled active member neither blocks a waiting rotation nor receives a new envelope', async () => {
  const folderId = 'folder';
  const members = [
    { userId: '7', membershipId: '70', keyId: 'enc-7', accountStatus: 'ACTIVE', status: 'ACTIVE' },
    { userId: '8', membershipId: '80', keyId: null, accountStatus: 'ACTIVE', status: 'ACTIVE' },
  ];
  const eligible = () => members.filter((member) => member.status === 'ACTIVE' && member.accountStatus === 'ACTIVE');
  const job = { folderId, policyVersion: 1, role: 'OWNER', generation: 0 };
  const leaseExpiresAt = '2026-12-01T06:05:00.000000Z';
  let rotationId;
  const { pool, connection } = createFakeMysql((sql, args) => {
    if (sql.includes('AS missingKey')) {
      assert.match(sql, /INNER JOIN `User` AS recipient ON recipient.user_id = fm.user_id AND recipient.account_status = 'ACTIVE'/);
      assert.match(sql, /fm.status = 'ACTIVE' AND enc.key_id IS NULL/);
      return [[{ hasDocuments: 1, missingKey: Number(eligible().some((member) => !member.keyId)) }]];
    }
    if (sql.startsWith('INSERT INTO Folder_Rotation_Job')) {
      rotationId = args[0];
      job.status = args[5];
      return [{ affectedRows: 1 }];
    }
    if (sql.includes("SET status = 'CANCELLED'")) return [{ affectedRows: 0 }];
    if (sql.startsWith('SELECT folder_id AS folderId')) return [[{ folderId }]];
    if (sql.includes('FROM Treatment_Folder')) return [[{ folderId }]];
    if (sql.includes('JOIN Folder_Membership AS m') && sql.endsWith('FOR UPDATE')) return [[job]];
    if (sql.includes('JSON_ARRAYAGG')) {
      assert.match(sql, /disabled.account_status = 'DISABLED'.*member.status = 'ACTIVE'/);
      return [[{ policyVersion: 1, signedPolicy: {}, disabledRecipientUserIds: JSON.stringify(
        members.filter((member) => member.status === 'ACTIVE' && member.accountStatus === 'DISABLED').map(({ userId }) => userId),
      ) }]];
    }
    if (sql.includes('FROM Folder_Policy')) return [[{ version: job.policyVersion }]];
    if (sql.includes('FROM Folder_Deletion_Operation')) return [[]];
    if (sql.startsWith('SELECT rotation_id AS rotationId')) return [[{ rotationId }]];
    if (sql.includes('generation = generation + 1')) {
      Object.assign(job, { status: 'IN_PROGRESS', generation: 1, executorId: '7', leaseActive: 1 });
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('SELECT generation,')) return [[{ generation: job.generation, leaseExpiresAt }]];
    if (sql.includes('FROM Folder_Membership AS m')) {
      assert.match(sql, /INNER JOIN `User` AS u ON u.user_id = m.user_id AND u.account_status = 'ACTIVE' LEFT JOIN User_Key/);
      assert.match(sql, /m.status = 'ACTIVE'.*FOR SHARE$/);
      return [eligible().map(({ userId, membershipId, keyId }) => ({ userId, membershipId, keyId }))];
    }
    if (sql.includes("k.purpose = 'SIGNING'")) return [[{ keyId: 'sign-7' }]];
    assert.match(sql, /ORDER BY v.version_id LIMIT \? FOR SHARE$/);
    return [[{ itemId: 'source-version' }]];
  });
  await queueMysqlFolderRotation({ connection, folderId, policyVersion: 1, ownerId: '7', action: 'ADD_MEMBER' });
  assert.equal(job.status, 'WAITING_FOR_KEY');

  const folders = createMysqlFolderRepository(pool);
  const claim = () => folders.claimRotationForUser('7', rotationId, async () => true);
  assert.deepEqual(await claim(), { code: 'ROTATION_NOT_CLAIMABLE' });
  members[1].accountStatus = 'DISABLED';
  assert.equal((await claim()).status, 'IN_PROGRESS');

  const rotations = createMysqlRotationRepository(pool);
  assert.deepEqual((await folders.findPolicyForUser('7', folderId, 1)).disabledRecipientUserIds, ['8']);
  const input = { userId: '7', rotationId, generation: 1, after: '' };
  for (const keyId of [null, 'enc-8']) {
    members[1].keyId = keyId;
    const batch = await rotations.listItems(input);
    assert.deepEqual(batch.recipients.map((recipient) => recipient.keyId), ['enc-7']);
    assert.deepEqual(batch.items, [{ itemId: 'source-version' }]);
  }
});

test('retry of a FAILED job requires CSRF, recent reauthentication and the current active Owner', async () => {
  const rotationId = '00000000-0000-0000-0000-000000000001';
  const folderId = '00000000-0000-0000-0000-000000000002';
  const retryUrl = `/api/v1/rotations/${rotationId}/retry`;
  const roles = { '7': 'OWNER', '8': 'EDITOR' };
  const job = { folderId, policyVersion: 2, generation: 3, status: 'FAILED', executorId: '8', leaseActive: 1 };
  const leaseExpiresAt = '2026-12-01T06:05:00.000000Z';
  let currentPolicy = job.policyVersion;
  let latestRotationId = rotationId;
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
    if (sql.startsWith('SELECT rotation_id AS rotationId')) {
      assert.deepEqual(args, [folderId, currentPolicy]);
      assert.match(sql, /ORDER BY created_at DESC, rotation_id DESC LIMIT 1 FOR SHARE/);
      return [[{ rotationId: latestRotationId }]];
    }
    if (sql.includes('FROM Folder_Policy')) return [[{ version: currentPolicy }]];
    if (sql.includes('FROM Folder_Deletion_Operation')) return [deleting ? [{ operation_id: 'op' }] : []];
    if (sql.includes('INSERT INTO Pending_Object_Deletion') || sql.startsWith('DELETE ')) {
      assert.deepEqual(args, [folderId, rotationId, job.generation]);
      assert.match(sql, /r\.rotation_generation = \? AND r\.status = 'STAGED'/);
      return [{ affectedRows: 0 }];
    }
    if (sql.includes("SET status = 'PENDING'")) {
      assert.deepEqual(args, [rotationId, job.generation, 'FAILED']);
      assert.match(sql, /executor_id = NULL, lease_expires_at = NULL, finished_at = NULL WHERE rotation_id = \? AND generation = \? AND status = \?$/);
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
  let recentReauth = false;
  const app = createApp({
    mysqlPool: pool,
    userService: {},
    authService: {
      async verifyFolderDeletionReauth() { return recentReauth; },
      async verifySession(token) {
        if (!['7', '8', '9'].includes(token)) return null;
        return { user: { id: token, accountType: 'STAFF' }, session: { csrfTokenHash } };
      },
    },
    auditService: { async record(entry) { audit.push(entry); } },
  });
  const request = createAppFetch(app);
  const post = async (userId, token = csrfToken, url = retryUrl, cookieToken = csrfToken) => {
    const response = await request(url, {
      method: 'POST',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${userId}; ${CSRF_COOKIE_NAME}=${cookieToken}`,
        ...(token && { 'x-csrf-token': token }),
      },
    });
    return { status: response.status, body: await response.json() };
  };
  const expectError = async (response, status, code) => {
    const result = await response;
    assert.equal(result.status, status);
    assert.equal(result.body.code, code);
  };

  await expectError(post('unknown'), 401, 'UNAUTHENTICATED');
  await expectError(post('7', ''), 403, 'CSRF_INVALID');
  await expectError(post('7', 'wrong', retryUrl, 'wrong'), 403, 'CSRF_INVALID');
  await expectError(post('7', csrfToken, '/api/v1/rotations/invalid/retry'), 400, 'INVALID_ROTATION_ID');
  await expectError(post('7'), 403, 'REAUTHENTICATION_REQUIRED');
  await expectError(post('7', csrfToken, `/api/v1/key-rotations/${rotationId}/retry`), 403, 'REAUTHENTICATION_REQUIRED');
  assert.deepEqual(events, []);
  recentReauth = true;
  await expectError(post('8'), 403, 'FORBIDDEN');
  await expectError(post('9'), 404, 'ROTATION_NOT_FOUND');
  currentPolicy += 1;
  await expectError(post('7'), 409, 'ROTATION_NOT_CURRENT');
  currentPolicy = job.policyVersion;
  latestRotationId = 'newer-job-under-same-policy';
  await expectError(post('7'), 409, 'ROTATION_NOT_CURRENT');
  latestRotationId = rotationId;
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
      if (sql.includes('SELECT rotation_id AS rotationId')) return [[{ rotationId }]];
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
      if (sql.includes('ownKeyId')) {
        assert.match(sql, /k.status IN \('ACTIVE', 'RETIRED', 'COMPROMISED'\)/);
        return [[{ revisionId: 'source', ownKeyId: sourceAvailable ? 'key' : null }]];
      }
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
