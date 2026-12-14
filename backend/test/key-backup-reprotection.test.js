const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, randomBytes, sign } = require('node:crypto');
const { test } = require('node:test');
const canonicalize = require('canonicalize');
const { createApp } = require('../src/server');
const { createMysqlKeyEnrollmentRepository } = require('../src/kmdm/registry/mysql-key-enrollment-repository');
const { createAppFetch } = require('./helpers/app-fetch');
const { createFakeMysql } = require('./helpers/fake-mysql');

const userId = '7';
const signer = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const recipient = generateKeyPairSync('rsa', { modulusLength: 3072 });
const digest = (backup) => createHash('sha256').update(canonicalize(backup)).digest('hex');
const random = (size) => randomBytes(size).toString('base64url');

// Ciphertexts are opaque to the server. Use a real P-256 proof over the exact
// request the browser sends, including a deliberately reversed key order.
function keyRow(keyId, purpose, { publicKey }) {
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  return {
    keyId, purpose: purpose === 'ENC' ? 'ENCRYPTION' : 'SIGNING',
    status: 'ACTIVE', publicKeyJwk: publicKey.export({ format: 'jwk' }),
    backup: {
      format: 'medshare-private-key-backup/v1', keyId, purpose, userId,
      publicKeyFingerprint: createHash('sha256').update(spki).digest('base64url'),
      kdf: { algorithm: 'Argon2id', memoryKiB: 65536, iterations: 3, parallelism: 4, length: 32, version: 19 },
      salt: random(16), nonce: random(12), ciphertext: random(128),
    },
  };
}

function replacement(rows, overrides = {}) {
  const entries = rows.map(({ keyId, backup }) => ({
    keyId, previousSha256: digest(backup),
    backup: { ...backup, format: 'medshare-private-key-backup/v2', salt: random(16), nonce: random(12), ciphertext: random(128) },
  }));
  const message = canonicalize({
    purpose: 'medkey/reprotect-backups/v1', userId,
    entries: entries.map(({ keyId, previousSha256, backup }) => ({
      keyId, previousSha256, nextSha256: digest(backup),
    })).reverse(),
    ...overrides,
  });
  const signature = sign('sha256', Buffer.from(message), { key: signer.privateKey, dsaEncoding: 'ieee-p1363' });
  return { entries, signature: signature.toString('base64url') };
}

function fixture() {
  const rows = [
    keyRow('ffffffff-ffff-4fff-8fff-ffffffffffff', 'SIGN', signer),
    keyRow('11111111-1111-4111-8111-111111111111', 'ENC', recipient),
  ];
  const session = { accountType: 'STAFF', reauthenticatedAt: 'fresh' };
  const audit = [];
  const { pool, connection, events } = createFakeMysql((sql, args) => {
    if (sql.startsWith('SELECT user_id FROM')) {
      assert.match(sql, /account_status = 'ACTIVE' FOR UPDATE/);
      assert.deepEqual(args, [userId]);
      events.push('user');
      return [[{ user_id: userId }]];
    }
    if (sql.includes('FROM User_Session AS s')) {
      assert.match(sql, /s.revoked_at IS NULL AND s.expires_at > UTC_TIMESTAMP\(3\) FOR UPDATE/);
      assert.deepEqual(args, ['sid', userId]);
      events.push('session');
      return [session.revoked ? [] : [session]];
    }
    if (sql.includes('FROM User_Key WHERE user_id = ? AND key_id = ?')) {
      return [rows.filter(({ keyId }) => keyId === args[1])];
    }
    if (sql.includes('AS backupFormat')) {
      assert.ok(sql.includes("JSON_UNQUOTE(JSON_EXTRACT(k.encrypted_backup, '$.format')) AS backupFormat"));
      assert.deepEqual(args, [userId]);
      return [rows.map((row) => ({ ...row, backupFormat: row.backup?.format }))];
    }
    if (sql.startsWith('SELECT key_id AS keyId')) {
      assert.match(sql, /WHERE user_id = \? AND status = 'ACTIVE' ORDER BY key_id FOR UPDATE/);
      assert.deepEqual(args, [userId]);
      events.push('keys');
      return [rows.filter(({ status }) => status === 'ACTIVE').reverse().map((row, i) => ({
        ...row, backup: i ? row.backup : JSON.stringify(row.backup),
      }))];
    }
    if (sql.startsWith('UPDATE User_Key SET encrypted_backup')) {
      const [encoded, id, keyId] = args;
      if (keyId) {
        assert.match(sql, /WHERE user_id = \? AND key_id = \? AND status = 'ACTIVE'/);
        assert.equal(id, userId);
        if (keyId === session.failUpdate) return [{ affectedRows: 0 }];
      }
      rows.find((row) => row.keyId === (keyId ?? id)).backup = JSON.parse(encoded);
      events.push('write');
      return [{ affectedRows: 1 }];
    }
    assert.fail(sql);
  });
  let before;
  connection.beginTransaction = async () => { before = structuredClone(rows); events.push('begin'); };
  connection.rollback = async () => { rows.splice(0, rows.length, ...before); events.push('rollback'); };
  const repository = createMysqlKeyEnrollmentRepository(pool);
  const request = createAppFetch(createApp({
    keyEnrollmentRepository: repository,
    userService: {},
    authService: {
      async verifySession(token) {
        if (!token) return null;
        return {
          user: {
            id: userId, sessionId: 'sid', accountStatus: 'ACTIVE', accountType: token === 'admin' ? 'ADMIN' : 'STAFF',
            reauthenticatedAt: token === 'stale' ? null : 'fresh',
          },
          session: { csrfTokenHash: createHash('sha256').update('csrf').digest('hex') },
        };
      },
      verifyFolderDeletionReauth(req) { return req.user.reauthenticatedAt === 'fresh'; },
    },
    auditService: {
      async record(entry, executor) {
        assert.equal(executor, connection);
        events.push('audit');
        audit.push(entry);
      },
    },
  }));
  async function post(body, token = 'staff', csrf = 'csrf') {
    const response = await request('/api/v1/users/me/keys/reprotect-backups', {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', cookie: `medshare_sid=${token}; medshare_csrf=csrf`, 'x-csrf-token': csrf },
    });
    return { status: response.status, ...await response.json() };
  }
  return { rows, session, events, audit, post, repository };
}

test('reprotection commits both active backups and one metadata-only audit, then rejects replay', async () => {
  const { rows, events, audit, post } = fixture();
  const input = replacement(rows);
  const original = structuredClone(rows);
  assert.deepEqual(await post(input), { status: 200, saved: true });
  assert.deepEqual(events, ['begin', 'user', 'session', 'keys', 'write', 'write', 'audit', 'commit', 'release']);
  assert.deepEqual(rows, original.map((row, i) => ({ ...row, backup: input.entries[i].backup })));
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actionType, 'KEY_BACKUPS_REPROTECTED');
  assert.equal(audit[0].actorId, userId);
  assert.deepEqual(audit[0].details, { keyIds: rows.map(({ keyId }) => keyId).reverse() });
  assert.doesNotMatch(JSON.stringify(audit), /signature|ciphertext|backup|password|passphrase/);
  assert.deepEqual(await post(input), { status: 409, code: 'KEY_BACKUP_CONFLICT' });
  assert.equal(audit.length, 1);
  assert.deepEqual(await post(replacement(rows)), { status: 200, saved: true });
});

test('reprotection requires staff, CSRF, live session and fresh reauthentication under lock', async () => {
  const { rows, session, post, events } = fixture();
  const input = replacement(rows);
  assert.equal((await post(input, '')).status, 401);
  assert.equal((await post(input, 'admin')).code, 'FORBIDDEN');
  assert.equal((await post(input, 'stale')).code, 'REAUTHENTICATION_REQUIRED');
  assert.equal((await post(input, 'staff', '')).code, 'CSRF_INVALID');
  assert.deepEqual(events, []);
  session.revoked = true;
  assert.deepEqual(await post(input), { status: 401, code: 'UNAUTHENTICATED' });
  assert.deepEqual(events, ['begin', 'user', 'session', 'rollback', 'release']);
  session.revoked = false;
  session.reauthenticatedAt = null;
  assert.deepEqual(await post(input), { status: 403, code: 'REAUTHENTICATION_REQUIRED' });
  session.accountType = 'ADMIN';
  assert.equal((await post(input)).code, 'FORBIDDEN');
  assert.ok(!events.includes('write'));
});

test('only the exact, signed, matching v2 pair may replace current encrypted backups', async () => {
  const { rows, post, events } = fixture();
  const { entries, signature } = replacement(rows);
  const [a, b] = entries;
  for (const badEntries of [[a], [a, a], [a, b, a], [null, b], [{ ...a, previousSha256: 'bad' }, b]]) {
    assert.deepEqual(await post({ entries: badEntries, signature }), { status: 400, code: 'INVALID_KEY_BACKUP' });
  }
  for (const invalid of [
    { userId: '8' }, { keyId: a.keyId }, { purpose: 'SIGN' }, { format: rows[1].backup.format },
    { publicKeyFingerprint: a.backup.publicKeyFingerprint }, { ciphertext: 'short' }, { extra: true },
    { ciphertext: rows[1].backup.ciphertext },
    { kdf: { ...b.backup.kdf, iterations: 1 } },
  ]) {
    const changed = [a, { ...b, backup: { ...b.backup, ...invalid } }];
    assert.equal((await post({ entries: changed, signature })).code, 'INVALID_KEY_BACKUP');
  }
  assert.equal((await post({ entries, signature: random(64) })).code, 'INVALID_KEY_PROOF');
  assert.equal((await post(replacement(rows, { userId: '8' }))).code, 'INVALID_KEY_PROOF');
  assert.equal((await post(replacement(rows, { purpose: 'different' }))).code, 'INVALID_KEY_PROOF');
  assert.equal((await post({ entries: [a, replacement(rows).entries[1]], signature })).code, 'INVALID_KEY_PROOF');
  assert.equal((await post({ entries: [a, { ...b, previousSha256: '0'.repeat(64) }], signature })).code, 'KEY_BACKUP_CONFLICT');
  rows[1].backup = null;
  assert.equal((await post({ entries, signature })).code, 'KEY_BACKUP_REQUIRED');
  for (const status of ['PENDING_VERIFICATION', 'COMPROMISED', 'RETIRED']) {
    rows[1].status = status;
    assert.equal((await post({ entries, signature })).code, 'KEY_BACKUP_CONFLICT');
  }
  assert.ok(!events.includes('write'));
});

test('a failed second write or audit rolls back both backups', async () => {
  const { rows, session, post, events, repository } = fixture();
  const input = replacement(rows);
  const before = structuredClone(rows);
  session.failUpdate = rows[1].keyId;
  assert.deepEqual(await post(input), { status: 409, code: 'KEY_BACKUP_CONFLICT' });
  assert.deepEqual(events.slice(-3), ['write', 'rollback', 'release']);
  assert.deepEqual(rows, before);
  session.failUpdate = null;
  await assert.rejects(repository.reprotectBackups(userId, input, {
    sessionId: 'sid', verifyReauth: () => true, recordAudit: () => { throw new Error('audit unavailable'); },
  }), /audit unavailable/);
  assert.deepEqual(events.slice(-4), ['write', 'write', 'rollback', 'release']);
  assert.deepEqual(rows, before);
});

test('pending enrollment can save v2, but PUT cannot bypass the proof for an active key', async () => {
  const { rows, repository } = fixture();
  const { keyId, backup } = replacement(rows).entries[0];
  assert.deepEqual(await repository.saveBackup(userId, keyId, backup), { error: 'KEY_NOT_PENDING' });
  rows[0].status = 'PENDING_VERIFICATION';
  assert.deepEqual(await repository.saveBackup(userId, keyId, backup), { saved: true });
  assert.deepEqual(rows[0].backup, backup);
});

test('the owner key list exposes only the supported backup format or null', async () => {
  const { rows, repository } = fixture();
  rows[1].backup = replacement(rows).entries[1].backup;
  const keys = await repository.list(userId);
  assert.deepEqual(keys.map((key) => key.backupFormat), rows.map((row) => row.backup.format));
  assert.doesNotMatch(JSON.stringify(keys), /"(backup|ciphertext|salt|nonce)"/);
  rows[0].backup = null;
  rows[1].backup.format = 'unknown';
  assert.deepEqual((await repository.list(userId)).map((key) => key.backupFormat), [null, null]);
});
