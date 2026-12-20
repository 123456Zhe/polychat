// Safety guards for installing plugins from a URL / uploaded zip (issue #28):
//
// - SSRF: only public http(s) targets. Every hop of a redirect chain is
//   re-validated, and the address the socket actually connects to is checked
//   *after* DNS resolution (custom `lookup`), so DNS names that resolve to
//   loopback/private/link-local/metadata addresses — including rebinding —
//   are refused. IP literals are checked before connecting.
// - Download size: Content-Length pre-check plus a streaming byte cap.
// - Zip bombs: entry count, per-entry and total uncompressed size caps are
//   enforced while inflating (zlib maxOutputLength), so lying headers can't
//   blow past them; absolute / `..` entries are rejected.
// - Plugin names: whitelist so names can't escape the plugins directory.
//
// Limits can be tuned via env (bytes / counts):
//   PLUGIN_MAX_DOWNLOAD_BYTES (50 MB), PLUGIN_MAX_UNZIPPED_BYTES (200 MB),
//   PLUGIN_MAX_ENTRY_BYTES (50 MB), PLUGIN_MAX_ZIP_ENTRIES (5000).
// PLUGIN_INSTALL_ALLOW_PRIVATE=1 opts out of the private-address block (for
// trusted LAN-hosted plugin mirrors / tests). Off by default.

import { createWriteStream, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import AdmZip from 'adm-zip';

const MB = 1024 * 1024;

function envInt(name, fallback) {
  const value = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function pluginLimits() {
  return {
    maxDownloadBytes: envInt('PLUGIN_MAX_DOWNLOAD_BYTES', 50 * MB),
    maxUnzippedBytes: envInt('PLUGIN_MAX_UNZIPPED_BYTES', 200 * MB),
    maxEntryBytes: envInt('PLUGIN_MAX_ENTRY_BYTES', 50 * MB),
    maxEntries: envInt('PLUGIN_MAX_ZIP_ENTRIES', 5000),
    maxRedirects: 5
  };
}

function allowPrivate() {
  return /^(1|true|yes)$/i.test(String(process.env.PLUGIN_INSTALL_ALLOW_PRIVATE || ''));
}

// ── address classification ────────────────────────────────────────────────

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
]) blocked.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10],
  ['ff00::', 8], ['2001:db8::', 32], ['100::', 64]
]) blocked.addSubnet(net, prefix, 'ipv6');

// Extract an embedded IPv4 from IPv4-mapped / -compatible / NAT64 / 6to4 forms.
function embeddedIpv4(address) {
  const lower = address.toLowerCase();
  const dotted = lower.match(/(\d+\.\d+\.\d+\.\d+)$/);
  const groups = expandIpv6(lower);
  if (!groups) return dotted ? dotted[1] : null;
  const toV4 = (hi, lo) => [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
  // ::ffff:a.b.c.d, ::a.b.c.d, 64:ff9b::a.b.c.d
  if (groups.slice(0, 5).every(g => g === 0) && (groups[5] === 0xffff || groups[5] === 0)) return toV4(groups[6], groups[7]);
  if (groups[0] === 0x64 && groups[1] === 0xff9b) return toV4(groups[6], groups[7]);
  // 6to4: 2002:AABB:CCDD::
  if (groups[0] === 0x2002) return toV4(groups[1], groups[2]);
  return null;
}

function expandIpv6(address) {
  let addr = address.split('%')[0];
  const v4 = addr.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    addr = addr.slice(0, -v4[0].length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const parts = [...head, ...Array(Math.max(fill, 0)).fill('0'), ...tail];
  if (parts.length !== 8) return null;
  const nums = parts.map(p => Number.parseInt(p || '0', 16));
  return nums.some(n => !Number.isFinite(n) || n < 0 || n > 0xffff) ? null : nums;
}

export function isPrivateAddress(address) {
  const ip = String(address || '').replace(/^\[|\]$/g, '');
  const family = isIP(ip);
  if (family === 4) return blocked.check(ip, 'ipv4');
  if (family === 6) {
    if (blocked.check(ip, 'ipv6')) return true;
    const v4 = embeddedIpv4(ip);
    return v4 ? blocked.check(v4, 'ipv4') : false;
  }
  return true; // not an IP at all → treat as unsafe
}

class BlockedAddressError extends Error {
  constructor(host) {
    super(`插件地址指向内网/本机地址（${host}），已拒绝`);
    this.code = 'EPLUGINBLOCKED';
  }
}

// `policy.isAllowed(address, { via })` decides whether an address may be
// contacted (`via` is 'literal' for IP-literal hosts, 'dns' for resolved names);
// default: public addresses only (unless PLUGIN_INSTALL_ALLOW_PRIVATE).
function defaultPolicy() {
  return { isAllowed: (address) => allowPrivate() || !isPrivateAddress(address), checkHostnames: !allowPrivate() };
}

// Validate URL shape + literal IP hosts (DNS names are checked at connect time).
export function assertSafePluginUrl(raw, policy = defaultPolicy()) {
  let url;
  try { url = new URL(String(raw)); } catch { throw new Error('插件地址不是合法 URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('插件地址必须是 http(s) URL');
  if (url.username || url.password) throw new Error('插件地址不能包含用户名/密码');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new Error('插件地址缺少主机名');
  if (isIP(host)) {
    if (!policy.isAllowed(host, { via: 'literal' })) throw new BlockedAddressError(host);
  } else if (policy.checkHostnames && /(^|\.)(localhost|local|internal)\.?$/i.test(host)) {
    throw new BlockedAddressError(host);
  }
  return url;
}

// DNS lookup that refuses disallowed results; used as the socket's `lookup`, so
// the checked address is exactly the one connected to (no rebinding window).
export function createGuardedLookup(policy = defaultPolicy()) {
  return function guardedLookup(hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    const opts = typeof options === 'number' ? { family: options } : { ...(options || {}) };
    dnsLookup(hostname, { ...opts, all: true }, (error, addresses) => {
      if (error) return callback(error);
      const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: opts.family || isIP(addresses) }];
      if (!list.length) return callback(Object.assign(new Error(`无法解析 ${hostname}`), { code: 'ENOTFOUND' }));
      const bad = list.find(entry => !policy.isAllowed(entry.address, { via: 'dns' }));
      if (bad) return callback(new BlockedAddressError(`${hostname} → ${bad.address}`));
      if (opts.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  };
}

function requestOnce(url, { signal, lookup }) {
  return new Promise((resolvePromise, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.get(url, {
      lookup,
      agent: false,
      signal,
      headers: { 'user-agent': 'polychat-server', accept: 'application/zip, application/octet-stream, */*' }
    }, resolvePromise);
    req.on('error', reject);
  });
}

// Download `rawUrl` to `destPath` with SSRF checks on every hop and a byte cap.
// `policy` is an override for tests; production callers use the default.
export async function downloadPluginArchive(rawUrl, destPath, { timeoutMs = 90_000, policy = defaultPolicy() } = {}) {
  const { maxDownloadBytes, maxRedirects } = pluginLimits();
  const signal = AbortSignal.timeout(timeoutMs);
  const lookup = createGuardedLookup(policy);
  let url = assertSafePluginUrl(rawUrl, policy);
  let res;
  for (let hop = 0; ; hop += 1) {
    try {
      res = await requestOnce(url, { signal, lookup });
    } catch (error) {
      if (error?.code === 'EPLUGINBLOCKED') throw error;
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw new Error('下载超时');
      throw new Error(`下载失败：${error?.message || error}`);
    }
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume();
      if (hop >= maxRedirects) throw new Error('下载失败：重定向次数过多');
      url = assertSafePluginUrl(new URL(res.headers.location, url).href, policy);
      continue;
    }
    break;
  }
  if (res.statusCode < 200 || res.statusCode >= 300) {
    res.resume();
    throw new Error(`下载失败：HTTP ${res.statusCode}`);
  }
  const declared = Number(res.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxDownloadBytes) {
    res.destroy();
    throw new Error(`插件包过大（上限 ${Math.round(maxDownloadBytes / MB)} MB）`);
  }

  await new Promise((resolvePromise, reject) => {
    let received = 0;
    let failed = false;
    const out = createWriteStream(destPath);
    const fail = (error) => {
      if (failed) return;
      failed = true;
      res.destroy();
      out.destroy();
      try { rmSync(destPath, { force: true }); } catch { /* ignore */ }
      reject(error);
    };
    res.on('data', (chunk) => {
      received += chunk.length;
      if (received > maxDownloadBytes) fail(new Error(`插件包过大（上限 ${Math.round(maxDownloadBytes / MB)} MB）`));
    });
    res.on('error', (error) => fail(error?.name === 'AbortError' ? new Error('下载超时') : error));
    res.on('aborted', () => fail(new Error('下载中断')));
    out.on('error', fail);
    out.on('finish', () => { if (!failed) resolvePromise(); });
    res.pipe(out);
  });
}

// ── zip extraction with bomb protection ───────────────────────────────────

export function safeExtractZip(zipPath, extractDir) {
  const { maxUnzippedBytes, maxEntryBytes, maxEntries } = pluginLimits();
  let zip;
  try { zip = new AdmZip(zipPath); } catch (error) { throw new Error(`插件包不是有效的 zip：${error.message}`); }
  const entries = zip.getEntries();
  if (entries.length > maxEntries) throw new Error(`插件包条目过多（${entries.length} > ${maxEntries}）`);

  const root = resolve(extractDir);
  // Pre-flight on declared sizes and paths (cheap, rejects obvious bombs).
  let declaredTotal = 0;
  const plan = entries.map((entry) => {
    const name = String(entry.entryName || '');
    if (!name || name.includes('\0') || isAbsolute(name) || /^[a-z]:/i.test(name) || name.startsWith('\\')
      || name.split(/[\\/]+/).some(part => part === '..')) {
      throw new Error(`插件包含非法路径：${name}`);
    }
    const target = resolve(root, name);
    if (target !== root && !target.startsWith(root + sep)) throw new Error(`插件包含非法路径：${name}`);
    if (!entry.isDirectory) {
      const size = Number(entry.header.size) || 0;
      if (size > maxEntryBytes) throw new Error(`插件包内文件过大：${name}`);
      declaredTotal += size;
      if (declaredTotal > maxUnzippedBytes) throw new Error('插件包解压后体积超出上限');
    }
    return { entry, name, target };
  });

  // Real inflate with hard output caps (headers may lie).
  let total = 0;
  for (const { entry, name, target } of plan) {
    if (entry.isDirectory) { mkdirSync(target, { recursive: true }); continue; }
    if (entry.header.flags & 0x1) throw new Error(`插件包含加密条目：${name}`);
    const remaining = maxUnzippedBytes - total;
    const cap = Math.min(maxEntryBytes, remaining);
    const compressed = entry.getCompressedData();
    let data;
    if (entry.header.method === 0) {
      data = compressed;
      if (data.length > cap) throw new Error('插件包解压后体积超出上限');
    } else if (entry.header.method === 8) {
      try {
        data = zlib.inflateRawSync(compressed, { maxOutputLength: cap + 1 });
      } catch (error) {
        if (error?.code === 'ERR_BUFFER_TOO_LARGE' || /Cannot create a Buffer larger/i.test(String(error?.message))) throw new Error('插件包解压后体积超出上限');
        throw new Error(`插件包解压失败：${name}`);
      }
      if (data.length > cap) throw new Error('插件包解压后体积超出上限');
    } else {
      throw new Error(`插件包使用了不支持的压缩方式：${name}`);
    }
    if (typeof zlib.crc32 === 'function' && (zlib.crc32(data) >>> 0) !== (entry.header.crc >>> 0)) {
      throw new Error(`插件包校验失败：${name}`);
    }
    total += data.length;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
  return { entries: plan.length, bytes: total };
}

// ── plugin names ──────────────────────────────────────────────────────────

const PLUGIN_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function isValidPluginName(name) {
  return typeof name === 'string' && PLUGIN_NAME_RE.test(name);
}

export function assertValidPluginName(name) {
  if (!isValidPluginName(name)) throw new Error(`插件名非法：${String(name).slice(0, 80)}（仅允许字母、数字、- 和 _）`);
  return name;
}
