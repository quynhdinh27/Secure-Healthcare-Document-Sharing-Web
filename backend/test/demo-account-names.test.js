const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createFakeMysql } = require('./helpers/fake-mysql');
const { DEFAULT_SEED_ACCOUNTS } = require('../scripts/seed-users.cjs');
const { devAdmin, devStaff } = require('../scripts/lib/demo-accounts.cjs');
const { renameDemoUsers } = require('../scripts/rename-demo-users.cjs');
const names = require('../../shared/demo-names.json');

test('both demo seed sets use unique Vietnamese names and preserve existing addresses', () => {
  for (const accounts of [DEFAULT_SEED_ACCOUNTS, [devAdmin, ...devStaff]]) {
    assert.equal(new Set(accounts.map((a) => a.fullName)).size, 16);
    assert.equal(new Set(accounts.map((a) => a.email)).size, 16);
    for (const { fullName } of accounts) {
      assert.match(fullName, /^\p{L}+( \p{L}+){2,3}$/u);
      assert.match(fullName, /[^\x00-\x7F]/);
    }
  }
  for (const { email, fullName } of DEFAULT_SEED_ACCOUNTS) {
    assert.equal(fullName, names[email.split('@')[0]]);
  }
  assert.equal(devAdmin.fullName, names.admin1);
  assert.equal(devStaff[0].fullName, names['doctor.cardio1']);
});

test('rename previews, skips custom or unrelated names and only updates the matching display name once', async () => {
  const rows = [
    { id: '300', email: 'admin1@hospital.local', fullName: 'System Admin One' },
    { id: '21', email: 'doctor.cardio1@hospital.local', fullName: 'Tên đã sửa' },
    { id: '31', email: 'DOCTOR.ONCO1@hospital.local', fullName: 'Dr. Oncology One' },
    { id: '47', email: 'staff02@medshare.test', fullName: 'Nhân viên 02' },
    { id: '49', email: 'staff03@medshare.test', fullName: 'Nhan vien 03' },
    { id: '53', email: 'admin2@hospital.local', fullName: names.admin2 },
  ];
  const { connection, events } = createFakeMysql((sql, params) => {
    if (sql.startsWith('SELECT')) {
      assert.equal(params.length, 32);
      assert.ok(params.includes('disabled.admin@hospital.local'));
      assert.ok(!params.includes('other@hospital.local'));
      events.push(sql.endsWith('FOR UPDATE') ? 'lock' : 'read');
      return [structuredClone(rows)];
    }
    assert.equal(sql, 'UPDATE `User` SET full_name = ? WHERE user_id = ? AND email = ? AND full_name = ?');
    const [newName, id, email, oldName] = params;
    const row = rows.find((r) => r.id === id && r.email === email && r.fullName === oldName);
    row.fullName = newName;
    events.push(id);
    return [{ affectedRows: 1 }];
  });

  assert.deepEqual(await renameDemoUsers(connection), { eligible: 2, updated: 0, current: 1, skipped: 3 });
  assert.deepEqual(events, ['begin', 'read', 'commit']);
  assert.equal((await renameDemoUsers(connection, { apply: true })).updated, 2);
  assert.deepEqual(events.slice(-5), ['begin', 'lock', '300', '47', 'commit']);
  assert.equal(rows[0].fullName, names.admin1);
  assert.equal(rows[3].fullName, devStaff[1].fullName);
  assert.deepEqual(await renameDemoUsers(connection, { apply: true }), { eligible: 0, updated: 0, current: 3, skipped: 3 });
});

test('a failed rename causes the whole transaction to roll back', async () => {
  const { connection, events } = createFakeMysql((sql) => {
    if (sql.startsWith('SELECT')) return [[{ id: '1', email: 'admin1@hospital.local', fullName: 'System Admin One' }]];
    return [{ affectedRows: 0 }];
  });
  await assert.rejects(renameDemoUsers(connection, { apply: true }), /changed during rename/);
  assert.deepEqual(events, ['begin', 'rollback']);
});
