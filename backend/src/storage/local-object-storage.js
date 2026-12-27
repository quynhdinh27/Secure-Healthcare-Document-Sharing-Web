const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { assertObjectKey } = require('./object-key');

// Development storage driver: one file per ciphertext object under rootDir.
// s3-object-storage.js implements the same put/get/delete/probe interface.
function createLocalObjectStorage({ rootDir }) {
  const root = path.resolve(rootDir);

  function resolveKey(key) {
    return path.join(root, ...assertObjectKey(key).split('/'));
  }

  return {
    async put(key, data) {
      const file = resolveKey(key);
      await fs.mkdir(path.dirname(file), { recursive: true });
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, data, { flag: 'wx' });
        await fs.rename(temporary, file);
      } catch (error) {
        await fs.rm(temporary, { force: true });
        throw error;
      }
    },
    async get(key) {
      return fs.readFile(resolveKey(key));
    },
    async delete(key) {
      await fs.rm(resolveKey(key), { force: true });
    },
    async probe() {
      // The deployment must supply this directory. Never create a missing mount.
      const probe = path.join(root, `.medkey-ready-${randomUUID()}`);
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
    },
  };
}

module.exports = { createLocalObjectStorage };
