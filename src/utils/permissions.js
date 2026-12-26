import { canDeleteNote, folderCapabilities, hasFolderPermission } from '../../shared/kmdm/folder-role-permissions.mjs';

export const RESTRICTED_REASON = {
  EDITOR_OR_OWNER: 'Requires Editor or Owner access',
  OWNER_ONLY: 'Owner only',
  ACCESS_UPDATING: 'Folder access is being updated',
  INACTIVE_FOLDER: 'This folder is no longer active',
  ACCESS_DENIED: 'You do not have permission for this action',
};

const enumValue = (value, fallback = '') => {
  if (value === undefined) return fallback;
  return typeof value === 'string' ? value.toUpperCase() : '';
};

export function normalizeRole(role) {
  return enumValue(role);
}

function membershipOf(folder) {
  return { role: normalizeRole(folder?.role), status: enumValue(folder?.membershipStatus, 'ACTIVE') };
}

export function canRemoveNote(folder, user, note) {
  return !user.isAdmin && enumValue(folder?.status, 'ACTIVE') === 'ACTIVE'
    && note?.canDelete === true && canDeleteNote(membershipOf(folder), user.id, note.authorId);
}

export function isOwner(role) {
  return normalizeRole(role) === 'OWNER';
}

export function isEditorOrOwner(role) {
  return hasFolderPermission({ role: normalizeRole(role), status: 'ACTIVE' }, 'upload');
}

/**
 * KMDM sets the upper bound even for a malformed response. Only a legacy
 * response with no capabilities field can use the shared policy on its own.
 */
export function getFolderCapabilities(folder, { isAdmin = false } = {}) {
  const membership = membershipOf(folder);
  const { role } = membership;
  const status = enumValue(folder?.status, 'ACTIVE');
  const cryptoState = enumValue(folder?.cryptoState, 'READY');
  const local = folderCapabilities({ membership, folder: { status, cryptoState }, isAdmin });
  const caps = { ...local };
  if (folder && Object.hasOwn(folder, 'capabilities')) {
    const server = folder.capabilities;
    const valid = server !== null && typeof server === 'object' && !Array.isArray(server);
    for (const key of Object.keys(caps)) {
      caps[key] = local[key] && valid && Object.hasOwn(server, key) && server[key] === true;
    }
  }

  // Older session APIs return permissions even without the opt-in capabilities.
  if (folder && Object.hasOwn(folder, 'permissions')) {
    const permissions = folder.permissions;
    for (const [cap, permission] of Object.entries({
      canUpload: 'upload', canUploadVersion: 'upload', canEditFolder: 'renameFolder',
      canEditDocument: 'updateDocument', canDeleteDocument: 'deleteDocument',
      canDeleteFolder: 'deleteFolder', canManageMembers: 'manageMembers', canAddMember: 'manageMembers',
    })) {
      caps[cap] &&= permissions?.[permission] === true;
    }
  }

  const member = !isAdmin && hasFolderPermission(membership, 'read');
  const owner = member && isOwner(role);
  const writer = member && isEditorOrOwner(role);
  const reason = (key, roleReason) => {
    if (caps[key]) return '';
    if (!member) return RESTRICTED_REASON.ACCESS_DENIED;
    if (roleReason) return roleReason;
    if (status !== 'ACTIVE') return RESTRICTED_REASON.INACTIVE_FOLDER;
    if (!local[key] && cryptoState !== 'READY') return RESTRICTED_REASON.ACCESS_UPDATING;
    return RESTRICTED_REASON.ACCESS_DENIED;
  };
  const requiresOwner = !owner && RESTRICTED_REASON.OWNER_ONLY;
  const requiresWriter = !writer && RESTRICTED_REASON.EDITOR_OR_OWNER;
  const openDocumentReason = reason('canOpenDocument');

  return {
    ...caps,
    role,
    isOwner: owner,
    isEditor: member && role === 'EDITOR',
    isViewer: member && role === 'VIEWER',
    isReady: status === 'ACTIVE' && cryptoState === 'READY',
    uploadReason: reason('canUpload', requiresWriter),
    uploadVersionReason: reason('canUploadVersion', requiresWriter),
    editFolderReason: reason('canEditFolder', requiresWriter),
    deleteFolderReason: reason('canDeleteFolder', requiresOwner),
    addMemberReason: reason('canAddMember', requiresOwner),
    manageMembersReason: reason('canManageMembers', requiresOwner),
    folderActivityReason: reason('canViewFolderActivity', requiresOwner),
    editDocumentReason: reason('canEditDocument', requiresWriter),
    addNoteReason: reason('canAddNote', requiresWriter),
    deleteDocumentReason: reason('canDeleteDocument', requiresOwner),
    openDocumentReason,
    documentBlock: caps.canOpenDocument ? null
      : openDocumentReason === RESTRICTED_REASON.ACCESS_UPDATING ? 'ROTATING' : 'FORBIDDEN',
  };
}
