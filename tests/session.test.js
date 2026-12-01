const request = require('supertest');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const { createApp } = require('../src/app');
const { Session, User } = require('../src/models');
const { setTestEmailTransport } = require('../src/services/emailService');
const { setTestClock, resetTestClock } = require('../src/utils/clock');
const { cleanupExpiredSessions } = require('../src/jobs/expireVerifications');

process.env.NODE_ENV = 'test';

let replSet;
let app;

function extractRefreshCookie(res) {
  const setCookies = res.headers['set-cookie'] || [];
  const rtCookie = setCookies.find((c) => c.startsWith('amana_rt='));
  return rtCookie ? rtCookie.split(';')[0] : null;
}

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const uri = replSet.getUri('amana_test_sessions');
  mongoose.set('strictQuery', true);
  await mongoose.connect(uri);
  app = createApp();
}, 120000);

afterAll(async () => {
  resetTestClock();
  setTestEmailTransport(null);
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  if (replSet) {
    await replSet.stop();
  }
});

describe('AMANA 7-Day Persistent Login Session & Refresh Rotation Suite', () => {
  const loginBaseTime = new Date('2026-06-01T10:00:00.000Z');
  let superAdminAccess = '';
  let superAdminCookie = '';
  let superAdminSessionId = '';
  let superAdminUserId = '';

  let distToken = '';
  let distCookie = '';
  let distId = '';

  beforeAll(async () => {
    setTestClock(() => new Date(loginBaseTime.getTime()));
    setTestEmailTransport(async () => ({ ok: true, messageId: 'test-session-mail' }));

    const boot = await request(app).post('/api/auth/bootstrap-admin').send({
      name: 'سوبر أدمن الجلسات',
      email: 'sessionadmin@amana.test',
      phone: '01011112222',
      password: 'SessionPass123',
    });
    expect(boot.status).toBe(201);
    superAdminAccess = boot.body.data.token;
    superAdminSessionId = boot.body.data.sessionId;
    superAdminUserId = boot.body.data.user.id;
    superAdminCookie = extractRefreshCookie(boot);
    expect(superAdminCookie).toBeTruthy();

    const dRes = await request(app)
      .post('/api/distributors')
      .set('Authorization', `Bearer ${superAdminAccess}`)
      .send({
        name: 'مندوب الجلسات',
        email: 'sessiondist@amana.test',
        phone: '01122223333',
        password: 'DistSessionPass123',
        governorate: 'القاهرة',
      });
    expect(dRes.status).toBe(201);
    distId = dRes.body.data.id;
  });

  test('1. Login creates hashed 7-day DB session + HttpOnly cookie and never stores plaintext token', async () => {
    setTestClock(() => new Date(loginBaseTime.getTime()));

    const loginRes = await request(app).post('/api/auth/login').send({
      email: 'sessiondist@amana.test',
      password: 'DistSessionPass123',
    });
    expect(loginRes.status).toBe(200);
    distToken = loginRes.body.data.token;
    distCookie = extractRefreshCookie(loginRes);
    expect(distCookie).toBeTruthy();

    // Verify HttpOnly flag and /api/auth path
    const rawHeader = (loginRes.headers['set-cookie'] || []).find((c) => c.startsWith('amana_rt='));
    expect(rawHeader).toContain('HttpOnly');
    expect(rawHeader).toContain('Path=/api/auth');

    const dbSess = await Session.findById(loginRes.body.data.sessionId)
      .select('+refreshTokenHash')
      .lean();
    expect(dbSess).toBeTruthy();
    const rawTokenVal = distCookie.replace('amana_rt=', '');
    expect(dbSess.refreshTokenHash).not.toBe(rawTokenVal);
    expect(dbSess.refreshTokenHash).toMatch(/^[a-f0-9]{64}$/);

    // Expires exactly 7 days from login
    const diffDays = (new Date(dbSess.expiresAt).getTime() - loginBaseTime.getTime()) / (24 * 60 * 60 * 1000);
    expect(diffDays).toBe(7);
  });

  test('2. Access token expires after 16m -> transparent refresh succeeds -> old rotated token blocked', async () => {
    // Advance server clock by 16 minutes (> 15m access expiry)
    const t16m = new Date(loginBaseTime.getTime() + 16 * 60 * 1000);
    setTestClock(() => t16m);

    const expiredAccessRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${distToken}`);
    expect(expiredAccessRes.status).toBe(401);

    // Refresh silently restores new access token + rotates refresh cookie
    const oldDistCookie = distCookie;
    const refreshRes = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', oldDistCookie);
    expect(refreshRes.status).toBe(200);
    distToken = refreshRes.body.data.token;
    distCookie = extractRefreshCookie(refreshRes);
    expect(distCookie).not.toBe(oldDistCookie);

    const okAfterRefresh = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${distToken}`);
    expect(okAfterRefresh.status).toBe(200);
    expect(okAfterRefresh.body.data.email).toBe('sessiondist@amana.test');

    // Old rotated refresh token cannot be replayed after concurrency window (>2s)
    setTestClock(() => new Date(t16m.getTime() + 5000));
    const replayRes = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', oldDistCookie);
    expect(replayRes.status).toBe(401);

    // Log distributor back in cleanly for subsequent tests
    const reLogin = await request(app).post('/api/auth/login').send({
      email: 'sessiondist@amana.test',
      password: 'DistSessionPass123',
    });
    expect(reLogin.status).toBe(200);
    distToken = reLogin.body.data.token;
    distCookie = extractRefreshCookie(reLogin);
  });

  test('3. Concurrent refresh protection, multi-device isolation, Day 6h23m valid -> Day 7+1s strictly expired', async () => {
    const tDay1 = new Date(loginBaseTime.getTime() + 24 * 60 * 60 * 1000);
    setTestClock(() => tDay1);

    // Login Device A and Device B for superAdmin
    const devA = await request(app)
      .post('/api/auth/login')
      .set('User-Agent', 'DeviceA/Chrome')
      .send({ email: 'sessionadmin@amana.test', password: 'SessionPass123' });
    const devB = await request(app)
      .post('/api/auth/login')
      .set('User-Agent', 'DeviceB/Mobile')
      .send({ email: 'sessionadmin@amana.test', password: 'SessionPass123' });

    const devACookie = extractRefreshCookie(devA);
    const devBCookie = extractRefreshCookie(devB);
    let devAToken = devA.body.data.token;
    const devBToken = devB.body.data.token;

    // Concurrent refresh requests with devACookie: at most 1 succeeds, no duplicate sessions
    const [r1, r2] = await Promise.all([
      request(app).post('/api/auth/refresh').set('Cookie', devACookie),
      request(app).post('/api/auth/refresh').set('Cookie', devACookie),
    ]);
    const refreshStatuses = [r1.status, r2.status].sort();
    expect(refreshStatuses).toEqual([200, 401]);
    const winningRefresh = r1.status === 200 ? r1 : r2;
    const nextDevACookie = extractRefreshCookie(winningRefresh);
    devAToken = winningRefresh.body.data.token;

    // List active sessions includes both devices
    const listSess = await request(app)
      .get('/api/auth/sessions')
      .set('Authorization', `Bearer ${devAToken}`);
    expect(listSess.status).toBe(200);
    expect(listSess.body.data.length).toBeGreaterThanOrEqual(2);

    // Logout Device A -> Device A revoked, Device B stays active!
    const logoutA = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${devAToken}`)
      .set('Cookie', nextDevACookie);
    expect(logoutA.status).toBe(200);

    const devAAfterLogout = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${devAToken}`);
    expect(devAAfterLogout.status).toBe(401);

    const devBStillAlive = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${devBToken}`);
    expect(devBStillAlive.status).toBe(200);

    // Still valid at Day 6 + 23 hours relative to Device B creation (tDay1)
    const almost7d = new Date(tDay1.getTime() + (6 * 24 + 23) * 60 * 60 * 1000);
    setTestClock(() => almost7d);
    const refreshDay6 = await request(app).post('/api/auth/refresh').set('Cookie', devBCookie);
    expect(refreshDay6.status).toBe(200);
    const devBCookieDay6 = extractRefreshCookie(refreshDay6);
    const devBTokenDay6 = refreshDay6.body.data.token;
    // Fixed 7-day ceiling never extends beyond tDay1 + 7 days!
    expect(new Date(refreshDay6.body.data.expiresAt).getTime()).toBe(
      tDay1.getTime() + 7 * 24 * 60 * 60 * 1000
    );

    // Strictly expires after 7 days + 1 second -> both refresh & access token rejected
    const past7d = new Date(tDay1.getTime() + 7 * 24 * 60 * 60 * 1000 + 1000);
    setTestClock(() => past7d);

    const expiredRefresh = await request(app).post('/api/auth/refresh').set('Cookie', devBCookieDay6);
    expect(expiredRefresh.status).toBe(401);
    expect(expiredRefresh.body.message).toContain('انتهت صلاحية جلسة تسجيل الدخول');

    const expiredAccessAfter7d = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${devBTokenDay6}`);
    expect(expiredAccessAfter7d.status).toBe(401);

    // Cleanup job clears expired sessions cleanly
    const cleaned = await cleanupExpiredSessions();
    expect(cleaned).toBeGreaterThanOrEqual(1);
  });

  test('4. Account deactivation & logout-all immediately invalidate active sessions', async () => {
    const tFresh = new Date(loginBaseTime.getTime() + 10 * 24 * 60 * 60 * 1000);
    setTestClock(() => tFresh);

    const adminLogin = await request(app).post('/api/auth/login').send({
      email: 'sessionadmin@amana.test',
      password: 'SessionPass123',
    });
    const aTok = adminLogin.body.data.token;

    const dLogin1 = await request(app).post('/api/auth/login').send({
      email: 'sessiondist@amana.test',
      password: 'DistSessionPass123',
    });
    const dLogin2 = await request(app).post('/api/auth/login').send({
      email: 'sessiondist@amana.test',
      password: 'DistSessionPass123',
    });

    // Deactivate distributor -> all sessions rejected immediately
    await request(app)
      .patch(`/api/distributors/${distId}`)
      .set('Authorization', `Bearer ${aTok}`)
      .send({ status: 'inactive' });

    const blocked1 = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${dLogin1.body.data.token}`);
    expect([401, 403]).toContain(blocked1.status);

    // Reactivate distributor, login on 2 devices, test logout-all
    await request(app)
      .patch(`/api/distributors/${distId}`)
      .set('Authorization', `Bearer ${aTok}`)
      .send({ status: 'active' });

    const dNew1 = await request(app).post('/api/auth/login').send({
      email: 'sessiondist@amana.test',
      password: 'DistSessionPass123',
    });
    const dNew2 = await request(app).post('/api/auth/login').send({
      email: 'sessiondist@amana.test',
      password: 'DistSessionPass123',
    });

    const logoutAllRes = await request(app)
      .post('/api/auth/logout-all')
      .set('Authorization', `Bearer ${dNew1.body.data.token}`);
    expect(logoutAllRes.status).toBe(200);

    const check2 = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${dNew2.body.data.token}`);
    expect(check2.status).toBe(401);
  });
});
