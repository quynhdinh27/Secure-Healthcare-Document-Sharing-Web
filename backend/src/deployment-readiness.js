const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { getMigrationFiles } = require('../scripts/migrate.cjs');

async function probeStorage(storageDir) {
  // The deployment must supply this directory. Never create a missing mount.
  const probe = path.join(storageDir, `.medkey-ready-${randomUUID()}`);
  const handle = await fs.open(probe, 'wx', 0o600);
  try {
    await handle.writeFile('ok');
  } finally {
    try {
      await handle.close();
    } finally {
      await fs.unlink(probe);
    }
  }
}

function createDeploymentReadiness({ pool, storageDir, migrationsDir }) {
  return async function checkReady() {
    const required = await getMigrationFiles(migrationsDir);
    if (required.length === 0) throw new Error('No deployment migrations found');

    // Recheck the ledger on every request, including after database failover.
    const [rows] = await pool.query('SELECT filename FROM schema_migrations');
    const applied = new Set(rows.map(({ filename }) => filename));
    const missing = required.filter((file) => !applied.has(file));
    if (missing.length) throw new Error(`Missing migrations: ${missing.join(', ')}`);

    await probeStorage(storageDir);
  };
}

module.exports = { createDeploymentReadiness };
