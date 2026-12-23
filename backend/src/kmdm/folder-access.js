const { escape } = require('mysql2');
const {
  rolesForAction, hasFolderPermission, canDeleteNote, folderCapabilities,
} = require('../../../shared/kmdm/folder-role-permissions.mjs');

// Only static policy roles can enter SQL. User IDs and request values stay bound parameters.
function roleListSql(action) {
  const roles = rolesForAction(action);
  if (!roles.length) throw new Error('Unknown KMDM action');
  return roles.map((role) => escape(role)).join(', ');
}

function rolePredicateSql(action) {
  const list = roleListSql(action);
  return rolesForAction(action).length === 1 ? `= ${list}` : `IN (${list})`;
}

// Keep the permissions shape used by existing clients, with the same source
// of role decisions as the newer, opt-in capabilities response.
const actions = ['read', 'renameFolder', 'upload', 'updateDocument', 'deleteDocument', 'deleteFolder', 'manageMembers'];

function getFolderPermissions(membership, readyForUpload) {
  const permissions = Object.fromEntries(actions.map(action => [action, hasFolderPermission(membership, action)]));
  permissions.upload &&= readyForUpload === true;
  return permissions;
}

function presentFolder({ folder, membership, readyForUpload }, includeCapabilities, detail = false) {
  const result = { ...folder, role: membership.role };
  if (detail || includeCapabilities) {
    result.permissions = getFolderPermissions(membership, readyForUpload ?? folder.cryptoState === 'READY');
  }
  if (includeCapabilities) {
    result.capabilities = folderCapabilities({ folder, membership });
    if (readyForUpload === false) {
      result.capabilities.canUpload = false;
      result.capabilities.canUploadVersion = false;
    }
  }
  return result;
}

function createActiveStaffGuard({ requireExplicitType = false, requireExplicitStatus = false } = {}) {
  return function activeStaffGuard(request, response, next) {
    response.set('Cache-Control', 'no-store');
    if (!request.user?.id) {
      return response.status(401).json({ code: 'UNAUTHENTICATED', message: 'Authentication required.' });
    }
    const { accountType, accountStatus } = request.user;
    if (
      accountType === 'ADMIN'
      || (accountType && accountType !== 'STAFF')
      || (accountStatus && accountStatus !== 'ACTIVE')
      || (requireExplicitType && accountType !== 'STAFF')
      || (requireExplicitStatus && accountStatus !== 'ACTIVE')
    ) {
      return response.status(403).json({
        code: 'FORBIDDEN',
        message: 'Active clinical staff access is required.',
      });
    }
    return next();
  };
}

module.exports = {
  rolesForAction, roleListSql, rolePredicateSql, hasFolderPermission, canDeleteNote, folderCapabilities,
  getFolderPermissions, presentFolder, createActiveStaffGuard,
};
