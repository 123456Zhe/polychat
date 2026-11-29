// 登录/注册限流回归测试。
//
// 背景（Issue #22）：login_attempts.created_at / registration_attempts.created_at 是
// SQLite TEXT `CURRENT_TIMESTAMP`（"YYYY-MM-DD HH:MM:SS"），但旧代码用
// `new Date(...).toISOString()`（"YYYY-MM-DDTHH:MM:SS.sssZ"）和 epoch 数字做边界比较，
// 比较恒为假 → 限流与清理全部失效。这里直接打真实请求，断言会返回 429。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const temporary = mkdtempSync(join(tmpdir(), 'polychat-ratelimit-'));
process.env.NODE_ENV = 'test';
process.env.DB_PATH = join(temporary, 'test.db');
process.env.UPLOAD_DIR = join(temporary, 'uploads');
process.env.AVATAR_DIR = join(temporary, 'avatars');
process.env.FILE_URL_SECRET = 'test-file-secret';
const { server, db, cleanupExpiredData } = await import('../server.mjs');
const { LOGIN_RATE_LIMIT_MAX, LOGIN_RATE_LIMIT_WINDOW, REGISTER_RATE_MAX, REGISTER_RATE_WINDOW, getLoginAttempts } = await import('../lib/auth.js');
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const api = (path, options = {}) => fetch(`${base}${path}`, { headers: { 'content-type': 'application/json', ...options.headers }, ...options });

after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  rmSync(temporary, { recursive: true, force: true });
});

// 清理测试期间的限流记录/IP 封禁，避免影响同文件后续用例。
function resetRateLimitState() {
  db.prepare('DELETE FROM login_attempts').run();
  db.prepare('DELETE FROM registration_attempts').run();
  db.prepare('DELETE FROM banned_ips').run();
}

test('同一 IP 连续登录失败达到上限后返回 429', async () => {
  resetRateLimitState();
  const login = () => api('/api/login', { method: 'POST', body: JSON.stringify({ username: 'no_such_user', password: 'wrong-password' }) });

  for (let i = 0; i < LOGIN_RATE_LIMIT_MAX; i++) {
    const res = await login();
    assert.equal(res.status, 401, `第 ${i + 1} 次失败登录应为 401`);
  }
  // 失败记录写入的是 CURRENT_TIMESTAMP 文本，应能被同一个窗口统计到。
  assert.equal(getLoginAttempts('127.0.0.1'), LOGIN_RATE_LIMIT_MAX);
  const blocked = await login();
  assert.equal(blocked.status, 429, '达到上限后第 6 次应 429');
  assert.match((await blocked.json()).error, /登录尝试过多/);

  // 窗口外的旧记录不计入：把记录改成窗口之前，再请求应恢复 401。
  db.prepare("UPDATE login_attempts SET created_at = datetime('now', ?)").run(`-${LOGIN_RATE_LIMIT_WINDOW / 1000 + 60} seconds`);
  assert.equal(getLoginAttempts('127.0.0.1'), 0);
  assert.equal((await login()).status, 401);
  resetRateLimitState();
});

test('同一 IP 注册超限返回 429 并自动封禁 IP', async () => {
  resetRateLimitState();
  // 注册限流在 NODE_ENV=test 下被跳过（测试需要建很多账号），这里临时打开。
  const previousEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development';
  try {
    for (let i = 0; i < REGISTER_RATE_MAX; i++) {
      const res = await api('/api/register', { method: 'POST', body: JSON.stringify({ username: `rate_user_${i}`, password: 'rate-limit-password' }) });
      assert.equal(res.status, 201, `第 ${i + 1} 个注册应为 201`);
    }
    const blocked = await api('/api/register', { method: 'POST', body: JSON.stringify({ username: 'rate_user_over', password: 'rate-limit-password' }) });
    assert.equal(blocked.status, 429, '超出注册上限应 429');
    assert.match((await blocked.json()).error, /注册过于频繁/);
    const ban = db.prepare('SELECT banned_until, reason FROM banned_ips WHERE ip_address = ?').get('127.0.0.1');
    assert.ok(ban, '超限应写入 banned_ips');
    assert.equal(ban.banned_until, null, '自动封禁应为永久封禁');
    assert.match(ban.reason, /注册频率过高/);
    // auto_ban_ip 审计应挂在真实管理员名下（admin_id=0 会触发外键 → 500）。
    const audit = db.prepare("SELECT admin_id FROM audit_logs WHERE action = 'auto_ban_ip' ORDER BY id DESC LIMIT 1").get();
    assert.ok(audit, '应写入 auto_ban_ip 审计日志');
    assert.ok(audit.admin_id > 0 && db.prepare('SELECT id FROM users WHERE id = ?').get(audit.admin_id), '审计的 admin_id 必须是真实用户');
  } finally {
    process.env.NODE_ENV = previousEnv;
    resetRateLimitState();
  }
});

test('注册限流窗口外的旧记录不计入', async () => {
  resetRateLimitState();
  const previousEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development';
  try {
    // 窗口外的 TEXT 时间戳（真实默认格式）不应计入。
    db.prepare("INSERT INTO registration_attempts(ip_address, created_at) VALUES (?, datetime('now', ?))")
      .run('127.0.0.1', `-${REGISTER_RATE_WINDOW / 1000 + 60} seconds`);
    const res = await api('/api/register', { method: 'POST', body: JSON.stringify({ username: 'rate_window_user', password: 'rate-limit-password' }) });
    assert.equal(res.status, 201, '窗口之外的旧注册记录不应触发限流');
  } finally {
    process.env.NODE_ENV = previousEnv;
    resetRateLimitState();
  }
});

test('过期清理按真实 TEXT 时间戳删除 login_attempts', async () => {
  resetRateLimitState();
  db.prepare("INSERT INTO login_attempts(ip_address, username, success, created_at) VALUES (?, ?, ?, datetime('now', '-8 days'))").run('10.0.0.99', 'old', 0);
  db.prepare('INSERT INTO login_attempts(ip_address, username, success) VALUES (?, ?, ?)').run('10.0.0.98', 'fresh', 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM login_attempts').get().count, 2);

  cleanupExpiredData();

  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM login_attempts WHERE ip_address = '10.0.0.99'").get().count, 0, '8 天前的记录应被清理');
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM login_attempts WHERE ip_address = '10.0.0.98'").get().count, 1, '新记录应保留');
  resetRateLimitState();
});
