const { hasFolderPermission, canDeleteNote } = require('../kmdm/access-policy');
const { randomUUID } = require('node:crypto');
const { normalizeNotificationOutput } = require('./mysql-clinical-repository');

function createInMemoryClinicalRepository({
  folders = [],
  memberships = [],
  documents = [],
  notifications = [],
  notes = [],
  usersById = new Map(),
  getFolders = null,
  getMemberships = null,
  getDocuments = null,
  folderRepository = null,
  documentRepository = null,
  userService = null,
} = {}) {
  // Keep direct references to passed collections so live mutations in tests or shared stores
  // take effect immediately; fall back to live folderRepository / documentRepository when wired.
  const notificationList = Array.isArray(notifications) ? notifications : [];
  const noteList = Array.isArray(notes) ? notes : [];

  function liveFolders() {
    return typeof getFolders === 'function' ? (getFolders() ?? []) : folders;
  }

  function liveMemberships() {
    return typeof getMemberships === 'function' ? (getMemberships() ?? []) : memberships;
  }

  function liveDocuments() {
    return typeof getDocuments === 'function' ? (getDocuments() ?? []) : documents;
  }

  async function resolveUserName(userId) {
    if (userId == null) return null;
    const entry = usersById instanceof Map
      ? usersById.get(String(userId))
      : usersById?.[String(userId)];
    if (entry) {
      return typeof entry === 'string' ? entry : (entry.fullName ?? entry.name ?? `Staff #${userId}`);
    }
    if (typeof userService?.getAdminUser === 'function') {
      const user = await userService.getAdminUser(String(userId)).catch(() => null);
      if (user?.fullName) return user.fullName;
    }
    return `Staff #${userId}`;
  }

  async function resolveActiveMembership(userId, folderId) {
    if (!userId || !folderId) return null;
    if (typeof folderRepository?.findForUser === 'function') {
      const entry = await folderRepository.findForUser(userId, folderId).catch(() => null);
      if (hasFolderPermission(entry?.membership, 'read')) {
        return {
          folderId,
          userId: String(userId),
          role: entry.membership.role,
          status: 'ACTIVE',
          folder: entry.folder ?? null,
        };
      }
      return null;
    }
    const m = liveMemberships().find(
      (item) => String(item.userId) === String(userId) && item.folderId === folderId && hasFolderPermission(item, 'read'),
    );
    return m ?? null;
  }

  async function resolveDocument(userId, documentId) {
    if (typeof documentRepository?.findDocumentForClinical === 'function') {
      return documentRepository.findDocumentForClinical(documentId);
    }
    const finder = documentRepository?.findDocumentForUser ?? documentRepository?.findForUser;
    if (typeof finder === 'function') {
      const found = await finder.call(documentRepository, userId, documentId).catch(() => null);
      if (found && !found.code && found.folderId) {
        return {
          documentId: found.documentId ?? documentId,
          folderId: found.folderId,
          documentName: found.documentName ?? found.title ?? 'Document',
          category: found.category ?? 'OTHER',
          currentVersionNumber: found.currentVersionNumber ?? 1,
          updatedAt: found.updatedAt ?? null,
        };
      }
      if (found?.code === 'FORBIDDEN') {
        return { code: 'FORBIDDEN' };
      }
      if (found?.code === 'NOT_FOUND' || found?.code === 'DOCUMENT_NOT_FOUND') {
        return null;
      }
    }
    if (typeof documentRepository?.findById === 'function') {
      const found = await documentRepository.findById(documentId).catch(() => null);
      if (found) return found;
    }
    return liveDocuments().find((d) => d.documentId === documentId) ?? null;
  }

  async function resolveFolderMeta(userId, folderId) {
    if (typeof folderRepository?.findForUser === 'function') {
      const entry = await folderRepository.findForUser(userId, folderId).catch(() => null);
      if (entry?.folder) return entry.folder;
    }
    return liveFolders().find((f) => f.folderId === folderId) ?? null;
  }

  async function isNotificationVisible(userId, notification) {
    if (!notification || String(notification.recipientUserId) !== String(userId)) return false;
    if (!notification.folderId) return true;
    const membership = await resolveActiveMembership(userId, notification.folderId);
    return Boolean(membership);
  }

  async function createNotification({
    recipientUserId,
    actorUserId = null,
    actorName = null,
    eventType,
    title,
    detail = null,
    folderId = null,
    documentId = null,
  }) {
    if (!recipientUserId || !eventType || !title) return null;
    const notificationId = randomUUID();
    const resolvedActor = actorName ?? (actorUserId == null ? null : await resolveUserName(actorUserId));
    notificationList.unshift({
      notificationId,
      recipientUserId: String(recipientUserId),
      actorUserId: actorUserId == null ? null : String(actorUserId),
      actorName: resolvedActor,
      eventType: String(eventType).slice(0, 64),
      title: String(title).slice(0, 255),
      detail: detail == null ? null : String(detail).slice(0, 500),
      folderId: folderId ?? null,
      documentId: documentId ?? null,
      isRead: false,
      readAt: null,
      createdAt: new Date().toISOString(),
    });
    return notificationId;
  }

  async function notifyFolderMembers({
    folderId,
    excludeUserId = null,
    actorUserId = null,
    actorName = null,
    eventType,
    title,
    detail = null,
    documentId = null,
  }) {
    let members = [];
    if (typeof folderRepository?.listMembersForUser === 'function' && actorUserId != null) {
      const list = await folderRepository.listMembersForUser(actorUserId, folderId).catch(() => null);
      if (Array.isArray(list)) {
        members = list.filter((m) => (m.status ?? 'ACTIVE') === 'ACTIVE');
      }
    } else {
      members = liveMemberships().filter((m) => m.folderId === folderId && m.status === 'ACTIVE');
    }
    for (const member of members) {
      if (excludeUserId != null && String(member.userId) === String(excludeUserId)) continue;
      await createNotification({
        recipientUserId: member.userId,
        actorUserId,
        actorName,
        eventType,
        title,
        detail,
        folderId,
        documentId,
      });
    }
  }

  async function notifyMemberChange({
    folderId,
    actorUserId,
    actorName = null,
    action,
    membershipId = null,
    targetUserId = null,
    role = null,
  }) {
    // R2-08: Prefer targetUserId captured inside the commit transaction; fall back to lookup only if omitted.
    let recipientId = targetUserId == null ? null : String(targetUserId);
    if (!recipientId && action !== 'ADD_MEMBER' && membershipId != null) {
      if (typeof folderRepository?.findMembershipById === 'function') {
        const m = await folderRepository.findMembershipById(folderId, membershipId).catch(() => null);
        recipientId = m ? String(m.userId) : null;
      } else {
        const m = liveMemberships().find(
          (x) => x.folderId === folderId && String(x.membershipId) === String(membershipId),
        );
        recipientId = m ? String(m.userId) : null;
      }
    }
    if (!recipientId || recipientId === String(actorUserId)) return;

    if (action === 'REVOKE_MEMBER') {
      // Generic account-level notice with ZERO clinical folder names.
      await createNotification({
        recipientUserId: recipientId,
        actorUserId,
        actorName,
        eventType: 'MEMBER_REVOKED',
        title: 'Folder access revoked',
        detail: 'Your access to a treatment folder was revoked.',
        folderId: null,
        documentId: null,
      });
      return;
    }

    const folder = await resolveFolderMeta(actorUserId, folderId);
    const folderName = folder?.name ?? 'treatment folder';
    const actor = actorName || (await resolveUserName(actorUserId)) || 'A folder owner';
    const roleLabel = role ? role[0] + role.slice(1).toLowerCase() : null;

    let eventType = 'MEMBER_ADDED';
    let title = `Added to ${folderName}`;
    let detail = roleLabel ? `${actor} granted ${roleLabel} access.` : `${actor} granted you access.`;
    if (action === 'CHANGE_ROLE') {
      eventType = 'MEMBER_ROLE_CHANGED';
      title = `Permission updated in ${folderName}`;
      detail = roleLabel ? `${actor} changed your role to ${roleLabel}.` : `${actor} updated your role.`;
    }
    await createNotification({
      recipientUserId: recipientId,
      actorUserId,
      actorName: actor,
      eventType,
      title,
      detail,
      folderId,
      documentId: null,
    });
  }

  return {
    createNotification,
    notifyFolderMembers,
    notifyMemberChange,

    async globalSearch(userId, query, limit = 20) {
      const trimmed = String(query ?? '').trim();
      if (!trimmed) {
        return { query: '', folders: [], documents: [] };
      }
      const needle = trimmed.toLowerCase();
      const safeLimit = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 20)));

      let accessibleFolders = [];
      if (typeof folderRepository?.listForUser === 'function') {
        const list = await folderRepository.listForUser(userId);
        accessibleFolders = (list ?? [])
          .filter((entry) => hasFolderPermission(entry?.membership, 'read') && entry?.folder)
          .map((entry) => ({ folder: entry.folder, membership: entry.membership }));
      } else {
        for (const f of liveFolders()) {
          const membership = await resolveActiveMembership(userId, f.folderId);
          if (membership) accessibleFolders.push({ folder: f, membership });
        }
      }

      const matchedFolders = accessibleFolders
        .filter(({ folder }) => [folder.name, folder.patientRef, folder.treatmentReference, folder.folderId]
          .some((val) => String(val ?? '').toLowerCase().includes(needle)))
        .sort((a, b) => String(b.folder.updatedAt ?? '').localeCompare(String(a.folder.updatedAt ?? '')))
        .slice(0, safeLimit)
        .map(({ folder, membership }) => ({
          folderId: folder.folderId,
          name: folder.name,
          patientRef: folder.patientRef ?? null,
          treatmentReference: folder.treatmentReference ?? null,
          role: membership.role,
          updatedAt: folder.updatedAt ?? null,
        }));

      const folderById = new Map(accessibleFolders.map(({ folder }) => [folder.folderId, folder]));
      let candidateDocs = [];
      const docLister = documentRepository?.listDocumentsForUser ?? documentRepository?.listForUser;
      if (typeof docLister === 'function') {
        for (const { folder } of accessibleFolders) {
          // R2-10: Enumerate all pages of folder documents so matches on page 2+ are never missed.
          let page = 1;
          const seenIds = new Set();
          for (let guard = 0; guard < 100; guard += 1) {
            const res = await docLister.call(documentRepository, userId, folder.folderId, { query: '', page }).catch(() => null);
            const docs = Array.isArray(res) ? res : (res?.documents ?? []);
            if (docs.length === 0) break;
            let added = 0;
            for (const d of docs) {
              const id = d.documentId ?? `${folder.folderId}:${candidateDocs.length}`;
              if (seenIds.has(id)) continue;
              seenIds.add(id);
              added += 1;
              candidateDocs.push({ ...d, folderId: d.folderId ?? folder.folderId });
            }
            if (Array.isArray(res)) break;
            const nextPage = res?.nextPage != null
              ? Number(res.nextPage)
              : (res?.hasMore ? page + 1 : null);
            if (!nextPage || nextPage <= page || added === 0) break;
            page = nextPage;
          }
        }
      } else {
        candidateDocs = liveDocuments().filter((d) => folderById.has(d.folderId));
      }

      const matchedDocs = candidateDocs
        .filter((d) => {
          const folder = folderById.get(d.folderId);
          return [d.documentName ?? d.title, d.category, folder?.patientRef, folder?.treatmentReference, folder?.name]
            .some((val) => String(val ?? '').toLowerCase().includes(needle));
        })
        .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
        .slice(0, safeLimit)
        .map((d) => {
          const folder = folderById.get(d.folderId);
          return {
            documentId: d.documentId,
            folderId: d.folderId,
            folderName: folder?.name ?? null,
            patientRef: folder?.patientRef ?? null,
            treatmentReference: folder?.treatmentReference ?? null,
            documentName: d.documentName ?? d.title,
            category: d.category,
            currentVersionNumber: d.currentVersionNumber ?? 1,
            updatedAt: d.updatedAt ?? null,
          };
        });

      return {
        query: trimmed,
        folders: matchedFolders,
        documents: matchedDocs,
      };
    },

    async listNotifications(userId, { limit = 30, unreadOnly = false } = {}) {
      const safeLimit = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 30)));
      const visible = [];
      for (const n of notificationList) {
        if (await isNotificationVisible(userId, n)) {
          visible.push(n);
        }
      }
      const unreadCount = visible.filter((n) => !n.isRead).length;
      const filtered = unreadOnly ? visible.filter((n) => !n.isRead) : visible;
      const sorted = [...filtered].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return {
        notifications: sorted.slice(0, safeLimit).map((n) => normalizeNotificationOutput(n)),
        unreadCount,
      };
    },

    async markNotificationRead(userId, notificationId) {
      const item = notificationList.find(
        (n) => n.notificationId === notificationId && String(n.recipientUserId) === String(userId),
      );
      if (!item) return null;
      if (!(await isNotificationVisible(userId, item))) return null;
      item.isRead = true;
      item.readAt ??= new Date().toISOString();
      return { notificationId, isRead: true };
    },

    async markAllNotificationsRead(userId) {
      let updated = 0;
      const now = new Date().toISOString();
      for (const n of notificationList) {
        if (!n.isRead && (await isNotificationVisible(userId, n))) {
          n.isRead = true;
          n.readAt = now;
          updated += 1;
        }
      }
      return { updated };
    },

    async listDocumentNotes(userId, documentId) {
      const doc = await resolveDocument(userId, documentId);
      if (!doc) return { code: 'DOCUMENT_NOT_FOUND' };
      if (doc.code === 'FORBIDDEN') return { code: 'FORBIDDEN' };
      const membership = await resolveActiveMembership(userId, doc.folderId);
      if (!membership) return { code: 'FORBIDDEN' };
      const rows = noteList
        .filter((n) => n.documentId === documentId && n.folderId === doc.folderId)
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));

      const out = [];
      for (const n of rows) {
        const authorMembership = await resolveActiveMembership(n.authorId, doc.folderId);
        out.push({
          noteId: n.noteId,
          documentId: n.documentId,
          folderId: n.folderId,
          authorId: String(n.authorId),
          authorName: n.authorName ?? (await resolveUserName(n.authorId)),
          authorRole: authorMembership?.role ?? null,
          body: n.body,
          createdAt: n.createdAt,
          canDelete: canDeleteNote(membership, userId, n.authorId),
        });
      }
      return { notes: out };
    },

    async createDocumentNote(userId, documentId, body, authorName = null, { recordAudit = null } = {}) {
      const doc = await resolveDocument(userId, documentId);
      if (!doc) return { code: 'DOCUMENT_NOT_FOUND' };
      if (doc.code === 'FORBIDDEN') return { code: 'FORBIDDEN' };
      const membership = await resolveActiveMembership(userId, doc.folderId);
      if (!hasFolderPermission(membership, 'addNote')) {
        return { code: 'FORBIDDEN' };
      }
      const folder = await resolveFolderMeta(userId, doc.folderId);
      const note = {
        noteId: randomUUID(),
        documentId: doc.documentId,
        folderId: doc.folderId,
        authorId: String(userId),
        authorName: authorName ?? (await resolveUserName(userId)),
        authorRole: membership.role,
        body,
        createdAt: new Date().toISOString(),
      };
      // R2-11: Commit audit BEFORE publishing the note so concurrent readers never observe an unaudited note.
      let audited = false;
      if (typeof recordAudit === 'function') {
        await recordAudit({ noteId: note.noteId, folderId: note.folderId, documentId: note.documentId });
        audited = true;
      }
      noteList.push(note);
      return {
        note: { ...note, canDelete: canDeleteNote(membership, userId, userId) },
        documentName: doc.documentName ?? doc.title,
        folderName: folder?.name ?? null,
        audited,
      };
    },

    rollbackCreateNote(noteId) {
      const idx = noteList.findIndex((n) => n.noteId === noteId);
      if (idx >= 0) noteList.splice(idx, 1);
    },

    async deleteDocumentNote(userId, documentId, noteId, { recordAudit = null } = {}) {
      const doc = await resolveDocument(userId, documentId);
      if (!doc) return { code: 'DOCUMENT_NOT_FOUND' };
      if (doc.code === 'FORBIDDEN') return { code: 'FORBIDDEN' };
      const membership = await resolveActiveMembership(userId, doc.folderId);
      if (!membership) return { code: 'FORBIDDEN' };
      const index = noteList.findIndex(
        (n) => n.noteId === noteId && n.documentId === documentId && n.folderId === doc.folderId,
      );
      if (index < 0) return { code: 'NOTE_NOT_FOUND' };
      const note = noteList[index];
      if (!canDeleteNote(membership, userId, note.authorId)) {
        return { code: 'FORBIDDEN' };
      }
      // R2-11: Commit audit BEFORE removing the note so concurrent readers never observe a transiently deleted note.
      let audited = false;
      if (typeof recordAudit === 'function') {
        await recordAudit({ noteId, folderId: doc.folderId, documentId: doc.documentId });
        audited = true;
      }
      const currentIndex = noteList.findIndex(
        (n) => n.noteId === noteId && n.documentId === documentId && n.folderId === doc.folderId,
      );
      if (currentIndex < 0) return { code: 'NOTE_NOT_FOUND' };
      const [removed] = noteList.splice(currentIndex, 1);
      return { deleted: true, folderId: doc.folderId, deletedNote: removed, audited };
    },

    rollbackDeleteNote(snapshot) {
      if (!snapshot) return;
      if (!noteList.some((n) => n.noteId === snapshot.noteId)) {
        noteList.push(snapshot);
      }
    },
  };
}

module.exports = { createInMemoryClinicalRepository };
