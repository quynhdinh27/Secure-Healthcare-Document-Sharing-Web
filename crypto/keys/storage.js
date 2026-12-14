// Compatibility entry point. Share the application's tab-scoped vault so
// signing out clears keys loaded through either public crypto entry point.
export { saveLocalKey, loadLocalKey, removeLocalKey, clearSessionKeys } from '../../src/crypto/keys/storage.js'
