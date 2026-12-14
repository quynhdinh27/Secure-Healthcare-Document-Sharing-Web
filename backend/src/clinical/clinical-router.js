const { createActiveStaffGuard } = require('../kmdm/access-policy');
const express = require('express');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

function createClinicalRouter({
  authenticate,
  requireCsrf,
  clinicalRepository,
  auditService = null,
  requireExplicitStaffType = false,
} = {}) {
  const router = express.Router();
  const smallJson = express.json({ limit: '32kb' });

  const requireActiveStaff = createActiveStaffGuard({
    requireExplicitType: requireExplicitStaffType,
    requireExplicitStatus: requireExplicitStaffType,
  });

  function requireClinicalService(_request, response, next) {
    if (!clinicalRepository) {
      return response.status(503).json({ code: 'CLINICAL_SERVICE_UNAVAILABLE' });
    }
    return next();
  }

  const staffReadGuard = [
    ...(authenticate ? (Array.isArray(authenticate) ? authenticate : [authenticate]) : []),
    requireActiveStaff, requireClinicalService,
  ];
  const staffWriteGuard = [
    ...(authenticate ? (Array.isArray(authenticate) ? authenticate : [authenticate]) : []),
    ...(requireCsrf ? [requireCsrf] : []),
    requireActiveStaff, requireClinicalService,
  ];

  // 1. Global Search (Active Staff only)
  router.get('/search', staffReadGuard, async function globalSearch(request, response) {
    const rawQ = request.query.q;
    const rawLimit = request.query.limit;

    if (rawQ !== undefined && typeof rawQ !== 'string') {
      return response.status(400).json({ code: 'VALIDATION_ERROR', message: 'Query must be a string.' });
    }
    if (rawLimit !== undefined && typeof rawLimit !== 'string') {
      return response.status(400).json({ code: 'VALIDATION_ERROR', message: 'Limit must be an integer.' });
    }

    const q = (rawQ ?? '').trim();
    if (Array.from(q).length > 120) {
      return response.status(400).json({ code: 'VALIDATION_ERROR', message: 'Query must be at most 120 characters.' });
    }
    let limit = 20;
    if (rawLimit !== undefined && rawLimit !== '') {
      if (!/^[1-9][0-9]?$/.test(rawLimit) || Number(rawLimit) > 50) {
        return response.status(400).json({ code: 'VALIDATION_ERROR', message: 'Limit must be between 1 and 50.' });
      }
      limit = Number(rawLimit);
    }

    if (!q) {
      return response.status(200).json({ query: '', folders: [], documents: [] });
    }

    const result = await clinicalRepository.globalSearch(request.user.id, q, limit);
    return response.status(200).json(result);
  });

  // 2. Notifications (Active Staff only)
  router.get('/notifications', staffReadGuard, async function listNotifications(request, response) {
    const rawLimit = request.query.limit;
    const rawUnread = request.query.unreadOnly;

    if (rawLimit !== undefined && typeof rawLimit !== 'string') {
      return response.status(400).json({ code: 'VALIDATION_ERROR', message: 'Limit must be an integer.' });
    }
    if (rawUnread !== undefined && typeof rawUnread !== 'string') {
      return response.status(400).json({ code: 'VALIDATION_ERROR', message: 'unreadOnly must be a string.' });
    }

    let limit = 30;
    if (rawLimit !== undefined && rawLimit !== '') {
      if (!/^[1-9][0-9]?$/.test(rawLimit) || Number(rawLimit) > 50) {
        return response.status(400).json({ code: 'VALIDATION_ERROR', message: 'Limit must be between 1 and 50.' });
      }
      limit = Number(rawLimit);
    }

    let unreadOnly = false;
    if (rawUnread !== undefined && rawUnread !== '') {
      if (rawUnread !== '1' && rawUnread !== 'true' && rawUnread !== '0' && rawUnread !== 'false') {
        return response.status(400).json({ code: 'VALIDATION_ERROR', message: 'unreadOnly must be true or false.' });
      }
      unreadOnly = rawUnread === '1' || rawUnread === 'true';
    }

    const result = await clinicalRepository.listNotifications(request.user.id, { limit, unreadOnly });
    return response.status(200).json(result);
  });

  router.patch('/notifications/:notificationId/read', staffWriteGuard, async function markNotificationRead(request, response) {
    const { notificationId } = request.params;
    if (!isUuid(notificationId)) {
      return response.status(400).json({ code: 'INVALID_NOTIFICATION_ID', message: 'Invalid notification ID.' });
    }
    const updated = await clinicalRepository.markNotificationRead(request.user.id, notificationId);
    if (!updated) {
      return response.status(404).json({ code: 'NOTIFICATION_NOT_FOUND', message: 'Notification not found.' });
    }
    return response.status(200).json(updated);
  });

  router.post('/notifications/read-all', staffWriteGuard, async function markAllNotificationsRead(request, response) {
    const result = await clinicalRepository.markAllNotificationsRead(request.user.id);
    return response.status(200).json(result);
  });

  // 3. Clinical Notes on Documents (Active Staff only)
  router.get('/documents/:documentId/notes', staffReadGuard, async function listDocumentNotes(request, response) {
    const { documentId } = request.params;
    if (!isUuid(documentId)) {
      return response.status(400).json({ code: 'INVALID_DOCUMENT_ID', message: 'Invalid document ID.' });
    }
    const result = await clinicalRepository.listDocumentNotes(request.user.id, documentId);
    if (result.code === 'DOCUMENT_NOT_FOUND') return response.status(404).json(result);
    if (result.code === 'FORBIDDEN') return response.status(403).json(result);
    return response.status(200).json(result);
  });

  router.post('/documents/:documentId/notes', staffWriteGuard, smallJson, async function createDocumentNote(request, response) {
    const { documentId } = request.params;
    if (!isUuid(documentId)) {
      return response.status(400).json({ code: 'INVALID_DOCUMENT_ID', message: 'Invalid document ID.' });
    }
    const rawBody = request.body?.body;
    const trimmed = typeof rawBody === 'string' ? rawBody.trim() : '';
    const charLen = Array.from(trimmed).length;
    if (!trimmed || charLen > 2000) {
      return response.status(400).json({
        code: 'INVALID_NOTE_BODY',
        message: 'Clinical note must be between 1 and 2,000 characters.',
      });
    }

    const hasAuditWriter = typeof auditService?.record === 'function';
    if (!clinicalRepository.auditsInternally && !hasAuditWriter) {
      return response.status(503).json({
        code: 'AUDIT_SERVICE_UNAVAILABLE',
        message: 'Audit service is required for clinical note writes.',
      });
    }

    const recordCreateAudit = hasAuditWriter
      ? async ({ noteId, folderId, documentId: docId }) => {
        try {
          // Mandatory metadata-only audit (NEVER record clinical note body).
          await auditService.record({
            actorId: String(request.user.id),
            actionType: 'DOCUMENT_NOTE_ADDED',
            targetType: 'DOCUMENT_NOTE',
            targetId: noteId,
            folderId,
            documentId: docId,
            result: 'SUCCESS',
            details: { noteId },
            ipAddress: request.ip ?? null,
          });
        } catch (error) {
          const wrapped = new Error(`Audit write failed (DOCUMENT_NOTE_ADDED): ${error?.message ?? error}`);
          wrapped.code = 'AUDIT_WRITE_FAILED';
          throw wrapped;
        }
      }
      : null;

    let result;
    try {
      result = await clinicalRepository.createDocumentNote(
        request.user.id,
        documentId,
        trimmed,
        request.user.fullName ?? null,
        { ipAddress: request.ip ?? null, recordAudit: recordCreateAudit },
      );
    } catch (error) {
      if (error?.code === 'AUDIT_WRITE_FAILED') {
        console.error(error.message);
        return response.status(500).json({ code: 'AUDIT_WRITE_FAILED', message: 'Could not save clinical note.' });
      }
      throw error;
    }
    if (result.code === 'DOCUMENT_NOT_FOUND') return response.status(404).json(result);
    if (result.code === 'FORBIDDEN') return response.status(403).json(result);

    const { note, documentName, folderName } = result;
    if (!result.audited) {
      if (!recordCreateAudit) {
        if (typeof clinicalRepository.rollbackCreateNote === 'function') {
          clinicalRepository.rollbackCreateNote(note.noteId);
        }
        return response.status(503).json({
          code: 'AUDIT_SERVICE_UNAVAILABLE',
          message: 'Audit service is required for clinical note writes.',
        });
      }
      try {
        await recordCreateAudit({ noteId: note.noteId, folderId: note.folderId, documentId: note.documentId });
      } catch (error) {
        if (typeof clinicalRepository.rollbackCreateNote === 'function') {
          clinicalRepository.rollbackCreateNote(note.noteId);
        }
        console.error(error?.message ?? error);
        return response.status(500).json({ code: 'AUDIT_WRITE_FAILED', message: 'Could not save clinical note.' });
      }
    }

    if (typeof clinicalRepository.notifyFolderMembers === 'function') {
      const actor = request.user.fullName || note.authorName || 'A colleague';
      const docLabel = documentName || 'a clinical document';
      clinicalRepository.notifyFolderMembers({
        folderId: note.folderId,
        excludeUserId: request.user.id,
        actorUserId: request.user.id,
        actorName: actor,
        eventType: 'NOTE_ADDED',
        title: `New clinical note on ${docLabel}`,
        detail: folderName ? `${actor} added a note in ${folderName}.` : `${actor} added a clinical note.`,
        documentId: note.documentId,
      }).catch(() => {});
    }

    return response.status(201).json(note);
  });

  router.delete('/documents/:documentId/notes/:noteId', staffWriteGuard, async function deleteDocumentNote(request, response) {
    const { documentId, noteId } = request.params;
    if (!isUuid(documentId)) {
      return response.status(400).json({ code: 'INVALID_DOCUMENT_ID', message: 'Invalid document ID.' });
    }
    if (!isUuid(noteId)) {
      return response.status(400).json({ code: 'INVALID_NOTE_ID', message: 'Invalid note ID.' });
    }

    const hasAuditWriter = typeof auditService?.record === 'function';
    if (!clinicalRepository.auditsInternally && !hasAuditWriter) {
      return response.status(503).json({
        code: 'AUDIT_SERVICE_UNAVAILABLE',
        message: 'Audit service is required for clinical note writes.',
      });
    }

    const recordDeleteAudit = hasAuditWriter
      ? async ({ noteId: targetNoteId, folderId, documentId: docId }) => {
        try {
          await auditService.record({
            actorId: String(request.user.id),
            actionType: 'DOCUMENT_NOTE_DELETED',
            targetType: 'DOCUMENT_NOTE',
            targetId: targetNoteId,
            folderId: folderId ?? null,
            documentId: docId,
            result: 'SUCCESS',
            details: { noteId: targetNoteId },
            ipAddress: request.ip ?? null,
          });
        } catch (error) {
          const wrapped = new Error(`Audit write failed (DOCUMENT_NOTE_DELETED): ${error?.message ?? error}`);
          wrapped.code = 'AUDIT_WRITE_FAILED';
          throw wrapped;
        }
      }
      : null;

    let result;
    try {
      result = await clinicalRepository.deleteDocumentNote(
        request.user.id,
        documentId,
        noteId,
        { ipAddress: request.ip ?? null, recordAudit: recordDeleteAudit },
      );
    } catch (error) {
      if (error?.code === 'AUDIT_WRITE_FAILED') {
        console.error(error.message);
        return response.status(500).json({ code: 'AUDIT_WRITE_FAILED', message: 'Could not delete clinical note.' });
      }
      throw error;
    }
    if (result.code === 'DOCUMENT_NOT_FOUND') return response.status(404).json(result);
    if (result.code === 'NOTE_NOT_FOUND') return response.status(404).json(result);
    if (result.code === 'FORBIDDEN') return response.status(403).json(result);

    if (!result.audited) {
      if (!recordDeleteAudit) {
        if (typeof clinicalRepository.rollbackDeleteNote === 'function') {
          clinicalRepository.rollbackDeleteNote(result.deletedNote);
        }
        return response.status(503).json({
          code: 'AUDIT_SERVICE_UNAVAILABLE',
          message: 'Audit service is required for clinical note writes.',
        });
      }
      try {
        await recordDeleteAudit({ noteId, folderId: result.folderId ?? null, documentId });
      } catch (error) {
        if (typeof clinicalRepository.rollbackDeleteNote === 'function') {
          clinicalRepository.rollbackDeleteNote(result.deletedNote);
        }
        console.error(error?.message ?? error);
        return response.status(500).json({ code: 'AUDIT_WRITE_FAILED', message: 'Could not delete clinical note.' });
      }
    }

    return response.status(204).end();
  });

  return router;
}

module.exports = { createClinicalRouter };
