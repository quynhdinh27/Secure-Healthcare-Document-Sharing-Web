const express = require('express');

const ALLOWED_DAYS = new Set([7, 14, 30]);

function formatShortDate(date) {
  return date.toLocaleDateString('en-US', { month: 'short', day: '2-digit', timeZone: 'UTC' });
}

function buildDailyBuckets(days) {
  const buckets = [];
  const byDate = new Map();
  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const dt = new Date(todayUtc - offset * 86400000);
    const key = dt.toISOString().slice(0, 10);
    const entry = {
      date: key,
      label: formatShortDate(dt),
      logins: 0,
      uploads: 0,
      securityEvents: 0,
      failedEvents: 0,
    };
    buckets.push(entry);
    byDate.set(key, entry);
  }
  return { buckets, byDate, sinceIso: `${buckets[0].date} 00:00:00` };
}

function classifyEventCategory(actionType) {
  const t = String(actionType || '').toUpperCase();
  if (t.startsWith('ADMIN_') || t.startsWith('ACCOUNT_')) return 'accounts';
  if (t.startsWith('AUTH_')) return 'signIns';
  if (t.startsWith('DOCUMENT_') || t.startsWith('FOLDER_') || t.startsWith('CIPHERTEXT_')) return 'documents';
  if (t.startsWith('MEMBER_')) return 'permissions';
  if (t.startsWith('KEY_') || t.startsWith('ROTATION_') || t.startsWith('DEVICE_')) return 'security';
  return null;
}

// Canonical metric aggregation shared identically by MySQL and in-memory modes (F-19).
function createAnalyticsAccumulator(byDate) {
  const eventBreakdown = { accounts: 0, signIns: 0, documents: 0, permissions: 0, security: 0 };
  let totalLogins = 0;
  let failedLogins = 0;
  let documentUploads = 0;
  let compromiseIncidents = 0;

  return {
    add({ dayKey, actionType, result, count = 1 }) {
      const n = Number(count) || 0;
      if (n <= 0) return;
      const action = String(actionType || '').toUpperCase();
      const outcome = String(result || '').toUpperCase();
      const bucket = dayKey ? byDate.get(dayKey) : null;

      const cat = classifyEventCategory(action);
      if (cat) eventBreakdown[cat] += n;

      if (action === 'AUTH_LOGIN') {
        if (outcome === 'SUCCESS') {
          totalLogins += n;
          if (bucket) bucket.logins += n;
        } else if (outcome === 'FAILURE') {
          failedLogins += n;
        }
      }
      if (action === 'DOCUMENT_UPLOADED' || action === 'DOCUMENT_VERSION_ADDED') {
        documentUploads += n;
        if (bucket) bucket.uploads += n;
      }
      if (action === 'KEY_COMPROMISE_REPORTED') {
        compromiseIncidents += n;
      }
      if (cat === 'security' && bucket) {
        bucket.securityEvents += n;
      }
      if (outcome === 'FAILURE' && bucket) {
        bucket.failedEvents += n;
      }
    },
    summary() {
      return { eventBreakdown, totalLogins, failedLogins, documentUploads, compromiseIncidents };
    },
  };
}

function parseBeforeCursor(cursor) {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (parsed?.createdAt && parsed?.logId) return parsed;
  } catch {
    return null;
  }
  return null;
}

function createAdminAnalyticsRouter({
  authenticate,
  requireAdmin,
  mysqlPool = null,
  userService = null,
  auditService = null,
  folderRepository = null,
} = {}) {
  const router = express.Router();

  const guards = [
    ...(authenticate ? (Array.isArray(authenticate) ? authenticate : [authenticate]) : []),
    ...(requireAdmin ? [requireAdmin] : []),
  ];

  async function computeMysqlAnalytics(days) {
    const { buckets, byDate, sinceIso } = buildDailyBuckets(days);

    const [[userTotals]] = await mysqlPool.execute(`
      SELECT COUNT(*) AS totalAccounts,
             SUM(CASE WHEN account_status = 'ACTIVE' THEN 1 ELSE 0 END) AS activeAccounts,
             SUM(CASE WHEN account_status <> 'ACTIVE' THEN 1 ELSE 0 END) AS disabledAccounts,
             SUM(CASE WHEN account_type = 'STAFF' THEN 1 ELSE 0 END) AS staffAccounts,
             SUM(CASE WHEN account_type = 'ADMIN' THEN 1 ELSE 0 END) AS adminAccounts
      FROM \`User\`
    `);

    const [deptRows] = await mysqlPool.execute(`
      SELECT COALESCE(d.department_name, 'Unassigned') AS department,
             COUNT(*) AS count
      FROM \`User\` AS u
      LEFT JOIN Department AS d ON d.department_id = u.department_id
      GROUP BY COALESCE(d.department_name, 'Unassigned')
      ORDER BY count DESC, department ASC
    `);

    const [auditRows] = await mysqlPool.execute(`
      SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS dayKey,
             action_type AS actionType,
             result,
             COUNT(*) AS cnt
      FROM Audit_Log
      WHERE created_at >= ?
      GROUP BY dayKey, action_type, result
    `, [sinceIso]);

    const [[rotationTotals]] = await mysqlPool.execute(`
      SELECT SUM(CASE WHEN status IN ('PENDING', 'WAITING_FOR_KEY', 'WAITING_FOR_CLIENT', 'IN_PROGRESS', 'WAITING_FOR_OWNER', 'FAILED') THEN 1 ELSE 0 END) AS activeRotations,
             SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS completedRotations
      FROM Folder_Rotation_Job
    `);

    const acc = createAnalyticsAccumulator(byDate);
    for (const row of auditRows) {
      acc.add({
        dayKey: row.dayKey,
        actionType: row.actionType,
        result: row.result,
        count: Number(row.cnt ?? 0),
      });
    }
    const { eventBreakdown, totalLogins, failedLogins, documentUploads, compromiseIncidents } = acc.summary();

    return {
      days,
      totals: {
        totalAccounts: Number(userTotals?.totalAccounts ?? 0),
        activeAccounts: Number(userTotals?.activeAccounts ?? 0),
        disabledAccounts: Number(userTotals?.disabledAccounts ?? 0),
        staffAccounts: Number(userTotals?.staffAccounts ?? 0),
        adminAccounts: Number(userTotals?.adminAccounts ?? 0),
        totalLogins,
        failedLogins,
        documentUploads,
        activeRotations: Number(rotationTotals?.activeRotations ?? 0),
        completedRotations: Number(rotationTotals?.completedRotations ?? 0),
        compromiseIncidents,
      },
      dailySeries: buckets,
      eventBreakdown,
      departmentDistribution: deptRows.map((row) => ({
        department: row.department,
        count: Number(row.count ?? 0),
      })),
    };
  }

  async function computeInMemoryAnalytics(days) {
    const { buckets, byDate } = buildDailyBuckets(days);
    const cutoffMs = Date.parse(`${buckets[0].date}T00:00:00.000Z`);

    // F-18: Follow every page of users (never truncate at 100).
    const allUsers = [];
    if (typeof userService?.listAdminUsers === 'function') {
      let page = 1;
      for (;;) {
        const res = await userService.listAdminUsers({ page, pageSize: 100 });
        const batch = res?.users ?? [];
        if (batch.length === 0) break;
        allUsers.push(...batch);
        const totalPages = res?.pagination?.totalPages ?? 1;
        if (page >= totalPages || batch.length < 100) break;
        page += 1;
      }
    }

    const deptCounts = new Map();
    for (const u of allUsers) {
      const dept = u.departmentName || (u.accountType === 'ADMIN' ? 'IT' : 'Unassigned');
      deptCounts.set(dept, (deptCounts.get(dept) ?? 0) + 1);
    }

    // F-18: Follow every audit cursor page until the cutoff timestamp (never truncate at 200).
    const events = [];
    if (typeof auditService?.listEventsPage === 'function') {
      let before = null;
      for (;;) {
        const page = await auditService.listEventsPage({ limit: 200, before });
        const batch = page?.events ?? [];
        if (batch.length === 0) break;
        let reachedCutoff = false;
        for (const ev of batch) {
          const ts = Date.parse(ev.createdAt ?? ev.occurredAt ?? '');
          if (Number.isFinite(ts) && ts < cutoffMs) {
            reachedCutoff = true;
            break;
          }
          events.push(ev);
        }
        if (reachedCutoff || !page.nextCursor) break;
        before = parseBeforeCursor(page.nextCursor);
        if (!before) break;
      }
    } else if (typeof auditService?.listEvents === 'function') {
      const batch = await auditService.listEvents({ limit: 200 });
      // R2-13: Do not silently return truncated totals if the non-paged compatibility source hits its 200-row cap.
      if (Array.isArray(batch) && batch.length >= 200) {
        const err = new Error('Audit source does not support complete analytics aggregation.');
        err.status = 503;
        err.code = 'ANALYTICS_SOURCE_INCOMPLETE';
        throw err;
      }
      for (const ev of batch ?? []) {
        const ts = Date.parse(ev.createdAt ?? ev.occurredAt ?? '');
        if (Number.isFinite(ts) && ts < cutoffMs) continue;
        events.push(ev);
      }
    }

    const acc = createAnalyticsAccumulator(byDate);
    for (const ev of events) {
      const ts = Date.parse(ev.createdAt ?? ev.occurredAt ?? '');
      const dayKey = Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : null;
      acc.add({
        dayKey,
        actionType: ev.actionType ?? ev.type,
        result: ev.result,
        count: 1,
      });
    }
    const { eventBreakdown, totalLogins, failedLogins, documentUploads, compromiseIncidents } = acc.summary();

    // F-18: Follow every page of rotations (never truncate at page 1).
    let activeRotations = 0;
    let completedRotations = 0;
    if (typeof folderRepository?.listAllRotationsForAdmin === 'function') {
      let page = 1;
      for (;;) {
        const rotRes = await folderRepository.listAllRotationsForAdmin(page);
        const batch = rotRes?.rotations ?? [];
        for (const rot of batch) {
          if (rot.status === 'COMPLETED') completedRotations += 1;
          else if (['PENDING', 'WAITING_FOR_KEY', 'WAITING_FOR_CLIENT', 'IN_PROGRESS', 'WAITING_FOR_OWNER', 'FAILED'].includes(rot.status)) {
            activeRotations += 1;
          }
        }
        if (!rotRes?.nextPage || rotRes.nextPage <= page) break;
        page = rotRes.nextPage;
      }
    }

    return {
      days,
      totals: {
        totalAccounts: allUsers.length,
        activeAccounts: allUsers.filter((u) => u.accountStatus === 'ACTIVE').length,
        disabledAccounts: allUsers.filter((u) => u.accountStatus !== 'ACTIVE').length,
        staffAccounts: allUsers.filter((u) => u.accountType !== 'ADMIN').length,
        adminAccounts: allUsers.filter((u) => u.accountType === 'ADMIN').length,
        totalLogins,
        failedLogins,
        documentUploads,
        activeRotations,
        completedRotations,
        compromiseIncidents,
      },
      dailySeries: buckets,
      eventBreakdown,
      departmentDistribution: [...deptCounts.entries()]
        .map(([department, count]) => ({ department, count }))
        .sort((a, b) => b.count - a.count || a.department.localeCompare(b.department)),
    };
  }

  router.get('/', guards, async function getAdminAnalytics(request, response) {
    response.set('Cache-Control', 'no-store');
    if (!request.user?.id) {
      return response.status(401).json({ code: 'UNAUTHENTICATED', message: 'Authentication required.' });
    }
    if (request.user.accountType !== 'ADMIN' || request.user.accountStatus !== 'ACTIVE') {
      return response.status(403).json({ code: 'FORBIDDEN', message: 'Hospital Administrator role is required.' });
    }

    const rawDays = request.query.days;
    if (rawDays !== undefined && typeof rawDays !== 'string') {
      return response.status(400).json({ code: 'VALIDATION_ERROR', message: 'days must be 7, 14, or 30.' });
    }
    let days = 14;
    if (rawDays !== undefined && rawDays !== '') {
      // R2-17: Exact integer-string match shared with mock.js (rejects '7.0', '07', etc.).
      if (!/^(7|14|30)$/.test(rawDays)) {
        return response.status(400).json({ code: 'VALIDATION_ERROR', message: 'days must be 7, 14, or 30.' });
      }
      days = Number(rawDays);
    }

    try {
      const data = mysqlPool
        ? await computeMysqlAnalytics(days)
        : await computeInMemoryAnalytics(days);
      return response.status(200).json(data);
    } catch (err) {
      if (err?.code === 'ANALYTICS_SOURCE_INCOMPLETE') {
        return response.status(503).json({
          code: 'ANALYTICS_SOURCE_INCOMPLETE',
          message: err.message,
        });
      }
      throw err;
    }
  });

  return router;
}

module.exports = { createAdminAnalyticsRouter };
