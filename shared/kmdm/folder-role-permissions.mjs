// Pure KMDM rules, shared by Express, the mock API and the browser.
// Membership must come from an authenticated server-side lookup for real writes.
const owner = Object.freeze(['OWNER']);
const writers = Object.freeze([...owner, 'EDITOR']);
const members = Object.freeze([...writers, 'VIEWER']);
const nobody = Object.freeze([]);

const roles = {
  read: members,
  openDocument: members,
  upload: writers,
  uploadVersion: writers,
  renameFolder: writers,
  updateDocument: writers,
  addNote: writers,
  deleteOwnNote: writers,
  deleteAnyNote: owner,
  deleteFolder: owner,
  deleteDocument: owner,
  manageMembers: owner,
  viewFolderActivity: owner,
  viewKeySessionHistory: owner,
  prepareRotation: writers,
  commitRotation: owner,
  retryRotation: owner,
};

export function rolesForAction(action) {
  return typeof action === 'string' && Object.hasOwn(roles, action) ? roles[action] : nobody;
}

export function hasFolderPermission(membership, action) {
  return membership?.status === 'ACTIVE' && rolesForAction(action).includes(membership.role);
}

export function canDeleteNote(membership, userId, authorId) {
  return hasFolderPermission(membership, 'deleteAnyNote')
    || (userId != null && authorId != null && String(userId) === String(authorId)
      && hasFolderPermission(membership, 'deleteOwnNote'));
}

// These are folder-level decisions. A specific version, device or rotation
// can have additional requirements, rechecked on the server at commit time.
export function folderCapabilities({ membership, folder = {}, isAdmin = false } = {}) {
  const active = !isAdmin && folder != null && (folder.status === undefined || folder.status === 'ACTIVE');
  const ready = active && (folder.cryptoState === undefined || folder.cryptoState === 'READY');
  const allows = (action) => active && hasFolderPermission(membership, action);
  return {
    canUpload: ready && allows('upload'),
    canUploadVersion: ready && allows('uploadVersion'),
    canEditFolder: allows('renameFolder'),
    canDeleteFolder: allows('deleteFolder'),
    canAddMember: allows('manageMembers'),
    canManageMembers: allows('manageMembers'),
    canViewFolderActivity: allows('viewFolderActivity'),
    canEditDocument: allows('updateDocument'),
    canAddNote: allows('addNote'),
    canDeleteDocument: ready && allows('deleteDocument'),
    canOpenDocument: ready && allows('openDocument'),
    canPrepareRotation: allows('prepareRotation'),
    canCommitRotation: allows('commitRotation'),
  };
}
