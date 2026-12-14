const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMysqlDeviceRepository } = require('../src/devices/mysql-device-repository');
const { createMysqlSessionRepository } = require('../src/auth/mysql-session-repository');
const { createFakeMysql } = require('./helpers/fake-mysql');

test('MySQL locks the account and session when registering or revoking a device', async () => {
  const userId = '7';
  const device = { name: 'Ward', status: 'ACTIVE', createdAt: '2026-12-01', lastActiveAt: '2026-12-01' };
  let revoked = false;
  let linked = false;
  const { connection, pool, events } = createFakeMysql((sql, args, calls) => {
    if (sql.includes('FROM `User`') && sql.endsWith('FOR UPDATE')) {
      assert.deepEqual(args, [userId]);
      calls.push('lock user');
      return [[{ accountStatus: 'ACTIVE' }]];
    }
    if (sql.startsWith('SELECT device_id AS deviceId, user_agent')) {
      assert.deepEqual(args, [userId, 'session']);
      assert.match(sql, /revoked_at IS NULL AND expires_at > UTC_TIMESTAMP\(3\) FOR UPDATE/);
      calls.push('lock session');
      return [[{ deviceId: linked ? device.deviceId : null, userAgent: 'Test browser' }]];
    }
    if (sql.startsWith('INSERT INTO User_Device')) {
      const [deviceId, ownerId, tokenHash, name, userAgent] = args;
      assert.deepEqual([ownerId, tokenHash, name, userAgent], [userId, 'hashed-token', device.name, 'Test browser']);
      Object.assign(device, { deviceId });
      calls.push('insert device');
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE User_Session SET device_id')) {
      assert.deepEqual(args, [device.deviceId, 'session']);
      linked = true;
      calls.push('link session');
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE User_Device SET revoked_at')) {
      assert.deepEqual(args, [userId, device.deviceId]);
      assert.match(sql, /user_id = \? AND device_id = \? AND revoked_at IS NULL/);
      if (revoked) return [{ affectedRows: 0 }];
      calls.push('revoke device');
      revoked = true;
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE User_Session SET revoked_at')) {
      assert.match(sql, /revoke_reason = 'DEVICE_REVOKED' WHERE user_id = \? AND device_id = \? AND revoked_at IS NULL/);
      assert.deepEqual(args, [userId, device.deviceId]);
      calls.push('revoke linked sessions');
      return [{ affectedRows: 2 }];
    }
    if (sql.includes('FROM User_Device AS d')) {
      if (sql.includes('LEFT JOIN User_Session')) {
        assert.deepEqual(args, ['session', userId]);
        assert.match(sql, /d.user_id = \? AND d.revoked_at IS NULL/);
        return [revoked ? [] : [{ ...device, isCurrent: 1 }]];
      }
      assert.deepEqual(args, [device.deviceId]);
      return [[device]];
    }
    assert.fail(sql);
  });
  const repository = createMysqlDeviceRepository(pool);
  const registered = await repository.registerDevice({
    userId, sessionId: 'session', name: device.name, newTokenHash: 'hashed-token',
    record: (id, executor) => {
      assert.equal(executor, connection);
      assert.equal(id, device.deviceId);
      events.push('audit');
    },
  });
  assert.deepEqual(registered, { device: { ...device, isCurrent: true }, reuseToken: false });
  assert.deepEqual(events.splice(0), ['begin', 'lock user', 'lock session', 'insert device', 'link session', 'audit', 'commit', 'release']);
  assert.deepEqual(await repository.listDevices(userId, 'session'), [{ ...device, isCurrent: true }]);

  assert.deepEqual(await repository.revokeDevice({
    userId, sessionId: 'session', deviceId: device.deviceId,
    record: (executor) => {
      assert.equal(executor, connection);
      events.push('audit');
    },
  }), { revoked: true, currentSessionRevoked: true });
  assert.deepEqual(events, ['begin', 'lock user', 'lock session', 'revoke device', 'revoke linked sessions', 'audit', 'commit', 'release']);
  assert.deepEqual(await repository.listDevices(userId, 'session'), []);
});

test('MySQL session issuance rechecks the password under lock and binds only an active matching device', async () => {
  let passwordHash = 'new-hash';
  let deviceActive = true;
  const userId = '7';
  const { pool, events } = createFakeMysql((sql, args, calls) => {
    if (sql.includes('FROM `User`')) {
      assert.deepEqual(args, [userId]);
      assert.match(sql, /FOR UPDATE$/);
      calls.push('locked credentials');
      return [[{ accountStatus: 'ACTIVE', passwordHash }]];
    }
    if (sql.startsWith('SELECT device_id AS deviceId FROM User_Device')) {
      assert.deepEqual(args, [userId, 'hashed-device-token']);
      assert.match(sql, /user_id = \? AND client_token_hash = \? AND revoked_at IS NULL FOR UPDATE/);
      return [deviceActive ? [{ deviceId: 'device' }] : []];
    }
    if (sql.startsWith('INSERT INTO User_Session')) {
      assert.equal(args[7], deviceActive ? 'device' : null);
      calls.push('insert session');
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE User_Device SET last_active_at')) {
      assert.deepEqual(args, ['device']);
      calls.push('advance device activity');
      return [{ affectedRows: 1 }];
    }
    assert.fail(sql);
  });
  const repository = createMysqlSessionRepository(pool);
  const candidate = {
    userId, sessionId: 'session', tokenHash: 's', csrfTokenHash: 'c',
    expectedPasswordHash: 'old-hash', deviceTokenHash: 'hashed-device-token', ttlMs: 100_000,
  };
  assert.equal(await repository.createSession(candidate), null);
  assert.deepEqual(events.splice(0), ['begin', 'locked credentials', 'commit', 'release']);
  passwordHash = 'old-hash';
  assert.deepEqual(await repository.createSession(candidate), { sessionId: 'session', userId });
  assert.deepEqual(events.splice(0), ['begin', 'locked credentials', 'insert session', 'advance device activity', 'commit', 'release']);
  deviceActive = false;
  assert.deepEqual(await repository.createSession(candidate), { sessionId: 'session', userId });
  assert.deepEqual(events, ['begin', 'locked credentials', 'insert session', 'commit', 'release']);
});
