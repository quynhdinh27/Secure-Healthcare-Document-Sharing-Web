// Keep the permissions shape used by existing clients, with the same source
// of role decisions as the newer, opt-in capabilities response.
const { rolesForAction, hasFolderPermission } = require('../../../../shared/kmdm/policy.mjs');
const actions = ['read', 'renameFolder', 'upload', 'updateDocument', 'deleteDocument', 'deleteFolder', 'manageMembers'];

function getFolderPermissions(membership, readyForUpload) {
  const permissions = Object.fromEntries(actions.map(action => [action, hasFolderPermission(membership, action)]));
  permissions.upload &&= readyForUpload === true;
  return permissions;
}

function rolesFor(action) {
  return [...rolesForAction(action)];
}

module.exports = { getFolderPermissions, hasFolderPermission, rolesFor };
