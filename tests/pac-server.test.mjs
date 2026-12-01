/**
 * PAC HTTP 服务回归测试（v1.7.1：AutoConfigURL 从 file:// 迁移到 http://）
 *
 * 背景：file:///...pac.js 形式的 AutoConfigURL 会被 .NET / IE 内核系解析器拒绝，
 * PAC 解析退化为 DIRECT —— 系统代理显示「已接管」但浏览器不走代理，界面 0 B/s。
 * 本测试锁死：服务可用、脚本可更新、端口占用自动顺延、路径/方法白名单。
 *
 * 运行：node tests/pac-server.test.mjs（需先 tsc -p tsconfig.main.build.json）
 * 只监听 127.0.0.1 高位端口，不写注册表、不启动内核。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { startPacHttpServer, updatePacScript, stopPacHttpServer, resetPacServerForTest,
  PAC_HTTP_PORT_BASE, PAC_HTTP_PATH, PAC_CONTENT_TYPE } from '../.main-build/main/runtime/pac-server.js';

let pass = 0, fail = 0;
const failures = [];
function t(name, fn) {
  return Promise.resolve().then(fn).then(
    () => { pass++; console.log('  ✓ ' + name); },
    e => { fail++; failures.push([name, e]); console.log('  ✗ ' + name + ' → ' + (e?.message ?? e)); },
  );
}

const SCRIPT_A = 'function FindProxyForURL(url, host) { return "PROXY 127.0.0.1:21812; DIRECT"; }';
const SCRIPT_B = 'function FindProxyForURL(url, host) { return "PROXY 127.0.0.1:21899; DIRECT"; }';

function fetch(url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

const tasks = [
  () => t('启动服务并 GET /pac.js 返回脚本与正确 Content-Type', async () => {
    const handle = await startPacHttpServer(SCRIPT_A);
    assert.equal(handle.port, PAC_HTTP_PORT_BASE, '默认端口应为 21814');
    assert.equal(handle.url, `http://127.0.0.1:${PAC_HTTP_PORT_BASE}${PAC_HTTP_PATH}`);
    const r = await fetch(handle.url);
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], PAC_CONTENT_TYPE);
    assert.equal(r.body, SCRIPT_A, '返回的 PAC 脚本内容必须与初始脚本一致');
  }),

  () => t('HEAD /pac.js 返回 200 且无响应体', async () => {
    const r = await fetch(`http://127.0.0.1:${PAC_HTTP_PORT_BASE}${PAC_HTTP_PATH}`, 'HEAD');
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], PAC_CONTENT_TYPE);
    assert.equal(r.body, '');
  }),

  () => t('updatePacScript 后新脚本立即生效（并行切换端口漂移场景）', async () => {
    updatePacScript(SCRIPT_B);
    const r = await fetch(`http://127.0.0.1:${PAC_HTTP_PORT_BASE}${PAC_HTTP_PATH}`);
    assert.equal(r.body, SCRIPT_B, 'PAC 必须立即返回新指向端口，否则切换后代理指向旧内核端口');
  }),

  () => t('重复 startPacHttpServer 幂等：不换端口、更新脚本', async () => {
    const again = await startPacHttpServer(SCRIPT_A);
    assert.equal(again.port, PAC_HTTP_PORT_BASE);
    const r = await fetch(again.url);
    assert.equal(r.body, SCRIPT_A);
  }),

  () => t('其他路径 404、POST 方法 405', async () => {
    const nf = await fetch(`http://127.0.0.1:${PAC_HTTP_PORT_BASE}/other`);
    assert.equal(nf.status, 404);
    const m = await fetch(`http://127.0.0.1:${PAC_HTTP_PORT_BASE}${PAC_HTTP_PATH}`, 'POST');
    assert.equal(m.status, 405);
  }),

  () => t('端口被占用时自动顺延到下一可用端口', async () => {
    await stopPacHttpServer();
    const blocker = http.createServer(() => {});
    await new Promise(r => blocker.listen(PAC_HTTP_PORT_BASE, '127.0.0.1', r));
    try {
      const handle = await startPacHttpServer(SCRIPT_A);
      assert.equal(handle.port, PAC_HTTP_PORT_BASE + 1, '21814 被占应顺延到 21815');
      const r = await fetch(handle.url);
      assert.equal(r.body, SCRIPT_A);
    } finally {
      await new Promise(r => blocker.close(r));
    }
  }),

  () => t('stopPacHttpServer 后端口不再监听，再次启动恢复正常', async () => {
    await stopPacHttpServer();
    await assert.rejects(() => fetch(`http://127.0.0.1:${PAC_HTTP_PORT_BASE}${PAC_HTTP_PATH}`),
      /ECONNREFUSED|socket|connect/i, '服务已停，连接应被拒绝');
    const handle = await startPacHttpServer(SCRIPT_A);
    assert.equal(handle.port, PAC_HTTP_PORT_BASE, '重开应回到默认端口');
  }),
];

(async () => {
  for (const task of tasks) await task();
  await stopPacHttpServer();
  resetPacServerForTest();
  console.log(`\nPAC HTTP 服务测试：${pass} 通过 / ${fail} 失败`);
  if (fail) {
    for (const [name, e] of failures) console.error(`\n[${name}]\n${e?.stack ?? e}`);
    process.exit(1);
  }
})();
