// Operates only on this Linux user's dedicated localhost database.
const fs = require('node:fs/promises');
const { randomBytes } = require('node:crypto');
const path = require('node:path');
const { parseEnv } = require('node:util');
const { createRequire } = require('node:module');
const { DEFAULT_SEED_ACCOUNTS, seedUsers } = require('../backend/scripts/seed-users.cjs');

async function setup(release, state) {
  const use = createRequire(path.resolve(release, 'backend/package.json'));
  const { applyMigrations } = use('./scripts/migrate.cjs');
  const mysql = use('mysql2/promise');
  const config = parseEnv(await fs.readFile(path.join(state, 'mysql.env'), 'utf8'));
  const db = {
    host: '127.0.0.1', port: 33306, user: 'medkey_local', database: 'medkey_local',
    password: config.MEDKEY_DB_PASSWORD, timezone: 'Z', multipleStatements: true,
  };
  if (!db.password) throw new Error('Missing local DB credential');
  const connection = await mysql.createConnection(db);
  try {
    const [[server]] = await connection.query('SELECT DATABASE() name, @@port port, @@bind_address bindAddress');
    if (server.name !== db.database || Number(server.port) !== db.port || server.bindAddress !== db.host) {
      throw new Error('Unexpected MySQL instance');
    }
    const { applied, totalFiles } = await applyMigrations(connection);
    console.log(`Local schema: ${totalFiles} migrations, ${applied.length} applied now.`);

    const [[counts]] = await connection.query(
      'SELECT (SELECT COUNT(*) FROM `User`) usersCount, (SELECT COUNT(*) FROM Department) deptCount',
    );
    // Never run the upserting demo seed against an existing set of accounts.
    if (Number(counts.usersCount) === 0 && Number(counts.deptCount) === 0) {
      const accounts = DEFAULT_SEED_ACCOUNTS.map((entry) => ({
        ...entry, devPassword: randomBytes(18).toString('base64url') + 'A1!',
      }));
      const credentials = accounts.filter((a) => a.accountStatus === 'ACTIVE')
        .map((a) => [a.fullName, a.accountType, a.email, a.devPassword].join('\t'));
      const accountFile = path.join(state, 'accounts.txt');
      await connection.beginTransaction();
      try {
        await seedUsers(connection, { accounts, env: {} });
        await fs.writeFile(accountFile, ['Họ tên\tLoại\tEmail\tMật khẩu ban đầu', ...credentials, ''].join('\n'),
          { flag: 'wx', mode: 0o600 });
        await connection.commit();
      } catch (err) {
        await connection.rollback();
        throw err;
      }
      console.log('Initial local sign-ins saved to', accountFile);
    }
    await fs.writeFile(path.join(state, 'app.env'), [
      'NODE_ENV=production', 'AUTH_MODE=session', 'COOKIE_SECURE=true', 'MEDKEY_LOCAL_RELEASE=1',
      `DB_HOST=${db.host}`, `DB_PORT=${db.port}`, `DB_NAME=${db.database}`, `DB_USER=${db.user}`,
      `DB_PASSWORD=${db.password}`, `STORAGE_DIR=${path.join(state, 'objects')}`, '',
    ].join('\n'), { mode: 0o600 });
  } finally {
    await connection.end();
  }
}

setup(process.argv[2], process.argv[3]).catch((error) => {
  console.error('Local setup failed', error.code || error.message);
  process.exitCode = 1;
});
