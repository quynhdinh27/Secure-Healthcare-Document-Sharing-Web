const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const OBJECT_KEY = new RegExp(`^${UUID}/${UUID}$`);

function assertObjectKey(key) {
  if (typeof key !== 'string' || !OBJECT_KEY.test(key)) {
    throw Object.assign(new Error('Invalid object key'), { code: 'INVALID_OBJECT_KEY' });
  }
  return key;
}

module.exports = { assertObjectKey };
