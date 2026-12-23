export { beginKeyEnrollment, answerKeyChallenge, finalizeLocalKey, restorePrivateKey } from './keys/enrollment.js'
export { saveLocalKey, loadLocalKey, removeLocalKey, clearSessionKeys } from './keys/storage.js'

// Mock protocol. The live API imports the document and signing modules directly.
export { signFolderPolicy, signInitialFolderPolicy, verifyFolderPolicy } from './mock/folder-policy.js'
export { prepareUpload } from './mock/upload.js'
export { openDocument } from './mock/download.js'
export { prepareRotationItem } from './mock/reencrypt-version.js'
export { prepareRotationCommit } from './mock/commit.js'
