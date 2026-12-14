import { requiredStrings } from '../encoding.js'

export const ROTATION_SOURCE_KEY = 'rotation-source'

// Keep non-extractable handles in this tab only. There is deliberately no
// IndexedDB fallback on read, even when upgrading an existing workstation.
const handles = new Map()

function id(userId, keyId, scope) {
  requiredStrings({ userId, keyId }, ['userId', 'keyId'])
  return JSON.stringify([userId, keyId, scope])
}

function assertLocalKey(key) {
  if (key?.type !== 'private' || key.extractable !== false) throw new TypeError('Expected a non-extractable private key')
}

export function clearSessionKeys() {
  handles.clear()
}

export async function saveLocalKey(userId, keyId, key, scope) {
  assertLocalKey(key)
  handles.set(id(userId, keyId, scope), key)
}

// Validate the whole pair before publishing either handle, without yielding.
export async function saveRecoveredKeys(userId, entries, isActive) {
  const pair = entries.map(({ keyId, privateKey }) => {
    assertLocalKey(privateKey)
    return [id(userId, keyId), privateKey]
  })
  if (!isActive()) throw new DOMException('Recovery cancelled', 'AbortError')
  for (const [key, handle] of pair) handles.set(key, handle)
}

export const loadLocalKey = async (userId, keyId, scope) => handles.get(id(userId, keyId, scope))
export const removeLocalKey = async (userId, keyId, scope) => handles.delete(id(userId, keyId, scope))

export async function loadRecipientKey(userId, keyId, { rotationSource = false } = {}) {
  return await loadLocalKey(userId, keyId)
    ?? (rotationSource ? loadLocalKey(userId, keyId, ROTATION_SOURCE_KEY) : null)
}

// Only delete legacy copies after verifying the corresponding encrypted backups.
// Never drop a different user's store or an unverified, potentially sole copy.
export async function discardLegacyHandles(userId, keyIds) {
  if (!keyIds.length || typeof indexedDB === 'undefined') return
  const name = 'medshare-crypto'
  try {
    if (indexedDB.databases && !(await indexedDB.databases()).some(db => db.name === name)) return
    await new Promise((resolve, reject) => {
      const request = indexedDB.open(name)
      // Older browsers cannot list databases. Avoid creating an empty one.
      request.onupgradeneeded = () => request.transaction.abort()
      request.onerror = () => request.error?.name === 'AbortError' ? resolve() : reject(request.error)
      request.onblocked = () => reject(new Error('Legacy key store blocked'))
      request.onsuccess = () => {
        const db = request.result
        try {
          if (!db.objectStoreNames.contains('privateKeys')) return resolve()
          const tx = db.transaction('privateKeys', 'readwrite')
          tx.onabort = () => reject(tx.error)
          tx.oncomplete = () => resolve()
          const store = tx.objectStore('privateKeys')
          for (const keyId of keyIds) {
            store.delete([userId, keyId])
            store.delete([userId, keyId, ROTATION_SOURCE_KEY])
          }
        } catch (error) {
          reject(error)
        } finally {
          db.close()
        }
      }
    })
  } catch {
    // Storage may be disabled. The in-memory vault must still work.
    console.warn('Could not clean up legacy browser keys. Cleanup will retry on the next unlock.')
  }
}
