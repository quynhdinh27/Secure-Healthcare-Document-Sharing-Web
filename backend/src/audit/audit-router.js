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

    if (scope !== undefined && scope !== '' && scope !== 'admin') {
      throw validationError('Unsupported audit scope.');
    }
    if (category !== undefined && category !== '' && category !== 'KEY') {
      throw validationError('Unsupported audit category.');
    }
    if (scope === 'admin' && ((folderId !== undefined && folderId !== '') || (category !== undefined && category !== ''))) {
      throw validationError('scope=admin cannot be combined with folderId or category.');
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

    if (scope === 'admin') {
      if (request.user.accountType !== 'ADMIN' || request.user.accountStatus !== 'ACTIVE') {
        throw forbidden('Hospital Administrator role is required.');
      }
      const page = await listPage({
        actionPrefixes: ['ADMIN_', 'ACCOUNT_'],
        limit: parsedLimit,
        before: parsedBefore,
      });
      return response.status(200).json(page);
    }

    if (folderId !== undefined && folderId !== '') {
      if (!UUID_REGEX.test(folderId)) {
        throw validationError('Invalid folderId.');
      }
      if (typeof folderRepository?.findForUser !== 'function') {
        return response.status(503).json({ code: 'FOLDER_SERVICE_UNAVAILABLE' });
      }
      const entry = await folderRepository.findForUser(request.user.id, folderId);
      if (entry?.membership?.status !== 'ACTIVE' || entry?.membership?.role !== 'OWNER') {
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
      actionPrefixes,
      limit: parsedLimit,
      before: parsedBefore,
    });
    return response.status(200).json(page);
  });

  return router;
}

module.exports = { createAuditRouter };
