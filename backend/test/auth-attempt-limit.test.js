const assert = require('node:assert/strict');
const test = require('node:test');
const { createAttemptLimiter } = require('../src/auth/attempt-limiter');
const { createAuthService } = require('../src/auth/auth-service');
const { hashPassword } = require('../src/auth/password');

async function fixture(options) {
  const user = {
    userId: '7', email: 'doctor@hospital.local', fullName: 'Doctor', accountType: 'STAFF',
    accountStatus: 'ACTIVE', passwordHash: await hashPassword('CorrectPassword1!'),
  };
  const audit = [];
  const clock = { time: 0 };
  const service = createAuthService({
    userRepository: {
      findByEmailWithAuth: async (email) => (email === user.email ? user : null),
      findByIdWithAuth: async () => user,
    },
    sessionRepository: {
      createSession: async () => ({}),
      updateReauthenticatedAt: async () => ({ reauthenticatedAt: new Date(0).toISOString() }),
    },
    auditService: { record: async (event) => audit.push(event) },
    attemptLimiter: createAttemptLimiter({ maxFailures: 3, windowMs: 1000, now: () => clock.time, ...options }),
  });
  const login = (password, ipAddress = '1.1.1.1', email = user.email) => service.login({ email, password, csrfToken: 'x', ipAddress });
  const reauthenticate = (password) => service.reauthenticate({ userId: '7', sessionId: 's', password, ipAddress: '1.1.1.1' });
  const changePassword = (currentPassword) => service.changePassword({
    userId: '7', sessionId: 's', currentPassword, newPassword: 'AnotherPassword1!', ipAddress: '1.1.1.1',
  });
  return { audit, changePassword, clock, login, reauthenticate };
}
const wrong = { status: 401, code: 'INVALID_CREDENTIALS' };
const blocked = { status: 429, code: 'TOO_MANY_ATTEMPTS' };

test('repeated wrong passwords block sign-in until the window ends', async () => {
  const { audit, clock, login } = await fixture();
  for (let i = 0; i < 3; i += 1) await assert.rejects(login('nope'), wrong);
  await assert.rejects(login('CorrectPassword1!'), blocked);
  assert.equal(audit.at(-1).details.reason, 'TOO_MANY_ATTEMPTS');
  await login('CorrectPassword1!', '2.2.2.2');
  clock.time = 1000;
  await login('CorrectPassword1!');
});

test('one blocked account does not affect others on the same network', async () => {
  const { login } = await fixture();
  for (let i = 0; i < 3; i += 1) await assert.rejects(login('nope', '1.1.1.1', 'unknown@hospital.local'), wrong);
  await assert.rejects(login('nope', '1.1.1.1', 'UNKNOWN@hospital.local'), blocked);
  await login('CorrectPassword1!');
});

test('a correct password resets the count and concurrent sign-ins are not blocked', async () => {
  const { login } = await fixture();
  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < 2; i += 1) await assert.rejects(login('nope'), wrong);
    await login('CorrectPassword1!');
  }
  await Promise.all(Array.from({ length: 8 }, () => login('CorrectPassword1!')));
});

test('password confirmation inside a session is limited separately', async () => {
  const { login, reauthenticate } = await fixture();
  for (let i = 0; i < 3; i += 1) await assert.rejects(reauthenticate('nope'), wrong);
  await assert.rejects(reauthenticate('CorrectPassword1!'), blocked);
  await login('CorrectPassword1!');
});

test('changing a password shares the confirmation limit', async () => {
  const { changePassword, reauthenticate } = await fixture();
  await assert.rejects(reauthenticate('nope'), wrong);
  for (let i = 0; i < 2; i += 1) await assert.rejects(changePassword('nope'), wrong);
  await assert.rejects(changePassword('CorrectPassword1!'), blocked);
  await assert.rejects(reauthenticate('CorrectPassword1!'), blocked);
});

test('the limiter stays bounded when many addresses fail', () => {
  let time = 0;
  const limiter = createAttemptLimiter({ maxFailures: 1, windowMs: 10, maxEntries: 2, now: () => time });
  for (const key of ['a', 'b', 'c']) limiter.recordFailure(key);
  assert.deepEqual(['a', 'b', 'c'].map((key) => limiter.isBlocked(key)), [false, true, true]);
  time = 10;
  assert.equal(limiter.isBlocked('c'), false);
});
