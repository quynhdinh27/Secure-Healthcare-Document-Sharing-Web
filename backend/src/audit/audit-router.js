const { hasFolderPermission } = require('../kmdm/access-policy');
const express = require('express');
const { forbidden, unauthenticated, validationError } = require('../auth/auth-errors');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function parseBeforeCursor(raw) {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > 256 || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw validationError('Invalid before cursor.');
  }
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object'
        || typeof parsed.createdAt !== 'string' || Number.isNaN(Date.parse(parsed.createdAt))
        || typeof parsed.logId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(parsed.logId)) {
      throw new Error('bad cursor');
    }
    return { createdAt: parsed.createdAt, logId: parsed.logId };
  } catch {
    throw validationError('Invalid before cursor.');
  }
}

const ADMIN_SYSTEM_PREFIXES = [
  'ADMIN_',
  'ACCOUNT_',
  'AUTH_',
  'FOLDER_',
  'DOCUMENT_',
  'MEMBER_',
  'CIPHERTEXT_',
  'UNPUBLISHED_',
  'UNSTAGED_',
];

const ADMIN_SECURITY_KEY_TYPES = [
  'KEY_COMPROMISE_REPORTED',
  'KEY_RETIRED',
  'KEY_ROTATED',
  'ROTATION_STARTED',
  'ROTATION_CLAIMED',
  'ROTATION_ITEM_STAGED',
  'ROTATION_READY_FOR_OWNER',
  'ROTATION_COMMITTED',
  'ROTATION_RETRIED',
  'ROTATION_NOT_NEEDED',
];

const STAFF_HISTORY_TYPES = [
  'DOCUMENT_UPLOADED',
  'DOCUMENT_VERSION_ADDED',
  'DOCUMENT_DOWNLOADED',
  'CIPHERTEXT_SERVED',
  'DOCUMENT_METADATA_UPDATED',
  'DOCUMENT_DELETED',
  'DOCUMENT_NOTE_ADDED',
  'DOCUMENT_NOTE_DELETED',
  'FOLDER_CREATED',
  'FOLDER_UPDATED',
  'FOLDER_RENAMED',
  'FOLDER_DELETED',
  'FOLDER_DELETION_REQUESTED',
  'MEMBER_ADDED',
  'MEMBER_ROLE_CHANGED',
  'MEMBER_REVOKED',
];

function createAuditRouter({ auditService, folderRepository, authenticate }) {
  const router = express.Router();

  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    next();
  });

  if (authenticate) {
    router.use(authenticate);
  }

  const listPage = async (filters) => {
    if (typeof auditService.listEventsPage === 'function') {
      return auditService.listEventsPage(filters);
    }
    return { events: await auditService.listEvents(filters), nextCursor: null };
  };

  router.get('/', async function listAuditEvents(request, response) {
    if (!request.user?.id) {
      throw unauthenticated();
    }
    const { folderId, scope, category, limit, before } = request.query;
    for (const [name, value] of Object.entries({ folderId, scope, category, limit, before })) {
      if (value !== undefined && typeof value !== 'string') {
        throw validationError(`${name} must be a string.`);
      }
    }

    if (scope !== undefined && scope !== '' && scope !== 'admin' && scope !== 'history') {
      throw validationError('Unsupported audit scope.');
    }
    if (category !== undefined && category !== '' && category !== 'KEY' && category !== 'SYSTEM') {
      throw validationError('Unsupported audit category.');
    }
    if (scope === 'admin' && folderId !== undefined && folderId !== '') {
      throw validationError('scope=admin cannot be combined with folderId.');
    }
    if (scope === 'history' && ((folderId !== undefined && folderId !== '') || (category !== undefined && category !== ''))) {
      throw validationError('scope=history cannot be combined with folderId or category.');
    }
    if ((scope === undefined || scope === '') && category === 'SYSTEM') {
      throw validationError('category=SYSTEM is only supported for scope=admin.');
    }
    if (folderId !== undefined && folderId !== '' && category !== undefined && category !== '') {
      throw validationError('folderId cannot be combined with category.');
    }

    let parsedLimit = 100;
    if (limit !== undefined && limit !== '') {
      if (!/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > 200) {
        throw validationError('limit must be an integer between 1 and 200.');
      }
      parsedLimit = Number(limit);
    }
    const parsedBefore = parseBeforeCursor(before);

    const REDACTED_CLINICAL_DETAIL_KEYS = new Set([
      'folderName',
      'documentName',
      'title',
      'name',
      'oldName',
      'newName',
      'patientRef',
      'treatmentReference',
      'description',
      'noteBody',
      'body',
    ]);

    function stripClinicalDetails(details) {
      if (!details || typeof details !== 'object' || Array.isArray(details)) return details ?? null;
      const out = {};
      for (const [k, v] of Object.entries(details)) {
        if (REDACTED_CLINICAL_DETAIL_KEYS.has(k)) continue;
        out[k] = v;
      }
      return Object.keys(out).length > 0 ? out : null;
    }

    async function redactInactiveFolderLabels(page, userId) {
      if (!page || !Array.isArray(page.events) || typeof folderRepository?.findForUser !== 'function') {
        return page;
      }
      const membershipCache = new Map();
      const events = [];
      for (const ev of page.events) {
        if (!ev.folderId) {
          events.push(ev);
          continue;
        }
        let isActive = membershipCache.get(ev.folderId);
        if (isActive === undefined) {
          const entry = await folderRepository.findForUser(userId, ev.folderId).catch(() => null);
          isActive = hasFolderPermission(entry?.membership, 'read');
          membershipCache.set(ev.folderId, isActive);
        }
        if (isActive) {
          events.push(ev);
        } else {
          const copy = {
            ...ev,
            folderName: null,
            documentName: null,
            details: stripClinicalDetails(ev.details),
          };
          events.push(copy);
        }
      }
      return { ...page, events };
    }

    if (scope === 'admin') {
      if (request.user.accountType !== 'ADMIN' || request.user.accountStatus !== 'ACTIVE') {
        throw forbidden('Hospital Administrator role is required.');
      }
      if (category === 'KEY') {
        const page = await listPage({
          actionTypes: ADMIN_SECURITY_KEY_TYPES,
          adminRedacted: true,
          limit: parsedLimit,
          before: parsedBefore,
        });
        return response.status(200).json(page);
      }
      const actionPrefixes = category === 'SYSTEM'
        ? ADMIN_SYSTEM_PREFIXES
        : ['ADMIN_', 'ACCOUNT_'];
      const page = await listPage({
        actionPrefixes,
        adminRedacted: true,
        limit: parsedLimit,
        before: parsedBefore,
      });
      return response.status(200).json(page);
    }

    // R2-01: Hospital Administrators are isolated from clinical staff audit branches
    // (history, folder audit, and default staff activity).
    if (request.user.accountType === 'ADMIN') {
      throw forbidden('Hospital Administrators cannot access clinical audit records.');
    }
    if (request.user.accountStatus && request.user.accountStatus !== 'ACTIVE') {
      throw forbidden('Active hospital staff account is required.');
    }

    if (scope === 'history') {
      const page = await listPage({
        actorId: String(request.user.id),
        activeMemberUserId: String(request.user.id),
        actionTypes: STAFF_HISTORY_TYPES,
        limit: parsedLimit,
        before: parsedBefore,
      });
      return response.status(200).json(await redactInactiveFolderLabels(page, request.user.id));
    }

    if (folderId !== undefined && folderId !== '') {
      if (!UUID_REGEX.test(folderId)) {
        throw validationError('Invalid folderId.');
      }
      if (typeof folderRepository?.findForUser !== 'function') {
        return response.status(503).json({ code: 'FOLDER_SERVICE_UNAVAILABLE' });
      }
      const entry = await folderRepository.findForUser(request.user.id, folderId);
      if (!hasFolderPermission(entry?.membership, 'viewFolderActivity')) {
        throw forbidden('Only the folder Owner can view folder audit events.');
      }
      const page = await listPage({
        folderId,
        ownerUserId: String(request.user.id),
        limit: parsedLimit,
        before: parsedBefore,
      });
      return response.status(200).json(page);
    }

    const actionPrefixes = category === 'KEY'
      ? ['KEY_', 'ROTATION_', 'DEVICE_']
      : null;
    const page = await listPage({
      actorId: String(request.user.id),
      activeMemberUserId: String(request.user.id),
      actionPrefixes,
      limit: parsedLimit,
      before: parsedBefore,
    });
    return response.status(200).json(await redactInactiveFolderLabels(page, request.user.id));
  });

  return router;
}

module.exports = { createAuditRouter };
