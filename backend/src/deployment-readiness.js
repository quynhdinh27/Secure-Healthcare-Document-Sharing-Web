const { getMigrationFiles } = require('../scripts/migrate.cjs');

function createDeploymentReadiness({ pool, objectStorage, migrationsDir }) {
  return async function checkReady() {
    const required = await getMigrationFiles(migrationsDir);
    if (required.length === 0) throw new Error('No deployment migrations found');

    // Recheck the ledger on every request, including after database failover.
    const [rows] = await pool.query('SELECT filename FROM schema_migrations');
    const applied = new Set(rows.map(({ filename }) => filename));
    const missing = required.filter((file) => !applied.has(file));
    if (missing.length) throw new Error(`Missing migrations: ${missing.join(', ')}`);

    await objectStorage.probe();
  };
}

module.exports = { createDeploymentReadiness };
