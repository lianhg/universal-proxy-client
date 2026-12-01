/**
 * Xray geo 资源按需下载回归测试（借鉴 FlClash：内核层 GEOSITE/GEOIP 全量直连）
 *
 * 覆盖：已有健康文件跳过下载、损坏/缺失触发下载（本地 HTTP 源）、下载失败不抛错返回 false、
 *       临时文件不留残留。只监听 127.0.0.1 随机端口，不访问外网、不写注册表。
 *
 * 运行：node tests/geo-files.test.mjs（需先 tsc -p tsconfig.main.build.json）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ensureXrayGeoFiles, xrayGeoFilePath, XRAY_GEO_SOURCES } from '../.main-build/main/runtime/geo-files.js';

let pass = 0, fail = 0;
const failures = [];
function t(name, fn) {
  return Promise.resolve().then(fn).then(
    () => { pass++; console.log('  ✓ ' + name); },
    e => { fail++; failures.push([name, e]); console.log('  ✗ ' + name + ' → ' + (e?.message ?? e)); },
  );
}

/** 本地假 geo 源：>=1MB 才算健康，所以造 1MB+1 字节的 buffer */
const FAKE_GEO = Buffer.alloc(1024 * 1024 + 1, 0x58);

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'upc-geo-'));
}

(async () => {
  // 本地下载源服务器
  const server = http.createServer((req, res) => {
    if (req.url?.includes('bad')) { res.writeHead(500); res.end('error page'); return; }
    if (req.url?.includes('tiny')) { res.writeHead(200); res.end('too small'); return; }
    res.writeHead(200, { 'Content-Length': FAKE_GEO.length });
    res.end(FAKE_GEO);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const oldSources = { ...XRAY_GEO_SOURCES };
  // 测试期把下载源指向本地（重写模块常量属性即可，仅测试进程内生效）
  Object.assign(XRAY_GEO_SOURCES, {
    geosite: `http://127.0.0.1:${port}/geosite.dat`,
    geoip: `http://127.0.0.1:${port}/geoip.dat`,
  });

  await t('缺失时按需下载成功，文件落盘且大小正确', async () => {
    const dir = tmpDir();
    const st = await ensureXrayGeoFiles(dir, { download: true });
    assert.deepEqual(st, { geosite: true, geoip: true, downloaded: ['geosite', 'geoip'] });
    for (const k of ['geosite', 'geoip']) {
      const f = xrayGeoFilePath(dir, k);
      assert.ok(fs.existsSync(f), `${k}.dat 应存在`);
      assert.ok(fs.statSync(f).size > 1024 * 1024, `${k}.dat 应完整`);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('已有健康文件时跳过下载（不重复拉 20MB）', async () => {
    const dir = tmpDir();
    const first = await ensureXrayGeoFiles(dir, { download: true });
    assert.equal(first.downloaded.length, 2);
    const second = await ensureXrayGeoFiles(dir, { download: true });
    assert.deepEqual(second.downloaded, [], '第二次不应有任何下载');
    assert.equal(second.geosite && second.geoip, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('HTTP 500 / 内容过小都判失败，且不抛错、无临时文件残留', async () => {
    const dir = tmpDir();
    Object.assign(XRAY_GEO_SOURCES, {
      geosite: `http://127.0.0.1:${port}/bad.dat`,
      geoip: `http://127.0.0.1:${port}/tiny.dat`,
    });
    const st = await ensureXrayGeoFiles(dir, { download: true });
    assert.equal(st.geosite, false, 'HTTP 500 应判失败');
    assert.equal(st.geoip, false, '内容过小应判失败');
    const leftovers = fs.readdirSync(dir);
    assert.deepEqual(leftovers, [], '失败后目录应干净，不留 .tmp 残留');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('单侧可用：只有 geoip 可用时 geosite 标记 false（运行层回落白名单）', async () => {
    const dir = tmpDir();
    Object.assign(XRAY_GEO_SOURCES, {
      geosite: `http://127.0.0.1:${port}/bad.dat`,
      geoip: `http://127.0.0.1:${port}/geoip.dat`,
    });
    const st = await ensureXrayGeoFiles(dir, { download: true });
    assert.deepEqual(st, { geosite: false, geoip: true, downloaded: ['geoip'] });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t('坏文件（<1MB）存在时视为损坏并重新下载', async () => {
    const dir = tmpDir();
    fs.writeFileSync(xrayGeoFilePath(dir, 'geosite'), Buffer.alloc(1024)); // 1KB 截断文件
    Object.assign(XRAY_GEO_SOURCES, {
      geosite: `http://127.0.0.1:${port}/geosite.dat`,
      geoip: `http://127.0.0.1:${port}/bad.dat`,
    });
    const st = await ensureXrayGeoFiles(dir, { download: true });
    assert.equal(st.geosite, true, '截断文件应触发重新下载并成功');
    assert.equal(fs.statSync(xrayGeoFilePath(dir, 'geosite')).size > 1024 * 1024, true, '重下后应完整');
    assert.equal(st.geoip, false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  Object.assign(XRAY_GEO_SOURCES, oldSources);
  server.close();
  console.log(`\nXray geo 资源测试：${pass} 通过 / ${fail} 失败`);
  if (fail) {
    for (const [name, e] of failures) console.error(`\n[${name}]\n${e?.stack ?? e}`);
    process.exit(1);
  }
})();
