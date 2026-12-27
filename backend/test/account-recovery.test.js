const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/server');
const { createInMemoryUserRepository } = require('../src/users/in-memory-user-repository');
const { createInMemorySessionRepository } = require('../src/auth/in-memory-session-repository');
const { createInMemoryAuditRepository } = require('../src/audit/in-memory-audit-repository');
const { createAuditService } = require('../src/audit/audit-service');
const { createAuthService } = require('../src/auth/auth-service');
const { createUserService } = require('../src/users/user-service');
const { createAppFetch } = require('./helpers/app-fetch');

const devicesUrl = '/api/v1/users/me/devices';
const meUrl = '/api/v1/auth/me';
const staff = { userId: '1', email: 'staff@example.test', password: 'StaffPassword1', accountType: 'STAFF' };
const admin = { userId: '2', email: 'admin@example.test', password: 'AdminPassword1', accountType: 'ADMIN' };

function browser(request, deviceToken) {
  const jar = new Map(deviceToken ? [['medshare_device', deviceToken]] : []);
  async function call(path, method = 'GET', body, useCsrf = true) {
    const response = await request(path, {
      method,
      headers: {
        cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
        ...(useCsrf && jar.has('medshare_csrf') && { 'x-csrf-token': jar.get('medshare_csrf') }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(';');
      const [name, value] = pair.split('=');
      if (header.includes('Max-Age=0')) jar.delete(name);
      else jar.set(name, value);
    }
    return { status: response.status, body: await response.json(), headers: response.headers };
  }
  return {
    call,
    jar,
    async login({ email, password }) {
      assert.equal((await call('/api/v1/auth/csrf')).status, 200);
      return call('/api/v1/auth/login', 'POST', { email, password });
    },
    async reauthenticate(password) {
      const result = await call('/api/v1/auth/reauthenticate', 'POST', { password });
      assert.equal(result.status, 200);
    },
  };
}

test('devices bind to the current browser and revoke every linked session for that account', async () => {
  const auditRepository = createInMemoryAuditRepository();
  const request = createAppFetch(createApp({
    seedUsers: [staff, admin], auditService: createAuditService({ auditRepository }),
  }));
  const first = browser(request);
  assert.equal((await first.call(devicesUrl)).status, 401);
  assert.equal((await first.login(staff)).status, 200);
  assert.deepEqual((await first.call(devicesUrl)).body, []);
  assert.equal((await first.call(devicesUrl, 'POST', { name: 'Ward' }, false)).body.code, 'CSRF_INVALID');
  for (const name of ['', ' ', 'x'.repeat(121), 42]) {
    assert.equal((await first.call(devicesUrl, 'POST', { name })).status, 400);
  }
  const registered = await first.call(devicesUrl, 'POST', { name: '  Ward  ' });
  assert.equal(registered.status, 201);
  const { deviceId, createdAt, lastActiveAt } = registered.body;
  assert.equal(registered.body.name, 'Ward');
  assert.equal(registered.body.status, 'ACTIVE');
  assert.equal(registered.body.isCurrent, true);
  assert.ok(Date.parse(lastActiveAt) >= Date.parse(createdAt));
  assert.match(registered.headers.get('set-cookie'), /medshare_device=.*HttpOnly.*Secure/);
  const token = first.jar.get('medshare_device');

  const renamed = await first.call(devicesUrl, 'POST', { name: 'Nurses station' });
  assert.equal(renamed.status, 201);
  assert.equal(renamed.body.deviceId, deviceId);
  assert.equal(renamed.body.createdAt, createdAt);
  assert.equal(first.jar.get('medshare_device'), token);

  const second = browser(request, token);
  assert.equal((await second.login(staff)).status, 200);
  const third = browser(request);
  assert.equal((await third.login(staff)).status, 200);
  const { body: spare } = await third.call(devicesUrl, 'POST', { name: 'Laptop' });
  for (const [client, id] of [[first, deviceId], [second, deviceId], [third, spare.deviceId]]) {
    const { body: devices } = await client.call(devicesUrl);
    assert.equal(devices.length, 2);
    assert.deepEqual(devices.filter((device) => device.isCurrent).map((device) => device.deviceId), [id]);
  }

  const outsider = browser(request, token);
  assert.equal((await outsider.login(admin)).status, 200);
  assert.deepEqual((await outsider.call(devicesUrl)).body, []);
  await outsider.reauthenticate(admin.password);
  const target = devicesUrl + '/' + deviceId;
  assert.equal((await outsider.call(target, 'DELETE')).body.code, 'DEVICE_NOT_FOUND');
  assert.equal((await first.call(target, 'DELETE')).body.code, 'REAUTHENTICATION_REQUIRED');
  assert.equal((await first.call(target, 'DELETE', undefined, false)).body.code, 'CSRF_INVALID');

  await third.reauthenticate(staff.password);
  assert.deepEqual((await third.call(target, 'DELETE')).body, { revoked: true, currentSessionRevoked: false });
  for (const linked of [first, second]) {
    assert.equal((await linked.call(meUrl)).status, 401);
  }
  assert.equal((await third.call(meUrl)).status, 200);

  const relogin = browser(request, token);
  assert.equal((await relogin.login(staff)).status, 200);
  assert.deepEqual((await relogin.call(devicesUrl)).body.map(({ deviceId, isCurrent }) => ({ deviceId, isCurrent })), [
    { deviceId: spare.deviceId, isCurrent: false },
  ]);
  const selfRevoke = await third.call(devicesUrl + '/' + spare.deviceId, 'DELETE');
  assert.deepEqual(selfRevoke.body, { revoked: true, currentSessionRevoked: true });
  assert.match(selfRevoke.headers.get('set-cookie'), /medshare_sid=;.*Max-Age=0/);
  assert.equal((await third.call(meUrl)).status, 401);
  assert.deepEqual((await relogin.call(devicesUrl)).body, []);
  const events = await auditRepository.query({ actorId: staff.userId });
  assert.equal(events.filter((event) => event.actionType === 'DEVICE_REGISTERED').length, 3);
  assert.equal(events.filter((event) => event.actionType === 'DEVICE_REVOKED').length, 2);
  assert.ok(!JSON.stringify(events).includes(token));
});

test('admin password reset requires reauthentication and CSRF, then invalidates every target session', async () => {
  const auditRepository = createInMemoryAuditRepository();
  const request = createAppFetch(createApp({
    seedUsers: [staff, admin], auditService: createAuditService({ auditRepository }),
  }));
  const administrator = browser(request);
  const first = browser(request);
  const second = browser(request);
  for (const [client, user] of [[administrator, admin], [first, staff], [second, staff]]) {
    assert.equal((await client.login(user)).status, 200);
  }

  const path = '/api/v1/admin/users/1/reset-password';
  const newPassword = 'ReplacementPassword1';
  const body = { newPassword };
  assert.equal((await first.call(path, 'POST', body)).status, 403);
  assert.equal((await administrator.call(path, 'POST', body)).body.code, 'REAUTHENTICATION_REQUIRED');
  await administrator.reauthenticate(admin.password);
  assert.equal((await administrator.call(path, 'POST', body, false)).body.code, 'CSRF_INVALID');
  assert.equal((await administrator.call(path, 'POST', { newPassword: 'short' })).status, 400);
  assert.equal((await administrator.call('/api/v1/admin/users/404/reset-password', 'POST', body)).body.code, 'USER_NOT_FOUND');

  const reset = await administrator.call(path, 'POST', body);
  assert.equal(reset.status, 200);
  assert.equal(reset.body.reset, true);
  assert.equal(reset.body.user.userId, '1');
  assert.equal(reset.body.user.updatedBy, '2');
  assert.equal(Object.hasOwn(reset.body.user, 'passwordHash'), false);
  for (const client of [first, second]) assert.equal((await client.call(meUrl)).status, 401);
  assert.equal((await administrator.call(meUrl)).status, 200);
  assert.equal((await browser(request).login(staff)).body.code, 'INVALID_CREDENTIALS');
  assert.equal((await browser(request).login({ ...staff, password: newPassword })).status, 200);

  const [event] = (await auditRepository.query({ actorId: '2' }))
    .filter((record) => record.actionType === 'ACCOUNT_PASSWORD_RESET');
  assert.equal(event.targetType, 'USER');
  assert.equal(event.targetId, '1');
  assert.equal(event.result, 'SUCCESS');
  assert.equal(event.details, null);
});

test('a user changes their own password, keeps this session and closes the others', async () => {
  const auditRepository = createInMemoryAuditRepository();
  const request = createAppFetch(createApp({
    seedUsers: [staff, admin], auditService: createAuditService({ auditRepository }),
  }));
  const path = '/api/v1/auth/change-password';
  const newPassword = 'ReplacementPassword1';
  const body = { currentPassword: staff.password, newPassword };
  assert.equal((await browser(request).call(path, 'POST', body)).status, 401);

  const current = browser(request);
  const other = browser(request);
  const colleague = browser(request);
  for (const [client, user] of [[current, staff], [other, staff], [colleague, admin]]) {
    assert.equal((await client.login(user)).status, 200);
  }
  assert.equal((await current.call(path, 'POST', body, false)).body.code, 'CSRF_INVALID');
  for (const invalid of [
    [], {}, { newPassword }, { currentPassword: staff.password }, { ...body, currentPassword: 5 },
    { ...body, newPassword: 'short' }, { ...body, newPassword: 'x'.repeat(129) }, { ...body, newPassword: staff.password },
  ]) {
    assert.equal((await current.call(path, 'POST', invalid)).body.code, 'VALIDATION_ERROR');
  }
  const wrong = await current.call(path, 'POST', { ...body, currentPassword: 'WrongPassword1' });
  assert.deepEqual([wrong.status, wrong.body.code], [401, 'INVALID_CREDENTIALS']);
  for (const client of [current, other]) assert.equal((await client.call(meUrl)).status, 200);

  const changed = await current.call(path, 'POST', body);
  assert.deepEqual([changed.status, changed.body], [200, { changed: true }]);
  assert.equal((await current.call(meUrl)).status, 200);
  assert.equal((await other.call(meUrl)).status, 401);
  assert.equal((await colleague.call(meUrl)).status, 200);
  assert.equal((await browser(request).login(staff)).body.code, 'INVALID_CREDENTIALS');
  assert.equal((await browser(request).login({ ...staff, password: newPassword })).status, 200);

  // Administrators use the same route for their own account.
  assert.equal((await colleague.call(path, 'POST', { currentPassword: admin.password, newPassword })).status, 200);

  const events = (await auditRepository.query({ actorId: staff.userId }))
    .filter((event) => event.actionType === 'ACCOUNT_PASSWORD_CHANGE');
  assert.deepEqual(events.map((event) => event.result).sort(), ['FAILURE', 'SUCCESS']);
  assert.ok(!JSON.stringify(events).includes('Password1'));
});

test('a password change that raced with an admin reset leaves the reset password in place', async () => {
  const userRepository = createInMemoryUserRepository({ seedUsers: [staff, admin] });
  const sessionRepository = createInMemorySessionRepository({ userRepository });
  const auditService = createAuditService({ auditRepository: createInMemoryAuditRepository() });
  const auth = createAuthService({ userRepository, sessionRepository, auditService });
  const users = createUserService({ userRepository, sessionRepository, auditService });
  const change = userRepository.changePassword;
  userRepository.changePassword = async (input) => {
    await users.resetAdminUserPassword({ actorId: '2', userId: '1', newPassword: 'ResetPassword1' });
    return change(input);
  };
  await assert.rejects(auth.changePassword({
    userId: '1', sessionId: 's', currentPassword: staff.password, newPassword: 'ReplacementPassword1',
  }), { code: 'UNAUTHENTICATED' });
  await auth.login({ ...staff, password: 'ResetPassword1', csrfToken: 'csrf' });
});

test('a shared workstation keeps both account registrations and revokes only the chosen account device', async () => {
  const request = createAppFetch(createApp({ seedUsers: [staff, admin] }));
  const workstation = browser(request);
  assert.equal((await workstation.login(staff)).status, 200);
  const { body: deviceA } = await workstation.call(devicesUrl, 'POST', { name: 'Shared workstation' });
  const oldA = browser(request);
  for (const [name, value] of workstation.jar) oldA.jar.set(name, value);

  assert.equal((await workstation.login(admin)).status, 200);
  const { body: deviceB } = await workstation.call(devicesUrl, 'POST', { name: 'Shared workstation' });
  assert.notEqual(deviceA.deviceId, deviceB.deviceId);
  const sessionB = browser(request);
  for (const [name, value] of workstation.jar) sessionB.jar.set(name, value);

  assert.equal((await workstation.login(staff)).status, 200);
  const current = async (client) => (await client.call(devicesUrl)).body.filter((device) => device.isCurrent).map((device) => device.deviceId);
  assert.deepEqual(await current(workstation), [deviceA.deviceId]);
  assert.deepEqual(await current(sessionB), [deviceB.deviceId]);

  await workstation.reauthenticate(staff.password);
  assert.deepEqual((await workstation.call(`${devicesUrl}/${deviceA.deviceId}`, 'DELETE')).body, {
    revoked: true, currentSessionRevoked: true,
  });
  assert.equal((await oldA.call(meUrl)).status, 401);
  assert.equal((await workstation.call(meUrl)).status, 401);
  assert.equal((await sessionB.call(meUrl)).status, 200);

  assert.equal((await workstation.login(admin)).status, 200);
  assert.deepEqual(await current(workstation), [deviceB.deviceId]);
});

test('a shared hospital workstation preserves current-device badges across 10 clinician accounts without cookie eviction', async () => {
  const clinicians = Array.from({ length: 10 }, (_, idx) => ({
    userId: String(idx + 10),
    email: `clinician${idx + 1}@hospital.local`,
    password: 'SharedWardPass1#',
    accountType: 'STAFF',
  }));
  const request = createAppFetch(createApp({ seedUsers: clinicians }));
  const workstation = browser(request);
  const deviceIds = [];
  for (const clinician of clinicians) {
    assert.equal((await workstation.login(clinician)).status, 200);
    const { status, body } = await workstation.call(devicesUrl, 'POST', { name: 'Ward 4B Shared Terminal' });
    assert.equal(status, 201);
    deviceIds.push(body.deviceId);
  }
  for (let i = 0; i < clinicians.length; i += 1) {
    assert.equal((await workstation.login(clinicians[i])).status, 200);
    const currentIds = (await workstation.call(devicesUrl)).body
      .filter((device) => device.isCurrent)
      .map((device) => device.deviceId);
    assert.deepEqual(currentIds, [deviceIds[i]]);
  }
});

test('a login that verified the old password cannot create a session after reset', async () => {
  const userRepository = createInMemoryUserRepository({ seedUsers: [staff, admin] });
  const sessionRepository = createInMemorySessionRepository({ userRepository });
  const auditService = createAuditService({ auditRepository: createInMemoryAuditRepository() });
  const auth = createAuthService({ userRepository, sessionRepository, auditService });
  const users = createUserService({ userRepository, sessionRepository, auditService });
  const createSession = sessionRepository.createSession;
  const verified = Promise.withResolvers();
  const resume = Promise.withResolvers();
  sessionRepository.createSession = async (candidate) => {
    verified.resolve();
    await resume.promise;
    return createSession(candidate);
  };
  const login = auth.login({ ...staff, csrfToken: 'csrf' });
  const rejected = assert.rejects(login, { code: 'INVALID_CREDENTIALS' });
  await verified.promise;
  try {
    await users.resetAdminUserPassword({ actorId: '2', userId: '1', newPassword: 'ReplacementPassword1' });
  } finally {
    resume.resolve();
  }
  await rejected;
});
