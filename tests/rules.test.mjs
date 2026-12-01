/**
 * 路由规则 / DNS 分流 —— 纯逻辑回归测试
 * 运行：node tests/rules.test.mjs
 * 需先执行：npx tsc -p tsconfig.runtime.build.json
 *
 * 覆盖：规则文本解析与拒绝、三内核转换、outbound tag 正确性、不支持规则绝不静默丢失、
 *       运行配置接线（含阻断启动）、DNS 服务器来自自定义配置。
 */
import assert from 'node:assert/strict';
import * as H from '../.runtime-build/hub/index.js';
import * as R from '../.runtime-build/runtime/rules.js';
import * as C from '../.runtime-build/runtime/config-builder.js';
import * as T from '../.runtime-build/runtime/types.js';

let pass = 0, fail = 0;
const failures = [];
function t(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; failures.push([name, e]); console.log('  ✗ ' + name + ' → ' + (e?.message ?? e)); }
}
const UUID = 'b831381d-6324-4d53-ad4f-8cda48b30811';
const vless = H.importText(`vless://${UUID}@hk01.example.net:443?encryption=none&security=reality&pbk=abcKEY&sni=www.microsoft.com&type=ws&path=%2Fws#VLESS-Reality`).nodes[0];
const settings = () => T.mergeRuntimeSettings();

console.log('\n── 规则文本解析 ──');
t('Clash 规则文本解析，注释与空行跳过', () => {
  const r = R.parseRuleText('# 注释\nDOMAIN-SUFFIX,google.com,PROXY\n\nGEOSITE,cn,DIRECT,no-resolve\nMATCH,PROXY');
  assert.equal(r.rules.length, 3);
  assert.equal(r.rules[0].kind, 'DOMAIN-SUFFIX');
  assert.equal(r.rules[0].payload, 'google.com');
  assert.equal(r.rules[1].comment, 'no-resolve');
  assert.equal(r.issues.length, 0);
});
t('未知类型 / 未知动作逐行拒绝，不静默丢弃', () => {
  const r = R.parseRuleText('MYSTERY,foo,PROXY\nDOMAIN,bar.com,TELEPORT\nDOMAIN,ok.com,DIRECT');
  assert.equal(r.rules.length, 1);
  assert.equal(r.issues.length, 2);
  assert.match(r.issues[0].message, /无法识别/);
});
t('非法 IP-CIDR 与端口被拒绝', () => {
  assert.ok(R.validateRule(R.createRule({ kind: 'IP-CIDR', payload: 'not-a-cidr' })).length);
  assert.ok(R.validateRule(R.createRule({ kind: 'DST-PORT', payload: 'abc' })).length);
  assert.equal(R.validateRule(R.createRule({ kind: 'MATCH', payload: '' })).length, 0);
});
t('导出文本可被重新解析', () => {
  const cfg = R.cloneRoutingConfig();
  const text = R.serializeRuleText(cfg.rules);
  const back = R.parseRuleText(text);
  assert.equal(back.rules.length, cfg.rules.length);
  assert.equal(back.issues.length, 0);
});

console.log('\n── 三内核转换 ──');
t('默认规则三内核都能完整下发（不会一上来就阻断）', () => {
  for (const k of ['xray', 'sing-box', 'mihomo']) {
    const b = R.buildRoutingForKernel(R.cloneRoutingConfig(), k, vless.name);
    assert.equal(b.skipped.length, 0, `${k} 不应有未下发规则：${JSON.stringify(b.issues)}`);
    assert.ok(b.items.length >= 3);
  }
});
t('默认规则包含国内直连白名单（国内站不再绕道代理节点）', () => {
  const cfg = R.cloneRoutingConfig();
  for (const payload of ['baidu.com', 'bilibili.com', 'eastmoney.com', 'xueqiu.com', 'jd.com']) {
    const r = cfg.rules.find(x => x.kind === 'DOMAIN-SUFFIX' && x.payload === payload);
    assert.ok(r, `缺少国内直连规则：${payload}`);
    assert.equal(r.action, 'DIRECT', `${payload} 应为直连`);
    assert.equal(r.enabled, true, `${payload} 应默认启用`);
  }
  const catchAll = cfg.rules.find(x => x.kind === 'MATCH');
  assert.ok(catchAll && catchAll.action === 'PROXY', 'MATCH 兜底必须仍是 PROXY（不影响翻出去）');
});
t('isLegacyDefaultRules：旧默认三条识别为旧版，新默认与自定义规则不算', () => {
  const legacy = [
    R.createRule({ kind: 'DOMAIN-SUFFIX', payload: 'localhost', action: 'DIRECT' }),
    R.createRule({ kind: 'DOMAIN-SUFFIX', payload: 'local', action: 'DIRECT' }),
    R.createRule({ kind: 'MATCH', payload: '', action: 'PROXY' }),
  ];
  assert.equal(R.isLegacyDefaultRules(legacy), true);
  assert.equal(R.isLegacyDefaultRules(R.cloneRoutingConfig().rules), false, '新默认规则集不能被判成旧默认');
  const customized = [...legacy, R.createRule({ kind: 'DOMAIN-SUFFIX', payload: 'foo.com', action: 'PROXY' })];
  assert.equal(R.isLegacyDefaultRules(customized), false, '用户改过的规则集必须原样保留');
  assert.equal(R.isLegacyDefaultRules([]), false);
});
t('Mihomo 自动追加国内全量直连，且在 MATCH 兜底之前；其它内核不追加', () => {
  const b = R.buildRoutingForKernel(R.cloneRoutingConfig(), 'mihomo', vless.name);
  const geositeIdx = b.items.indexOf('GEOSITE,cn,DIRECT,自动：国内域名全量直连');
  const geoipIdx = b.items.indexOf('GEOIP,cn,DIRECT,no-resolve,自动：国内IP全量直连');
  assert.ok(geositeIdx >= 0, 'Mihomo 应自动追加 GEOSITE:cn 直连');
  assert.ok(geoipIdx >= 0, 'Mihomo 应自动追加 GEOIP:cn 直连');
  const matchIdx = b.items.findIndex(x => typeof x === 'string' && x.startsWith('MATCH'));
  assert.ok(matchIdx > geositeIdx && matchIdx > geoipIdx, '自动直连必须在 MATCH 兜底之前');
  assert.ok(b.issues.some(i => i.level === 'info'), '追加行为必须写 info issue，不得静默');
  for (const k of ['xray', 'sing-box']) {
    const b2 = R.buildRoutingForKernel(R.cloneRoutingConfig(), k, vless.name);
    const hasGeo = b2.items.some(x => JSON.stringify(x).includes('geosite') || JSON.stringify(x).includes('geoip'));
    assert.equal(hasGeo, false, `${k} 无 geo 资源，不应追加全量直连`);
  }
});
t('autoCnDirect=false 或用户已有 cn 规则时不重复追加', () => {
  const off = R.buildRoutingForKernel(R.cloneRoutingConfig({ autoCnDirect: false }), 'mihomo', vless.name);
  assert.equal(off.items.some(x => typeof x === 'string' && x.startsWith('GEOSITE,cn')), false, '关闭开关后不应追加');
  const manual = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'GEOSITE', payload: 'cn', action: 'DIRECT' }), R.createRule({ kind: 'GEOIP', payload: 'cn', action: 'DIRECT' }), R.createRule({ kind: 'MATCH', action: 'PROXY' })] });
  const b = R.buildRoutingForKernel(manual, 'mihomo', vless.name);
  assert.equal(b.items.filter(x => typeof x === 'string' && x.startsWith('GEOSITE,cn')).length, 1, '用户已配 GEOSITE:cn 时不重复追加');
  assert.equal(b.items.filter(x => typeof x === 'string' && x.startsWith('GEOIP,cn')).length, 1, '用户已配 GEOIP:cn 时不重复追加');
});
t('Xray DOMAIN-SUFFIX 转成 domain: 前缀', () => {
  const cfg = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'DOMAIN-SUFFIX', payload: 'google.com', action: 'PROXY' }), R.createRule({ kind: 'MATCH', action: 'PROXY' })] });
  const b = R.buildRoutingForKernel(cfg, 'xray', vless.name);
  assert.deepEqual(b.items[0].domain, ['domain:google.com']);
});
t('sing-box DOMAIN-SUFFIX 转成 domain_suffix', () => {
  const cfg = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'DOMAIN-SUFFIX', payload: 'google.com', action: 'DIRECT' })] });
  const b = R.buildRoutingForKernel(cfg, 'sing-box', vless.name);
  assert.deepEqual(b.items[0].domain_suffix, ['google.com']);
  assert.equal(b.items[0].outbound, 'direct');
});
t('Mihomo 输出 Clash 规则字符串，REJECT 可用', () => {
  const cfg = R.cloneRoutingConfig({ autoCnDirect: false, rules: [R.createRule({ kind: 'DOMAIN', payload: 'ads.example', action: 'REJECT' }), R.createRule({ kind: 'MATCH', action: 'PROXY' })] });
  const b = R.buildRoutingForKernel(cfg, 'mihomo', vless.name);
  assert.equal(b.items[0], 'DOMAIN,ads.example,REJECT');
  assert.equal(b.items[1], 'MATCH,PROXY');
});
t('PROXY 指向真实节点 tag，不指向不存在的 "proxy"', () => {
  const cfg = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'MATCH', action: 'PROXY' })] });
  const x = R.buildRoutingForKernel(cfg, 'xray', vless.name);
  const s = R.buildRoutingForKernel(cfg, 'sing-box', vless.name);
  assert.equal(x.items[0].outboundTag, vless.name);
  assert.equal(s.items[0].outbound, vless.name);
});
t('REJECT 指向已有的 block 出站', () => {
  const cfg = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'MATCH', action: 'REJECT' })] });
  assert.equal(R.buildRoutingForKernel(cfg, 'xray', vless.name).items[0].outboundTag, 'block');
  assert.equal(R.buildRoutingForKernel(cfg, 'sing-box', vless.name).items[0].outbound, 'block');
});
t('缺少 MATCH 时补兜底规则并说明', () => {
  const cfg = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'DOMAIN', payload: 'a.com', action: 'DIRECT' })], defaultAction: 'PROXY' });
  const b = R.buildRoutingForKernel(cfg, 'mihomo', vless.name);
  assert.equal(b.items.at(-1), 'MATCH,PROXY');
  assert.ok(b.issues.some(i => i.code === 'DEGRADED'));
});

console.log('\n── Xray geo 全量直连（借鉴 FlClash：分流在内核 rule 层） ──');
t('Xray 用户手动 GEOSITE/GEOIP cn 规则可下发（不再被能力矩阵拦截）', () => {
  const cfg = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'GEOSITE', payload: 'cn', action: 'DIRECT' }), R.createRule({ kind: 'GEOIP', payload: 'cn', action: 'DIRECT', comment: 'no-resolve' }), R.createRule({ kind: 'MATCH', action: 'PROXY' })] });
  const b = R.buildRoutingForKernel(cfg, 'xray', vless.name);
  assert.equal(b.skipped.length, 0, 'GEOSITE/GEOIP 不应被跳过');
  assert.deepEqual(b.items[0], { type: 'field', outboundTag: 'direct', domain: ['geosite:cn'] });
  assert.deepEqual(b.items[1], { type: 'field', outboundTag: 'direct', ip: ['geoip:cn'] });
});
t('Xray geo 资源就绪时自动追加，且在 MATCH 兜底之前', () => {
  const b = R.buildRoutingForKernel(R.cloneRoutingConfig(), 'xray', vless.name, { xrayGeo: { geosite: true, geoip: true } });
  const gsIdx = b.items.findIndex(x => Array.isArray(x.domain) && x.domain[0] === 'geosite:cn');
  const giIdx = b.items.findIndex(x => Array.isArray(x.ip) && x.ip[0] === 'geoip:cn');
  assert.ok(gsIdx >= 0 && giIdx >= 0, '应追加 geosite:cn / geoip:cn 两条直连');
  const catchAllIdx = b.items.findIndex(x => x.network === 'tcp,udp');
  assert.ok(catchAllIdx > gsIdx && catchAllIdx > giIdx, 'geo 规则必须插在全量兜底之前');
});
t('Xray 无 geo 资源（opts 缺省或标记 false）时不追加，回落白名单分流', () => {
  const none = R.buildRoutingForKernel(R.cloneRoutingConfig(), 'xray', vless.name);
  assert.equal(none.items.some(x => JSON.stringify(x).includes('geosite:')), false, '缺省不追加');
  const half = R.buildRoutingForKernel(R.cloneRoutingConfig(), 'xray', vless.name, { xrayGeo: { geosite: true, geoip: false } });
  assert.equal(half.items.some(x => Array.isArray(x.domain) && x.domain[0] === 'geosite:cn'), true, 'geosite 可用则追加');
  assert.equal(half.items.some(x => Array.isArray(x.ip) && x.ip[0] === 'geoip:cn'), false, 'geoip 不可用则跳过');
});
t('Xray 用户已配 cn 规则时，geo 就绪也不重复追加', () => {
  const manual = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'GEOSITE', payload: 'cn', action: 'DIRECT' }), R.createRule({ kind: 'MATCH', action: 'PROXY' })] });
  const b = R.buildRoutingForKernel(manual, 'xray', vless.name, { xrayGeo: { geosite: true, geoip: true } });
  assert.equal(b.items.filter(x => Array.isArray(x.domain) && x.domain[0] === 'geosite:cn').length, 1, '不重复追加 geosite:cn');
  assert.equal(b.items.some(x => Array.isArray(x.ip) && x.ip[0] === 'geoip:cn'), true, 'GEOIP 未手动配置仍会追加');
});
t('Xray DOMAIN-SUFFIX 转成 domain: 前缀', () => {
  const cfg = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'DOMAIN-SUFFIX', payload: 'google.com', action: 'PROXY' }), R.createRule({ kind: 'MATCH', action: 'PROXY' })] });
  const b = R.buildRoutingForKernel(cfg, 'xray', vless.name);
  assert.deepEqual(b.items[0].domain, ['domain:google.com']);
});
t('sing-box DOMAIN-SUFFIX 转成 domain_suffix', () => {
  const cfg = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'DOMAIN-SUFFIX', payload: 'google.com', action: 'DIRECT' })] });
  const b = R.buildRoutingForKernel(cfg, 'sing-box', vless.name);
  assert.deepEqual(b.items[0].domain_suffix, ['google.com']);
  assert.equal(b.items[0].outbound, 'direct');
});
t('Mihomo 输出 Clash 规则字符串，REJECT 可用', () => {
  const cfg = R.cloneRoutingConfig({ autoCnDirect: false, rules: [R.createRule({ kind: 'DOMAIN', payload: 'ads.example', action: 'REJECT' }), R.createRule({ kind: 'MATCH', action: 'PROXY' })] });
  const b = R.buildRoutingForKernel(cfg, 'mihomo', vless.name);
  assert.equal(b.items[0], 'DOMAIN,ads.example,REJECT');
  assert.equal(b.items[1], 'MATCH,PROXY');
});
t('PROXY 指向真实节点 tag，不指向不存在的 "proxy"', () => {
  const cfg = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'MATCH', action: 'PROXY' })] });
  const x = R.buildRoutingForKernel(cfg, 'xray', vless.name);
  const s = R.buildRoutingForKernel(cfg, 'sing-box', vless.name);
  assert.equal(x.items[0].outboundTag, vless.name);
  assert.equal(s.items[0].outbound, vless.name);
});
t('REJECT 指向已有的 block 出站', () => {
  const cfg = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'MATCH', action: 'REJECT' })] });
  assert.equal(R.buildRoutingForKernel(cfg, 'xray', vless.name).items[0].outboundTag, 'block');
  assert.equal(R.buildRoutingForKernel(cfg, 'sing-box', vless.name).items[0].outbound, 'block');
});
t('缺少 MATCH 时补兜底规则并说明', () => {
  const cfg = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'DOMAIN', payload: 'a.com', action: 'DIRECT' })], defaultAction: 'PROXY' });
  const b = R.buildRoutingForKernel(cfg, 'mihomo', vless.name);
  assert.equal(b.items.at(-1), 'MATCH,PROXY');
  assert.ok(b.issues.some(i => i.code === 'DEGRADED'));
});

console.log('\n── 不支持规则绝不静默丢失 ──');
t('Xray 的 PROCESS-NAME 进 skipped 并附具体原因（GEOSITE/GEOIP v1.7.3 起已支持）', () => {
  const cfg = R.cloneRoutingConfig({ rules: [
    R.createRule({ kind: 'PROCESS-NAME', payload: 'chrome.exe', action: 'DIRECT' }),
    R.createRule({ kind: 'GEOSITE', payload: 'cn', action: 'DIRECT' }),
    R.createRule({ kind: 'MATCH', action: 'PROXY' }),
  ] });
  const b = R.buildRoutingForKernel(cfg, 'xray', vless.name);
  assert.equal(b.skipped.length, 1, '只有 PROCESS-NAME 被跳过，GEOSITE 已支持');
  assert.equal(b.issues.filter(i => i.code === 'KERNEL_LIMIT').length, 1);
  assert.match(b.issues[0].message, /进程名/);
  assert.equal(b.items.length, 2, '只有 GEOSITE 与 MATCH 下发（PROCESS-NAME 被跳过）');
  assert.deepEqual(b.items[0].domain, ['geosite:cn'], 'GEOSITE 应正常下发');
});

t('sing-box 的 SRC-PORT 被明确拒绝', () => {
  const cfg = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'SRC-PORT', payload: '1234', action: 'DIRECT' })] });
  const b = R.buildRoutingForKernel(cfg, 'sing-box', vless.name);
  assert.equal(b.skipped.length, 1);
  assert.match(b.issues[0].message, /source_port/);
});
t('能力矩阵列出每个内核的支持与不支持类型', () => {
  const cov = R.routingCoverage();
  assert.equal(cov.length, 3);
  assert.equal(cov.find(c => c.kernel === 'mihomo').unsupported.length, 0);
  assert.ok(cov.find(c => c.kernel === 'xray').unsupported.length > 0);
});

console.log('\n── 运行配置接线 ──');
t('不带 routing 时行为与旧版一致', () => {
  const r = C.buildRuntimeConfig(vless, 'xray', settings());
  assert.equal(r.blockers.length, 0);
  assert.ok(Array.isArray(r.config.routing.rules));
});
t('带自定义规则：Xray routing.rules 含 domain 规则', () => {
  const cfg = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'DOMAIN-SUFFIX', payload: 'example.com', action: 'PROXY' }), R.createRule({ kind: 'MATCH', action: 'PROXY' })] });
  const r = C.buildRuntimeConfig(vless, 'xray', settings(), [], cfg);
  assert.equal(r.blockers.length, 0);
  assert.ok(r.config.routing.rules.some(x => JSON.stringify(x.domain ?? []).includes('example.com')));
});
t('带自定义规则：Mihomo rules 含用户规则且保留兜底', () => {
  const cfg = R.cloneRoutingConfig({ autoCnDirect: false, rules: [R.createRule({ kind: 'DOMAIN', payload: 'ads.example', action: 'REJECT' }), R.createRule({ kind: 'MATCH', action: 'PROXY' })] });
  const r = C.buildRuntimeConfig(vless, 'mihomo', settings(), [], cfg);
  assert.ok(r.config.rules.includes('DOMAIN,ads.example,REJECT'));
  assert.equal(r.config.rules.at(-1), 'MATCH,PROXY');
  assert.doesNotThrow(() => r.text);
});
t('不支持的规则会阻断启动并列入 unmapped', () => {
  const cfg = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'PROCESS-NAME', payload: 'chrome.exe', action: 'DIRECT' }), R.createRule({ kind: 'MATCH', action: 'PROXY' })] });
  const r = C.buildRuntimeConfig(vless, 'xray', settings(), [], cfg);
  assert.ok(r.blockers.length >= 1);
  assert.ok(r.unmapped.some(u => u.includes('PROCESS-NAME')));
  assert.ok(r.issues.some(i => i.code === 'KERNEL_LIMIT'));
});
t('DNS 服务器来自自定义规则配置', () => {
  const cfg = R.cloneRoutingConfig({ dnsServers: ['1.1.1.1', '9.9.9.9'] });
  const r = C.buildRuntimeConfig(vless, 'xray', settings(), [], cfg);
  assert.deepEqual(r.config.dns.servers, ['1.1.1.1', '9.9.9.9']);
});
t('非法规则（空 payload）也会阻断并报字段名', () => {
  const cfg = R.cloneRoutingConfig({ rules: [R.createRule({ kind: 'DOMAIN-SUFFIX', payload: '', action: 'PROXY' })] });
  const r = C.buildRuntimeConfig(vless, 'mihomo', settings(), [], cfg);
  assert.ok(r.blockers.some(b => b.includes('校验失败')));
});

/* ── PAC 层直连清单：用户规则一处添加、双层生效 ── */
t('pacDirectSuffixes 内置白名单打底', () => {
  const list = R.pacDirectSuffixes();
  assert.ok(list.includes('baidu.com'), '内置白名单必须在');
  assert.ok(list.includes('freedidi.com'), 'freedidi 修复也在内置白名单');
  assert.ok(list.length >= 36);
});
t('pacDirectSuffixes 并入用户 DOMAIN/DOMAIN-SUFFIX DIRECT 规则', () => {
  const cfg = R.cloneRoutingConfig({ rules: [
    R.createRule({ kind: 'DOMAIN-SUFFIX', payload: 'mysite.com', action: 'DIRECT' }),
    R.createRule({ kind: 'DOMAIN', payload: 'exact.example', action: 'DIRECT' }),
    R.createRule({ kind: 'GEOIP', payload: 'cn', action: 'DIRECT' }), // PAC 不支持，应忽略
  ] });
  const list = R.pacDirectSuffixes(cfg);
  assert.ok(list.includes('mysite.com'), '用户直连后缀应并入 PAC');
  assert.ok(list.includes('exact.example'), '用户精确域名应并入 PAC');
  assert.ok(!list.includes('cn'), 'GEOIP 不应误入 PAC 域名清单');
});
t('pacDirectSuffixes 用户显式 PROXY 优先于内置直连（含停用规则）', () => {
  const cfg = R.cloneRoutingConfig({ rules: [
    R.createRule({ kind: 'DOMAIN-SUFFIX', payload: 'baidu.com', action: 'PROXY' }),
    R.createRule({ kind: 'DOMAIN-SUFFIX', payload: 'disabled-direct.com', action: 'DIRECT', enabled: false }),
  ] });
  const list = R.pacDirectSuffixes(cfg);
  assert.ok(!list.includes('baidu.com'), '用户显式要走代理的域名应从直连清单剔除');
  assert.ok(!list.includes('disabled-direct.com'), '停用规则不应进入 PAC');
  assert.ok(list.includes('qq.com'), '其他内置白名单不受影响');
});

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) { for (const [n, e] of failures) console.error('  ✗ ' + n, e); process.exit(1); }
