// Build a navigable source index, not a test coverage metric. Run from repo root.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const read = file => readFileSync(file, 'utf8');
const endpoints = 'src/api/endpoints.js';
const catalog = read(endpoints);
const output = 'docs/medkey/FUNCTION-EVIDENCE.md';
const guide = 'docs/medkey/SOURCE-MAP.md';
const links = (name, file, line) => `[${name}](../../${file}${line ? '#L' + line : ''})`;
const lineAt = (source, pos) => source.slice(0, pos).split('\n').length;
const normalize = path => path.replace(/\$\{\w+\}|:\w+/g, ':id').replace(/\/$/, '');
const sources = readdirSync('src', { recursive: true }).sort()
  .filter(f => /\.(jsx?|mjs)$/.test(f) && f !== 'api/endpoints.js')
  .map(f => ['src/' + f, read('src/' + f)]);
// Some functions are also used in search dialogs or pages no longer mounted by App.
const primaryCallers = {
  listFolders: 'src/pages/Folders.jsx',
  getFolder: 'src/pages/FolderDetail.jsx',
  getDocument: 'src/pages/DocumentDetails.jsx',
  listDocumentVersions: 'src/pages/VersionHistory.jsx',
  listRotations: 'src/services/rotation.js',
  getDashboardSummary: 'src/pages/Dashboard.jsx',
  listAdminUsers: 'src/pages/admin/Accounts.jsx',
  getAdminAnalytics: 'src/pages/admin/AdminOverview.jsx',
};
// For these operations the first match is a mock call or an unused default.
// Pin the live request by its arguments, never by a hard-coded line number.
const liveCalls = {
  createFolder: /api\.createFolder\(\{\s*folderId,[^}]*\bsignedPolicy\b/,
  createPolicyContext: /api\.createPolicyContext\(folder\.id, \{ action, \.\.\.target \}/,
  renewRotationLease: /await api\.renewRotationLease\(rotationId, generation,/,
  listRotationItems: /api\.listRotationItems\(rotationId, generation,/,
  submitRotationItemResult: /api\.submitRotationItemResult\(rotationId, item\.itemId, form, generation,/,
  commitRotation: /api\.commitRotation\(rotationId, \{ signature \}, generation,/,
};
const schema = readdirSync('backend/migrations').filter(f => f.endsWith('.sql'))
  .map(f => read('backend/migrations/' + f)).join('\n').replaceAll('`', '');
const routes = new Map();
function capture(name, method, path, pos) {
  const id = method + ' ' + normalize(path);
  if (!routes.has(id)) routes.set(id, { names: new Set(), line: lineAt(catalog, pos) });
  routes.get(id).names.add(name);
}
for (const match of catalog.matchAll(/\br\('([A-Z]+)', ['`]([^'`]+)['`]|rootGet\('([^']+)'\)/g)) {
  const name = [...catalog.slice(0, match.index).matchAll(/^(?:  (\w+):|const (\w+) =)/gm)].at(-1);
  capture(name[1] || name[2], match[1] || 'GET', match[2] || match[3], name.index);
}
for (const { names } of routes.values()) {
  if (names.has('listDevices')) names.add('listMyDevices');
}

// Resolve the method and local Express path for each mounted router. An explicit
// prefix also disambiguates identical subpaths such as GET / and POST /.
const handlers = new Map();
function mount(file, prefix = '', router = 'router') {
  const path = `backend/src/${file}.js`;
  const source = read(path);
  for (const m of source.matchAll(/\b(\w+)\.(get|post|put|delete|patch)\(\[?'([^']+)'/g)) {
    if (m[1] !== router) continue;
    const route = normalize(prefix + m[3].replace(/^\/api\/v1/, ''));
    handlers.set(m[2].toUpperCase() + ' ' + route, links('Express', path, lineAt(source, m.index)));
  }
}
mount('auth/auth-router', '/auth');
mount('users/users-router', '/users');
mount('users/admin-users-router', '/admin/users');
mount('admin/admin-analytics-router', '/admin/analytics');
mount('clinical/clinical-router');
mount('audit/audit-router', '/audit-events');
mount('devices/devices-router', '/users/me/devices');
mount('folders/folder-router', '/folders');
mount('documents/document-router');
mount('kmdm/registry/keys-router', '/users/me/keys');
mount('kmdm/rotations/mount-rotation-routes', '/key-rotations', 'rotations');
mount('kmdm/rotations/mount-rotation-routes', '/admin/key-rotations', 'adminRotations');
mount('kmdm/rotations/mount-rotation-routes', '', 'app');
mount('kmdm/rotations/rotation-work-router', '/key-rotations/:id');
for (const prefix of ['dashboard', 'operations', 'departments']) mount('server', '/' + prefix, prefix);
mount('server', '', 'app');

const groups = new Map();
function group(repository, suite, entries) {
  for (const [names, tables] of Object.entries(entries)) {
    for (const name of names.split(' ')) groups.set(name, { repository, suite, tables });
  }
}
group('auth/mysql-session-repository', 'auth-routes', {
  login: 'User User_Session User_Device Audit_Log',
  getCurrentUser: 'User User_Session',
  logout: 'User_Session Audit_Log',
  getCsrfToken: 'User_Session',
  reauthenticate: 'User User_Session Audit_Log',
});
group('users/mysql-user-repository', 'account-recovery', { changePassword: 'User User_Session Audit_Log' });
group('users/mysql-user-repository', 'audit-and-departments', {
  searchStaff: 'User Department', listDepartments: 'Department',
});
group('folders/mysql-folder-repository', 'mysql-folder-repository', {
  'listFolders getFolder': 'Treatment_Folder Folder_Membership Folder_Policy Folder_Rotation_Job',
  createFolder: 'Treatment_Folder Folder_Membership Folder_Policy User_Key',
  updateFolder: 'Treatment_Folder Folder_Membership',
  deleteFolder: 'Treatment_Folder Folder_Membership Folder_Deletion_Operation',
  getOperation: 'Folder_Deletion_Operation',
  listFolderMembers: 'Folder_Membership User',
  getDashboardSummary: 'Treatment_Folder Folder_Membership Document Document_Version',
});
group('kmdm/folder-membership-changes', 'folders', {
  createPolicyContext: 'Folder_Membership Folder_Policy Folder_Policy_Context',
  'addFolderMember changeFolderMemberRole revokeFolderMember': 'Folder_Policy_Context Folder_Membership Folder_Policy Folder_Rotation_Job User_Notification',
});
group('documents/mysql-document-repository', 'mysql-document-repository', {
  'listFolderDocuments getDocument listDocumentVersions': 'Folder_Membership Document Document_Version',
  createUploadContext: 'Upload_Context Folder_Membership User_Key Folder_Policy Document',
  'uploadDocument createDocumentVersion': 'Upload_Context Document Document_Version Crypto_Revision DEK_Envelope User_Notification',
  updateDocumentMetadata: 'Folder_Membership Document',
  deleteDocument: 'Document Document_Version Crypto_Revision DEK_Envelope Pending_Object_Deletion',
  'getVersionManifest downloadVersionCiphertext': 'Folder_Membership Document_Version Crypto_Revision DEK_Envelope User_Key',
});
group('kmdm/session-coordinator', 'mysql-folder-repository', {
  getFolderPolicy: 'Folder_Policy Folder_Membership User_Key',
  'getCurrentKeySession listKeySessions': 'Folder_Membership Folder_Policy Folder_Rotation_Job',
});
const registry = 'kmdm/registry/mysql-key-enrollment-repository';
group(registry, 'key-enrollment', {
  listMyKeys: 'User_Key DEK_Envelope Folder_Rotation_Job',
  registerPublicKey: 'User User_Key',
  activatePublicKey: 'User_Key Folder_Rotation_Job',
  'saveEncryptedKeyBackup getEncryptedKeyBackup': 'User_Key Audit_Log',
});
group(registry, 'key-backup-reprotection', { reprotectKeyBackups: 'User_Session User_Key Audit_Log' });
group(registry, 'mysql-key-compromise', { reportKeyCompromise: 'User_Key User_Session DEK_Envelope Folder_Rotation_Job' });
group('devices/mysql-device-repository', 'mysql-device-repository', {
  listDevices: 'User_Device', 'registerDevice revokeDevice': 'User_Device User_Session',
});
group('kmdm/rotations/jobs', 'audit-and-departments', {
  'listRotations getRotation': 'Folder_Rotation_Job Folder_Membership Folder_Policy',
  listAdminRotationsPage: 'Folder_Rotation_Job Document_Version Crypto_Revision',
});
group('kmdm/rotations/leases', 'audit-and-departments', {
  'claimRotation renewRotationLease': 'Folder_Rotation_Job Folder_Membership',
});
const rotation = 'kmdm/rotations/mysql-rotation-repository';
group(rotation, 'mysql-rotation-review', {
  renewRotationReviewLease: 'Folder_Rotation_Job Folder_Membership',
  listRotationItems: 'Folder_Rotation_Job Document_Version Crypto_Revision',
  'getRotationItemSource getStagedRotationItemResult submitRotationItemResult':
    'Folder_Rotation_Job Crypto_Revision DEK_Envelope User_Key Folder_Membership',
  commitRotation: 'Folder_Rotation_Job Crypto_Revision DEK_Envelope Pending_Object_Deletion',
});
group(rotation, 'rotation-rejection', { retryRotation: 'Folder_Rotation_Job Crypto_Revision DEK_Envelope Pending_Object_Deletion Audit_Log' });
group('audit/mysql-audit-repository', 'audit-and-departments', { listAuditEvents: 'Audit_Log' });
group('server', 'deployment-readiness', { getLiveness: '—', getReadiness: 'SELECT 1' });
group('clinical/mysql-clinical-repository', 'clinical-features', {
  globalSearch: 'Treatment_Folder Folder_Membership Document Document_Version',
  'listNotifications markNotificationRead markAllNotificationsRead': 'User_Notification Folder_Membership',
  listDocumentNotes: 'Document_Note Document Folder_Membership User',
  'createDocumentNote deleteDocumentNote': 'Document_Note Document Folder_Membership Audit_Log',
});
group('admin/admin-analytics-router', 'clinical-features', { getAdminAnalytics: 'User Department Audit_Log Folder_Rotation_Job' });
group('users/mysql-user-repository', 'admin-users', {
  'listAdminUsers createAdminUser getAdminUser updateAdminUser': 'User Department',
  updateAdminUserStatus: 'User User_Session',
});
group('users/mysql-user-repository', 'account-recovery', { adminResetUserPassword: 'User User_Session Audit_Log' });

const health = [...routes.keys()].filter(key => key.startsWith('GET /health/')).length;
const lines = [
  '# MedKey · Bằng chứng theo chức năng',
  '',
  'Xem [hướng dẫn tra mã theo câu hỏi và sơ đồ liên kết bảng](SOURCE-MAP.md) để đi thẳng đến hàm xử lý từng bước.',
  '',
  `[Danh sách API](../../src/api/endpoints.js) khai báo **${routes.size - health} cặp phương thức và đường dẫn nghiệp vụ** dưới \`/api/v1\` cùng **${health} kiểm tra sức khỏe** ở gốc. Gộp các hàm phân trang, bí danh và nhánh mock trùng đường dẫn. Mỗi \`:id\` đại diện một tham số tại vị trí tương ứng. [Đăng ký router](../../backend/src/server.js) và [KMDM](../../backend/src/kmdm/index.js) cho biết nơi gắn từng nhóm API.`,
  '',
  'Mỗi hàng dẫn tới khai báo FE, một nơi gọi tiêu biểu nếu tìm thấy, handler Express, mã xử lý dữ liệu và bộ test liên quan. Cột MySQL ghi các bảng chính trong luồng, kể cả tác vụ nền liên quan. File mã hóa nằm trong kho đối tượng. CSRF trước đăng nhập có thể được cấp qua cookie mà không truy vấn phiên.',
  '',
  'Đây là đối chiếu mã nguồn. Liên kết bộ test cùng nhóm chưa chứng minh từng API đã chạy trên MySQL. Xem [các ca kiểm thử thực tế và hợp đồng chữ ký](KMDM-CONTRACT.md). Dùng `npm run evidence:check` để kiểm tra hoặc `npm run evidence` để tạo lại sau khi cập nhật bảng ánh xạ.',
  '',
  '| API | Hàm FE | Nơi gọi | Backend | MySQL | Bộ test liên quan |',
  '| --- | --- | --- | --- | --- | --- |',
];
for (const [route, { names, line }] of routes) {
  const name = [...names][0];
  assert(groups.has(name), 'Missing evidence for ' + name);
  assert(handlers.has(route), 'Missing Express handler for ' + route);
  const { repository, tables, suite } = groups.get(name);
  const db = 'backend/src/' + repository + '.js';
  const test = 'backend/test/' + suite + '.test.js';
  assert(read(db).length && read(test).length);
  if (!['—', 'SELECT 1'].includes(tables)) {
    for (const table of tables.split(' ')) assert(schema.includes('CREATE TABLE ' + table + ' '), table);
  }
  const use = liveCalls[name] ?? new RegExp('\\bapi\\.(?:' + [...names].join('|') + ')\\b');
  const caller = sources.find(([file, source]) =>
    (!primaryCallers[name] || file === primaryCallers[name]) && use.test(source));
  if (primaryCallers[name] || liveCalls[name]) assert(caller, 'Missing primary caller for ' + name);
  let call = 'Chưa thấy lệnh gọi từ UI';
  if (caller) {
    const [file, source] = caller;
    if (liveCalls[name]) {
      const matches = [...source.matchAll(new RegExp(use, 'g'))];
      // Executors and reviewing Owners both page through the same rotation.
      const labels = name === 'listRotationItems' ? ['Chuẩn bị', 'Duyệt'] : [file.split('/').at(-1)];
      assert.equal(matches.length, labels.length, 'Check live callers for ' + name);
      call = matches.map((m, i) => links(labels[i], file, lineAt(source, m.index))).join(' · ');
    } else {
      call = links(file.split('/').at(-1), file, lineAt(source, source.search(use)));
    }
  } else if (name === 'getCsrfToken') call = links('client', 'src/api/client.js');
  else if (route.includes('/key-sessions')) call = links('Test API', 'test-e2e/kmdm-mock.mjs') + ' · chưa có lệnh gọi trực tiếp từ UI';
  else if (route.includes('/health/')) call = links('kiểm tra local', 'deploy/smoke.mjs');
  lines.push(`| \`${route}\` | ${links([...names].join(', '), endpoints, line)} | ${call} | ${handlers.get(route)} · ${links('xử lý', db)} | ${tables.replaceAll(/ (?=[A-Z])/g, ', ')} | ${links(suite, test)} |`);
}
// In the hand-written guide a code label with #L points to its declaration.
// Fail on missing or ambiguous names instead of silently jumping to a call.
const original = read(guide);
let count = 0;
const updated = original.replace(/\[([^\]\n]+)\]\(([^)\n]*)\)/g,
  (link, label, target) => {
    if (/^https?:\/\//.test(target) || target.startsWith('#')) return link;
    const [path, anchor] = target.split('#');
    const file = join(dirname(guide), path);
    assert(path && existsSync(file), 'Missing guide target: ' + link);
    if (!/\.(?:jsx?|mjs)$/.test(file)) return link;
    const name = /^`(\w+)`$/.exec(label)?.[1];
    if (!name && anchor === undefined) return link;
    assert(name && /^L[1-9]\d*$/.test(anchor), 'Invalid source link: ' + link);
    const source = read(file);
    const declaration = new RegExp(
      '^[ \\t]*(?:export (?:default )?)?(?:(?:async )?function ' + name + '\\(|const ' + name +
      ' =|(?:async )?' + name + '\\([^()]*\\) \\{)', 'gm');
    const matches = [...source.matchAll(declaration)];
    assert.equal(matches.length, 1, 'Expected one declaration of ' + name + ' in ' + file);
    count++;
    return link.replace(/#L\d+/, '#L' + lineAt(source, matches[0].index));
  });
assert(count, 'No source links in ' + guide);
for (const [file, result] of [[output, lines.join('\n') + '\n'], [guide, updated]]) {
  if (process.argv.includes('--check')) {
    assert(read(file) === result, file + ' is stale. Run npm run evidence and review the diff.');
  } else writeFileSync(file, result);
}
console.log(`Verified ${routes.size - health} API routes, ${health} health routes and ${count} source links.`);
