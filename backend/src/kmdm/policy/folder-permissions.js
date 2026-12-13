const rolesByAction = {
  read: new Set(['OWNER', 'EDITOR', 'VIEWER']),
  renameFolder: new Set(['OWNER', 'EDITOR']),
  upload: new Set(['OWNER', 'EDITOR']),
  updateDocument: new Set(['OWNER', 'EDITOR']),
  deleteDocument: new Set(['OWNER']),
  deleteFolder: new Set(['OWNER']),
  manageMembers: new Set(['OWNER']),
};

function hasFolderPermission(membership, action) {
  return membership?.status === 'ACTIVE'
    && Object.hasOwn(rolesByAction, action)
    && rolesByAction[action].has(membership.role);
}

function getFolderPermissions(membership, readyForUpload) {
  const permissions = Object.fromEntries(Object.keys(rolesByAction).map(
    (action) => [action, hasFolderPermission(membership, action)],
  ));
  permissions.upload &&= readyForUpload === true;
  return permissions;
}

function rolesFor(action) {
  return Object.hasOwn(rolesByAction, action) ? [...rolesByAction[action]] : [];
}

module.exports = { getFolderPermissions, hasFolderPermission, rolesFor };
