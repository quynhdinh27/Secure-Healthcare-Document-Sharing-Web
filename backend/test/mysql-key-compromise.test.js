const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, randomUUID } = require('node:crypto');
const { createMysqlKeyEnrollmentRepository } = require('../src/kmdm/registry/mysql-key-enrollment-repository');
const { createApp } = require('../src/server');
const { createAppFetch } = require('./helpers/app-fetch');
const { createFakeMysql } = require('./helpers/fake-mysql');

function compromiseFixture() {
  const publicKeyJwk = generateKeyPairSync('rsa', { modulusLength: 3072 }).publicKey.export({ format: 'jwk' });
  const keys = new Map();
  const folderId = randomUUID();
  const unrelated = randomUUID();
  const deleted = randomUUID();
  const members = ['7', '8'];
  const revokedSessions = [];
  const jobs = [{ rotationId: randomUUID(), folderId, policyVersion: 3, status: 'IN_PROGRESS' }];
  const policyVersion = 3;

  function addKey(userId, status, { purpose = 'ENCRYPTION', exposed = true, backup = null } = {}) {
    const keyId = randomUUID();
    keys.set(keyId, { keyId, userId, purpose, status, publicKeyJwk, exposed, backup });
    return keyId;
  }

  const missingKey = () => members.some((userId) => ![...keys.values()].some(
    (row) => row.userId === userId && row.purpose === 'ENCRYPTION' && row.status === 'ACTIVE',
  ));
  const { pool, connection, events } = createFakeMysql((sql, args) => {
    if (sql.startsWith('SELECT user_id FROM `User`')) return [[{ userId: args[0] }]];
    if (sql.startsWith('SELECT session_id FROM User_Session')) {
      assert.match(sql, /revoked_at IS NULL AND expires_at > UTC_TIMESTAMP\(3\) FOR UPDATE/);
      return args[0] === 'active-session' ? [[{ session_id: args[0] }]] : [[]];
    }
    if (sql.startsWith('SELECT key_id AS keyId, purpose')) {
      assert.match(sql, /revoked_at AS revokedAt/);
      return [[...keys.values()].filter((row) => row.userId === args[0] && (!args[1] || row.keyId === args[1]))];
    }
    if (sql.startsWith('SELECT f.folder_id')) {
      assert.match(sql, /m\.user_id = \? AND m\.status = 'ACTIVE'/);
      assert.match(sql, /NOT EXISTS \(SELECT 1 FROM Folder_Deletion_Operation/);
      assert.match(sql, /ORDER BY f.folder_id FOR UPDATE/);
      return [members.includes(args[0]) ? [{ folderId }, { folderId: unrelated }] : []];
    }
    if (sql.startsWith('SELECT 1 AS affected')) {
      assert.match(sql, /e\.recipient_key_id = \? AND e\.recipient_user_id = \? AND d\.folder_id = \?/);
      assert.match(sql, /r\.status = 'ACTIVE'/);
      assert.deepEqual(
        [keys.get(args[0]).userId, args[2] === deleted], [args[1], false],
      );
      return args[2] === folderId && keys.get(args[0]).exposed ? [[{ affected: 1 }]] : [[]];
    }
    if (sql.startsWith('SELECT p.policy_version AS policyVersion')) {
      assert.match(sql, /ORDER BY p.policy_version DESC LIMIT 1/);
      assert.deepEqual(args, [folderId]);
      return [[{ policyVersion, missingKey: missingKey() }]];
    }
    if (sql.startsWith('SELECT DATE_FORMAT(TIMESTAMPADD')) {
      assert.deepEqual(args, [folderId, policyVersion]);
      assert.match(sql, /ORDER BY created_at DESC, rotation_id DESC LIMIT 1/);
      return [[{ nextCreatedAt: '2026-12-01 12:00:00.001000' }]];
    }
    if (sql.startsWith('SELECT rotation_id AS rotationId')) {
      assert.match(sql, /WHERE compromise_key_id = \?/);
      return [jobs.filter((job) => job.compromiseKeyId === args[0])];
    }
    if (sql.startsWith('UPDATE User_Key')) {
      const row = keys.get(args[0]);
      if (sql.includes("status = 'COMPROMISED'")) {
        assert.match(sql, /revoked_at = UTC_TIMESTAMP\(3\)/);
        Object.assign(row, { status: 'COMPROMISED', revokedAt: '2026-12-01T12:00:00.000Z', challenge: null });
      } else {
        assert.match(sql, /status = 'ACTIVE'/);
        row.status = 'ACTIVE';
      }
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith("UPDATE Folder_Rotation_Job SET status = 'CANCELLED'")) {
      assert.deepEqual(args, [folderId]);
      for (const job of jobs) {
        if (['PENDING', 'IN_PROGRESS', 'WAITING_FOR_CLIENT', 'WAITING_FOR_KEY', 'WAITING_FOR_OWNER'].includes(job.status)) {
          job.status = 'CANCELLED';
        }
      }
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('INSERT INTO Folder_Rotation_Job')) {
      assert.match(sql, /'KEY_COMPROMISE'/);
      assert.match(sql, /GREATEST\(UTC_TIMESTAMP\(3\), COALESCE\(\?, UTC_TIMESTAMP\(3\)\)\)/);
      const [rotationId, id, version, userId, status, compromiseKeyId, nextCreatedAt] = args;
      assert.deepEqual([id, version, userId, nextCreatedAt], [
        folderId, policyVersion, keys.get(compromiseKeyId).userId, '2026-12-01 12:00:00.001000',
      ]);
      jobs.push({ rotationId, folderId: id, policyVersion: version, status, compromiseKeyId });
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('SELECT ( SELECT latest.rotation_id')) {
      assert.match(sql, /ORDER BY latest.created_at DESC, latest.rotation_id DESC LIMIT 1/);
      return args[0] === folderId ? [[{ rotationId: jobs.at(-1).rotationId }]] : [[]];
    }
    if (sql.startsWith('UPDATE Folder_Rotation_Job AS j')) {
      assert.match(sql, /j.status = 'WAITING_FOR_KEY'/);
      assert.match(sql, /fm.status = 'ACTIVE' AND enc.key_id IS NULL/);
      assert.match(sql, /enc.purpose = 'ENCRYPTION' AND enc.status = 'ACTIVE'/);
      const job = jobs.at(-1);
      assert.deepEqual(args, [job.rotationId]);
      if (job.status === 'WAITING_FOR_KEY' && !missingKey()) job.status = 'PENDING';
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE User_Session')) {
      assert.match(sql, /WHERE user_id = \? AND revoked_at IS NULL/);
      assert.equal(args[0], 'KEY_COMPROMISE');
      revokedSessions.push(args[1]);
      return [{ affectedRows: 1 }];
    }
    assert.fail(sql);
  });

  function addReplacement(userId) {
    const keyId = addKey(userId, 'PENDING_VERIFICATION', { exposed: false });
    const response = Buffer.alloc(32, 1);
    Object.assign(keys.get(keyId), {
      challenge: { userId, keyId, purpose: 'ENC', expiresAt: new Date(Date.now() + 60_000).toISOString() },
      responseHash: createHash('sha256').update(response).digest('base64url'),
      backup: {},
    });
    return { keyId, response: response.toString('base64url') };
  }
  return { pool, connection, events, jobs, addKey, addReplacement, revokedSessions };
}

test('compromise keeps incident IDs stable and unlocks only the latest job once all active members have keys', async () => {
  const { pool, connection, jobs, addKey, revokedSessions, addReplacement } = compromiseFixture();
  const repository = createMysqlKeyEnrollmentRepository(pool);
  const firstKey = addKey('7', 'ACTIVE');
  const secondKey = addKey('8', 'ACTIVE');
  const retiredKey = addKey('7', 'RETIRED');
  const first = await repository.compromise('7', firstKey, {
    recordAudit: (rotationIds, executor) => {
      assert.equal(executor, connection);
      assert.deepEqual(rotationIds, [jobs[1].rotationId]);
      assert.deepEqual(revokedSessions, ['7']);
    },
  });
  assert.deepEqual(first, { keyId: firstKey, status: 'COMPROMISED', rotationIds: [jobs[1].rotationId] });
  assert.deepEqual(jobs.map((job) => job.status), ['CANCELLED', 'WAITING_FOR_KEY']);
  const second = await repository.compromise('8', secondKey);
  assert.deepEqual(jobs.map((job) => job.policyVersion), [3, 3, 3]);
  assert.deepEqual(jobs.map((job) => job.status), ['CANCELLED', 'CANCELLED', 'WAITING_FOR_KEY']);
  assert.deepEqual(second.rotationIds, [jobs[2].rotationId]);
  const repeat = () => assert.fail('A repeat must not create a new audit event');
  assert.deepEqual(await repository.compromise('7', firstKey, { recordAudit: repeat }), first);
  assert.deepEqual(revokedSessions, ['7', '8']);
  assert.equal(jobs.length, 3);

  for (const [userId, expected] of [['7', 'WAITING_FOR_KEY'], ['8', 'PENDING']]) {
    const { keyId, response } = addReplacement(userId);
    assert.deepEqual(await repository.activate(userId, keyId, response), { keyId, status: 'ACTIVE' });
    assert.equal(jobs.at(-1).status, expected);
    assert.equal(jobs[1].status, 'CANCELLED');
  }
  assert.deepEqual((await repository.compromise('7', retiredKey)).rotationIds, [jobs[3].rotationId]);
  assert.deepEqual(jobs.map((job) => job.status), ['CANCELLED', 'CANCELLED', 'CANCELLED', 'PENDING']);
  const history = (await repository.list('7')).find(({ keyId }) => keyId === firstKey);
  assert.equal(history.status, 'COMPROMISED');
  assert.equal(history.revokedAt, '2026-12-01T12:00:00.000Z');
});

test('compromise route validates ownership, CSRF, and reauthentication and audits only the first report', async () => {
  const { pool, connection, jobs, addKey, revokedSessions } = compromiseFixture();
  const repository = createMysqlKeyEnrollmentRepository(pool);
  const signer = addKey('7', 'ACTIVE', { purpose: 'SIGNING' });
  const pending = addKey('7', 'PENDING_VERIFICATION', { purpose: 'SIGNING' });
  const otherKey = addKey('8', 'RETIRED');
  const audit = [];
  const csrf = 'test-csrf';
  const request = createAppFetch(createApp({
    keyEnrollmentRepository: repository,
    userService: {},
    authService: {
      async verifySession(token) {
        if (!token) return null;
        return { user: { id: '7', sessionId: 'active-session', reauthenticated: token === 'reauth' },
          session: { csrfTokenHash: createHash('sha256').update(csrf).digest('hex') } };
      },
      verifyFolderDeletionReauth(req) { return req.user.reauthenticated; },
    },
    auditService: { async record(event, executor) { audit.push({ event, executor }); } },
  }));
  const report = async (keyId, session = 'reauth', csrfHeader = csrf) => {
    const response = await request(`/api/v1/users/me/keys/${keyId}/compromise`, {
      method: 'POST', headers: { cookie: `medshare_sid=${session}; medshare_csrf=${csrf}`, 'x-csrf-token': csrfHeader },
    });
    return { status: response.status, body: await response.json() };
  };
  assert.deepEqual(await report(signer, 'authenticated'), { status: 403, body: { code: 'REAUTHENTICATION_REQUIRED' } });
  assert.deepEqual(await report(signer, 'reauth', ''), { status: 403, body: { code: 'CSRF_INVALID', message: 'Invalid or missing CSRF token.' } });
  assert.deepEqual(await report(otherKey), { status: 404, body: { code: 'KEY_NOT_FOUND' } });
  assert.deepEqual(await report(signer), { status: 200, body: { keyId: signer, status: 'COMPROMISED', rotationIds: [] } });
  assert.deepEqual(await report(signer), { status: 200, body: { keyId: signer, status: 'COMPROMISED', rotationIds: [] } });
  assert.deepEqual(await report(pending), { status: 200, body: { keyId: pending, status: 'COMPROMISED', rotationIds: [] } });
  assert.equal(jobs.length, 1);
  assert.deepEqual(revokedSessions, ['7', '7']);
  assert.equal(audit.length, 2);
  assert.equal(audit[0].event.actionType, 'KEY_COMPROMISE_REPORTED');
  assert.equal(audit[0].event.targetId, signer);
  assert.equal(audit[0].executor, connection);
});

test('reauthenticated key owners may download encrypted backups after retirement or compromise', async () => {
  const { pool, addKey } = compromiseFixture();
  const repository = createMysqlKeyEnrollmentRepository(pool);
  const backup = { ciphertext: 'encrypted-fixture' };
  const active = addKey('7', 'ACTIVE', { backup });
  const retired = addKey('7', 'RETIRED', { backup });
  const compromised = addKey('7', 'COMPROMISED', { backup });
  const pending = addKey('7', 'PENDING_VERIFICATION', { backup });
  const noBackup = addKey('7', 'COMPROMISED');
  let reauthenticated = false;
  let currentUser = '7';
  const request = createAppFetch(createApp({
    keyEnrollmentRepository: repository,
    userService: {},
    authService: {
      async verifySession() { return { user: { id: currentUser }, session: {} }; },
      verifyFolderDeletionReauth() { return reauthenticated; },
    },
    auditService: { async record() {} },
  }));
  const get = (keyId) => request(`/api/v1/users/me/keys/${keyId}/backup`, { headers: { cookie: 'medshare_sid=test' } });
  assert.equal((await get(compromised)).status, 403);
  reauthenticated = true;
  for (const keyId of [active, retired, compromised]) {
    const response = await get(keyId);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(result.backup, backup);
    assert.equal(result.binding.userId, '7');
    assert.equal(result.binding.keyId, keyId);
  }
  assert.equal((await get(pending)).status, 404);
  assert.equal((await get(noBackup)).status, 404);
  currentUser = '8';
  assert.equal((await get(compromised)).status, 404);
});
