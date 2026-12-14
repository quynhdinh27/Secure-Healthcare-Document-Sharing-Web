// Existing development databases may contain real work, rotated keys and changed
// passwords. Match the original fixture identities exactly, without re-seeding.
const { loadConfig, loadDotEnv } = require('../src/config');
const { DEFAULT_SEED_ACCOUNTS } = require('./seed-users.cjs');
const { devAdmin, devStaff } = require('./lib/demo-accounts.cjs');

const original = {
  'admin1': 'System Admin One',
  'admin2': 'System Admin Two',
  'doctor.cardio1': 'Dr. Cardiology One',
  'doctor.cardio2': 'Dr. Cardiology Two',
  'doctor.onco1': 'Dr. Oncology One',
  'doctor.onco2': 'Dr. Oncology Two',
  'nurse.cardio1': 'Nurse Cardiology One',
  'nurse.cardio2': 'Nurse Cardiology Two',
  'radiologist1': 'Dr. Radiology One',
  'radiologist2': 'Dr. Radiology Two',
  'pediatrician1': 'Dr. Pediatrics One',
  'pediatrician2': 'Dr. Pediatrics Two',
  'staff.general1': 'Staff General One',
  'staff.general2': 'Staff General Two',
  'disabled.staff': 'Disabled Staff Account',
  'disabled.admin': 'Disabled Admin Account',
};

const fixtures = new Map([
  ...DEFAULT_SEED_ACCOUNTS.map(({ email, fullName }) => [
    email, { previous: original[email.split('@')[0]], fullName },
  ]),
  [devAdmin.email, { previous: 'Quản trị viên bệnh viện', fullName: devAdmin.fullName }],
  ...devStaff.map(({ email, fullName }, index) => [
    email, { previous: `Nhân viên ${String(index + 1).padStart(2, '0')}`, fullName },
  ]),
]);

async function renameDemoUsers(connection, { apply = false } = {}) {
  const emails = [...fixtures.keys()];
  const counts = { eligible: 0, updated: 0, current: 0, skipped: 0 };
  await connection.beginTransaction();
  try {
    const [rows] = await connection.execute(
      'SELECT CAST(user_id AS CHAR) AS id, email, full_name AS fullName FROM `User`'
        + ` WHERE email IN (${emails.map(() => '?').join(', ')}) ORDER BY user_id${apply ? ' FOR UPDATE' : ''}`,
      emails,
    );
    for (const row of rows) {
      // MySQL compares these columns without regard to case or accents.
      // Only an exact match in JS is eligible for the one-time rename.
      const fixture = fixtures.get(row.email);
      if (fixture && row.fullName === fixture.fullName) {
        counts.current++;
        continue;
      }
      if (!fixture?.previous || !fixture.fullName || row.fullName !== fixture.previous) {
        counts.skipped++;
        continue;
      }
      counts.eligible++;
      if (!apply) continue;
      const [change] = await connection.execute(
        'UPDATE `User` SET full_name = ? WHERE user_id = ? AND email = ? AND full_name = ?',
        [fixture.fullName, row.id, row.email, row.fullName],
      );
      if (change.affectedRows !== 1) throw new Error('Account changed during rename');
      counts.updated++;
    }
    await connection.commit();
    return counts;
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}

async function main() {
  const flags = process.argv.slice(2);
  if (flags.length && (flags.length !== 1 || flags[0] !== '--apply')) {
    throw new Error('Usage: npm run rename:demo-users [-- --apply]');
  }
  loadDotEnv();
  const { db, nodeEnv } = loadConfig();
  if (nodeEnv === 'production') throw new Error('Demo renaming is disabled in production');
  const connection = await require('mysql2/promise').createConnection({ ...db, charset: 'utf8mb4' });
  try {
    const apply = flags.includes('--apply');
    const counts = await renameDemoUsers(connection, { apply });
    console.log(apply ? 'Demo names applied' : 'Preview only', db.database, counts);
  } finally {
    await connection.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { renameDemoUsers };
