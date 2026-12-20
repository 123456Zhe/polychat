import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import AdmZip from 'adm-zip';

// 插件安装安全防护（#28）：SSRF（含重定向、DNS 解析后）、下载大小上限、zip 炸弹、非法路径/插件名。
import {
  isPrivateAddress, assertSafePluginUrl, createGuardedLookup,
  downloadPluginArchive, safeExtractZip, assertValidPluginName
} from '../modules/plugin-safety.js';

const temporary = mkdtempSync(join(tmpdir(), 'polychat-plugin-safety-'));
delete process.env.PLUGIN_INSTALL_ALLOW_PRIVATE;

const bigBody = Buffer.alloc(3 * 1024 * 1024, 1);
const server = http.createServer((req, res) => {
  if (req.url === '/redirect-metadata') { res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }); return res.end(); }
  if (req.url === '/redirect-dns') { res.writeHead(302, { location: `http://localhost:${server.address().port}/ok.zip` }); return res.end(); }
  if (req.url === '/big-declared') { res.writeHead(200, { 'content-length': bigBody.length }); return res.end(bigBody); }
  if (req.url === '/big-chunked') { res.writeHead(200, { 'transfer-encoding': 'chunked' }); res.write(bigBody); return res.end(); }
  res.writeHead(200, { 'content-type': 'application/zip' });
  res.end(Buffer.from('PK-ok'));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
// 测试策略：仅放行「IP 字面量 127.0.0.1」（本地测试服务器这一跳），
// 重定向目标与 DNS 解析结果仍按默认规则拒绝内网。
const testPolicy = {
  checkHostnames: false,
  isAllowed: (address, { via } = {}) => (via === 'literal' && address === '127.0.0.1') || !isPrivateAddress(address)
};

test.after(() => { server.close(); rmSync(temporary, { recursive: true, force: true }); });

test('isPrivateAddress 覆盖回环/私网/链路本地/元数据/映射地址', () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.5.4', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::a9fe:a9fe']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '140.82.112.3', '2606:4700::1111']) assert.equal(isPrivateAddress(ip), false, ip);
});

test('URL 校验：拒绝内网字面量（含十六进制/整数写法）、localhost、非 http、带凭据', () => {
  for (const url of ['http://127.0.0.1/x.zip', 'http://0x7f.1/', 'http://2130706433/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://169.254.169.254/', 'http://localhost/', 'http://a.localhost./']) {
    assert.throws(() => assertSafePluginUrl(url), /内网|本机/, url);
  }
  assert.throws(() => assertSafePluginUrl('ftp://example.com/x.zip'), /http\(s\)/);
  assert.throws(() => assertSafePluginUrl('https://u:p@example.com/x.zip'), /用户名/);
  assert.ok(assertSafePluginUrl('https://codeload.github.com/o/r/zip/refs/heads/main'));
});

test('DNS 解析后检查：解析到回环地址的域名被拒', async () => {
  const lookup = createGuardedLookup();
  const error = await new Promise(resolve => lookup('localhost', {}, (err) => resolve(err)));
  assert.equal(error?.code, 'EPLUGINBLOCKED');
});

test('下载：默认策略直接拒绝内网 URL', async () => {
  await assert.rejects(downloadPluginArchive(`${base}/ok.zip`, join(temporary, 'a.zip')), /内网|本机/);
});

test('下载：重定向到元数据地址被拒（逐跳校验）', async () => {
  await assert.rejects(downloadPluginArchive(`${base}/redirect-metadata`, join(temporary, 'b.zip'), { policy: testPolicy }), /169\.254\.169\.254/);
});

test('下载：重定向到解析为内网的域名，在 DNS 解析后被拒', async () => {
  await assert.rejects(downloadPluginArchive(`${base}/redirect-dns`, join(temporary, 'c.zip'), { policy: testPolicy }), /localhost → /);
});

test('下载：超过大小上限（Content-Length 预检与流式计数）被拒且不留临时文件', async () => {
  process.env.PLUGIN_MAX_DOWNLOAD_BYTES = String(1024 * 1024);
  try {
    for (const path of ['/big-declared', '/big-chunked']) {
      const dest = join(temporary, `big${path.replace('/', '-')}.zip`);
      await assert.rejects(downloadPluginArchive(`${base}${path}`, dest, { policy: testPolicy }), /过大/, path);
      assert.equal(existsSync(dest), false, path);
    }
    const ok = join(temporary, 'ok.zip');
    await downloadPluginArchive(`${base}/ok.zip`, ok, { policy: testPolicy });
    assert.equal(readFileSync(ok, 'utf8'), 'PK-ok');
  } finally {
    delete process.env.PLUGIN_MAX_DOWNLOAD_BYTES;
  }
});

test('解压：zip 炸弹（含谎报大小）、条目过多、../ 路径被拒；正常包可解压', () => {
  process.env.PLUGIN_MAX_UNZIPPED_BYTES = String(5 * 1024 * 1024);
  process.env.PLUGIN_MAX_ENTRY_BYTES = String(4 * 1024 * 1024);
  process.env.PLUGIN_MAX_ZIP_ENTRIES = '50';
  try {
    const bomb = new AdmZip();
    bomb.addFile('bomb.bin', Buffer.alloc(20 * 1024 * 1024, 0)); // 20 MB 零字节 → 压缩后几十 KB
    const bombPath = join(temporary, 'bomb.zip');
    bomb.writeZip(bombPath);
    assert.ok(readFileSync(bombPath).length < 200 * 1024);
    assert.throws(() => safeExtractZip(bombPath, join(temporary, 'x1')), /过大|超出上限/);
    assert.equal(existsSync(join(temporary, 'x1', 'bomb.bin')), false);

    // 头部谎报解压大小：声明 1 字节，真实 20 MB → 仍被 inflate 输出上限拦截
    const liar = new AdmZip(bombPath);
    liar.getEntries()[0].header.size = 1;
    const liarPath = join(temporary, 'liar.zip');
    liar.writeZip(liarPath);
    assert.throws(() => safeExtractZip(liarPath, join(temporary, 'x2')), /超出上限|过大/);

    const many = new AdmZip();
    for (let i = 0; i < 60; i += 1) many.addFile(`f${i}.txt`, Buffer.from('x'));
    const manyPath = join(temporary, 'many.zip');
    many.writeZip(manyPath);
    assert.throws(() => safeExtractZip(manyPath, join(temporary, 'x3')), /条目过多/);

    // adm-zip 写入时会规范化名字，直接改写字节构造含 ../ 的恶意条目（等长替换）
    const slip = new AdmZip();
    slip.addFile('ok.txt', Buffer.from('x'));
    const slipPath = join(temporary, 'slip.zip');
    writeFileSync(slipPath, Buffer.from(slip.toBuffer().toString('latin1').replaceAll('ok.txt', '../abc'), 'latin1'));
    assert.throws(() => safeExtractZip(slipPath, join(temporary, 'x4')), /非法路径/);
    assert.equal(existsSync(join(temporary, 'abc')), false);
  } finally {
    delete process.env.PLUGIN_MAX_UNZIPPED_BYTES;
    delete process.env.PLUGIN_MAX_ENTRY_BYTES;
    delete process.env.PLUGIN_MAX_ZIP_ENTRIES;
  }

  const good = new AdmZip();
  good.addFile('demo/package.json', Buffer.from('{"name":"polychat-plugin-demo"}'));
  good.addFile('demo/index.js', Buffer.from('export default {}'));
  const goodPath = join(temporary, 'good.zip');
  good.writeZip(goodPath);
  const out = join(temporary, 'good-out');
  const result = safeExtractZip(goodPath, out);
  assert.equal(result.entries, 2);
  assert.equal(readFileSync(join(out, 'demo', 'package.json'), 'utf8'), '{"name":"polychat-plugin-demo"}');
});

test('插件名白名单', () => {
  for (const name of ['demo', 'web-push', 'md_editor', 'A1']) assert.equal(assertValidPluginName(name), name);
  for (const name of ['', '../evil', 'a/b', '..', '-x', 'a b', 'x'.repeat(65)]) assert.throws(() => assertValidPluginName(name), /插件名非法/, name);
});
