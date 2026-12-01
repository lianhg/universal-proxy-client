/**
 * 路由规则 / DNS 分流 —— 纯逻辑层
 *
 * 红线（延续「任何配置都不能静默丢失参数」）：
 * 某个内核无法表达的规则，必须作为 issue + skipped 明确返回，并让运行层阻断启动。
 * 绝不允许「忽略几条规则后照常连接」——那会悄悄改变分流行为，属于安全问题。
 */

import type { KernelType, ParseIssue } from '../hub/model.js';
import { issue } from '../hub/util.js';

export type RuleKind =
  | 'DOMAIN' | 'DOMAIN-SUFFIX' | 'DOMAIN-KEYWORD'
  | 'GEOSITE' | 'IP-CIDR' | 'GEOIP'
  | 'PROCESS-NAME' | 'PROCESS-PATH'
  | 'DST-PORT' | 'SRC-PORT' | 'MATCH';

export type RuleAction = 'PROXY' | 'DIRECT' | 'REJECT';

export interface RoutingRule {
  id: string;
  enabled: boolean;
  kind: RuleKind;
  payload: string;
  action: RuleAction;
  comment: string;
}

export interface RoutingConfig {
  rules: RoutingRule[];
  defaultAction: RuleAction;
  bypassLan: boolean;
  dnsEnabled: boolean;
  dnsServers: string[];
  /** Mihomo 下发时自动追加 GEOSITE:cn / GEOIP:cn 国内全量直连（默认开启）；Xray/sing-box 无 geo 资源，自动忽略 */
  autoCnDirect?: boolean;
}

export const RULE_KINDS: RuleKind[] = [
  'DOMAIN', 'DOMAIN-SUFFIX', 'DOMAIN-KEYWORD', 'GEOSITE', 'IP-CIDR', 'GEOIP',
  'PROCESS-NAME', 'PROCESS-PATH', 'DST-PORT', 'SRC-PORT', 'MATCH',
];
export const RULE_ACTIONS: RuleAction[] = ['PROXY', 'DIRECT', 'REJECT'];

let seq = 0;
export function createRule(partial: Partial<RoutingRule> = {}): RoutingRule {
  seq += 1;
  return {
    id: partial.id || `rule-${Date.now().toString(36)}-${seq}`,
    enabled: partial.enabled !== false,
    kind: partial.kind ?? 'DOMAIN-SUFFIX',
    payload: partial.payload ?? '',
    action: partial.action ?? 'PROXY',
    comment: partial.comment ?? '',
  };
}

/**
 * 高频国内站点直连白名单（DOMAIN-SUFFIX，三内核通用表达）。
 * 为什么要这个：旧默认规则只有 MATCH→PROXY 兜底，访问国内网站也会绕道代理节点，
 * 延迟翻倍还吃节点带宽；这里把大流量国内站直接放直连，只有未命中的流量才进代理。
 */
export const CN_DIRECT_SUFFIXES: ReadonlyArray<{ payload: string; comment: string }> = [
  { payload: 'baidu.com', comment: '百度' },
  { payload: 'qq.com', comment: '腾讯门户' },
  { payload: 'tencent.com', comment: '腾讯服务' },
  { payload: 'taobao.com', comment: '淘宝' },
  { payload: 'tmall.com', comment: '天猫' },
  { payload: '1688.com', comment: '阿里批发' },
  { payload: 'alipay.com', comment: '支付宝' },
  { payload: 'aliyun.com', comment: '阿里云' },
  { payload: 'jd.com', comment: '京东' },
  { payload: 'bilibili.com', comment: '哔哩哔哩' },
  { payload: 'weibo.com', comment: '微博' },
  { payload: 'zhihu.com', comment: '知乎' },
  { payload: 'douyin.com', comment: '抖音' },
  { payload: 'kuaishou.com', comment: '快手' },
  { payload: '163.com', comment: '网易' },
  { payload: '126.com', comment: '网易邮箱' },
  { payload: 'netease.com', comment: '网易服务' },
  { payload: 'mi.com', comment: '小米' },
  { payload: 'xiaomi.com', comment: '小米服务' },
  { payload: 'so.com', comment: '360搜索' },
  { payload: '360.cn', comment: '360' },
  { payload: 'csdn.net', comment: 'CSDN' },
  { payload: 'xueqiu.com', comment: '雪球' },
  { payload: 'eastmoney.com', comment: '东方财富' },
  { payload: '10jqka.com.cn', comment: '同花顺' },
  { payload: 'quark.cn', comment: '夸克网盘' },
  { payload: 'uc.cn', comment: 'UC 夸克体系' },
  { payload: 'weiyun.com', comment: '腾讯微云' },
  { payload: 'alipan.com', comment: '阿里云盘' },
  { payload: 'aliyundrive.com', comment: '阿里云盘旧域名' },
  { payload: '123pan.com', comment: '123 云盘' },
  { payload: '115.com', comment: '115 网盘' },
  { payload: '189.cn', comment: '天翼云盘' },
  { payload: 'lanzn.com', comment: '蓝奏云' },
  { payload: 'xunlei.com', comment: '迅雷' },
  // 订阅/节点分享站：本地直连可达，代理出口 IP 被其 WAF 风控（TLS 握手直接断），必须直连
  { payload: 'freedidi.com', comment: 'freedidi 订阅站' },
];

/**
 * 把用户自定义路由规则折算成 PAC 层的直连域名清单。
 *
 * 为什么需要：PAC 是浏览器侧第一道闸，先于内核分流。旧版 PAC 只认代码内白名单
 * （CN_DIRECT_SUFFIXES），用户在规则面板加的 DOMAIN/DOMAIN-SUFFIX DIRECT 规则
 * 只在内核层生效——流量已经被 PAC 判去代理端口，内核就算判直连也多绕一圈，
 * 且代理出口被风控的站（如 freedidi）会在内核连代理前就断。此处把用户规则
 * 同步进 PAC，做到「一处添加、双层生效」。
 *
 * 语义对齐内核「自上而下、先命中先生效」：
 *  - 用户 DIRECT 域名 → 并入直连清单（PAC 直接直连，不进代理端口）
 *  - 用户 PROXY 域名 → 从内置白名单剔除（用户显式要它走代理，优先于内置直连）
 *  - 只认 DOMAIN / DOMAIN-SUFFIX（PAC 只能按域名匹配，GEOIP/IP-CIDR 等交由内核层）
 *  - 停用规则不参与，避免用户关掉规则却仍在 PAC 生效
 */
export function pacDirectSuffixes(routing?: RoutingConfig | null): string[] {
  const direct = new Set<string>();
  const proxy = new Set<string>();
  const add = (payload: string, target: Set<string>) => {
    const v = payload.trim().toLowerCase().replace(/'/g, '');
    if (v) target.add(v);
  };
  for (const r of routing?.rules ?? []) {
    if (!r.enabled) continue;
    if (r.kind !== 'DOMAIN' && r.kind !== 'DOMAIN-SUFFIX') continue;
    if (r.action === 'DIRECT') add(r.payload, direct);
    else if (r.action === 'PROXY') add(r.payload, proxy);
  }
  // 内置白名单打底，剔除被用户显式改走代理的域名，再并入用户直连域名
  const out = new Set<string>();
  for (const d of CN_DIRECT_SUFFIXES) if (!proxy.has(d.payload)) out.add(d.payload);
  for (const d of direct) if (!proxy.has(d)) out.add(d);
  return [...out];
}

/** 1.1.x 的默认规则集（仅 3 条）；升级后用于识别「用户没自定义过规则」从而平滑迁移 */
const LEGACY_DEFAULT_RULES: ReadonlyArray<{ kind: RuleKind; payload: string; action: RuleAction }> = [
  { kind: 'DOMAIN-SUFFIX', payload: 'localhost', action: 'DIRECT' },
  { kind: 'DOMAIN-SUFFIX', payload: 'local', action: 'DIRECT' },
  { kind: 'MATCH', payload: '', action: 'PROXY' },
];

/** 判断规则列表是否还是 1.1.x 的旧默认（用户没改过）：是则升级时替换为新默认规则集 */
export function isLegacyDefaultRules(rules: RoutingRule[]): boolean {
  const active = rules.filter(r => r.enabled);
  if (active.length !== LEGACY_DEFAULT_RULES.length) return false;
  return active.every((r, i) =>
    r.kind === LEGACY_DEFAULT_RULES[i].kind &&
    r.payload === LEGACY_DEFAULT_RULES[i].payload &&
    r.action === LEGACY_DEFAULT_RULES[i].action);
}

/** 默认规则三内核都能完整表达（GEOSITE/GEOIP 需要 geo 资源文件，只给 Mihomo 用户手动添加），避免用户一选 Xray 就被规则能力差异挡住 */
export const DEFAULT_ROUTING_CONFIG: RoutingConfig = {
  rules: [
    createRule({ kind: 'DOMAIN-SUFFIX', payload: 'localhost', action: 'DIRECT', comment: '本机地址直连' }),
    createRule({ kind: 'DOMAIN-SUFFIX', payload: 'local', action: 'DIRECT', comment: '本地域名直连' }),
    ...CN_DIRECT_SUFFIXES.map(d => createRule({ kind: 'DOMAIN-SUFFIX', payload: d.payload, action: 'DIRECT', comment: `国内直连：${d.comment}` })),
    createRule({ kind: 'MATCH', payload: '', action: 'PROXY', comment: '其余流量走代理' }),
  ],
  defaultAction: 'PROXY',
  bypassLan: true,
  dnsEnabled: true,
  dnsServers: ['223.5.5.5', '119.29.29.29', '8.8.8.8'],
};

export function cloneRoutingConfig(input?: Partial<RoutingConfig>): RoutingConfig {
  const base = DEFAULT_ROUTING_CONFIG;
  return {
    rules: (input?.rules ?? base.rules).map(r => ({ ...r })),
    defaultAction: input?.defaultAction ?? base.defaultAction,
    bypassLan: input?.bypassLan ?? base.bypassLan,
    dnsEnabled: input?.dnsEnabled ?? base.dnsEnabled,
    dnsServers: [...(input?.dnsServers?.length ? input.dnsServers : base.dnsServers)],
    autoCnDirect: input?.autoCnDirect ?? true,
  };
}

/** 单条规则校验；返回具体问题列表，空数组表示可用 */
export function validateRule(rule: RoutingRule): string[] {
  const errs: string[] = [];
  if (!RULE_KINDS.includes(rule.kind)) errs.push(`未知规则类型「${rule.kind}」`);
  if (!RULE_ACTIONS.includes(rule.action)) errs.push(`未知动作「${rule.action}」`);
  const p = rule.payload.trim();
  if (rule.kind !== 'MATCH' && !p) errs.push('规则内容不能为空');
  if (rule.kind === 'IP-CIDR' && p && !/^[0-9a-fA-F:.]+\/\d{1,3}$/.test(p)) {
    errs.push(`IP-CIDR 格式不合法：${p}（示例 192.168.0.0/16）`);
  }
  if (/^(DST|SRC)-PORT$/.test(rule.kind) && p && !/^\d{1,5}(-\d{1,5})?(,\d{1,5}(-\d{1,5})?)*$/.test(p)) {
    errs.push(`端口格式不合法：${p}（示例 80,443 或 8000-9000）`);
  }
  if (/^DOMAIN/.test(rule.kind) && p && /[\s,:]/.test(p)) {
    errs.push(`域名不能包含空格 / 逗号 / 冒号：${p}`);
  }
  return errs;
}

export function validateRouting(cfg: RoutingConfig): ParseIssue[] {
  const out: ParseIssue[] = [];
  cfg.rules.filter(r => r.enabled).forEach((r, i) => {
    for (const m of validateRule(r)) {
      out.push(issue('error', 'INVALID_VALUE', `第 ${i + 1} 条规则（${r.kind} ${r.payload}）：${m}`, { field: 'rules', value: r.id }));
    }
  });
  if (cfg.dnsEnabled && !cfg.dnsServers.length) {
    out.push(issue('error', 'INVALID_VALUE', '已开启 DNS 分流但没有填写 DNS 服务器', { field: 'dnsServers' }));
  }
  return out;
}

/**
 * 解析 Clash / Mihomo 规则文本（兼容 FlClash 等导出的完整 rules 段）。
 * 无法识别的类型逐行作为 issue 返回，不静默丢弃；`no-resolve` 等选项会保留到 comment。
 *
 * 兼容性处理（均以 info issue 明示，绝不静默改语义）：
 *  - YAML 列表行 `- 'DOMAIN,x,DIRECT'`：剥前缀与引号
 *  - IP-CIDR6 → IP-CIDR（内核按地址族自动识别 IPv6）
 *  - 第三段为自定义策略组名（非 PROXY/DIRECT/REJECT）→ 按「走代理」导入并提示核对；
 *    本客户端无策略组，所有代理流量统一走当前节点，语义等价
 *  - `MATCH,组名` 两字段写法同上
 */
export function parseRuleText(text: string): { rules: RoutingRule[]; issues: ParseIssue[] } {
  const rules: RoutingRule[] = [];
  const issues: ParseIssue[] = [];
  String(text ?? '').split(/\r?\n/).forEach((raw, i) => {
    let line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) return;
    // 兼容 YAML 列表行：`- 'DOMAIN,x,DIRECT'` / `- DOMAIN,x,DIRECT`
    line = line.replace(/^-\s+/, '').trim();
    const unquote = (s: string) => s.trim().replace(/^['"]+|['"]+$/g, '').trim();
    const parts = line.split(',').map(unquote);
    let kind = parts[0].toUpperCase() as RuleKind;
    let payload = unquote(parts[1] ?? '');
    let action = unquote(parts[2] ?? '').toUpperCase() as RuleAction;
    const notes: string[] = parts.slice(3).map(unquote).filter(Boolean);
    // Clash 常见两字段写法 `MATCH,PROXY`；`MATCH,星辰加速`（自定义组名）按走代理处理
    if (kind === 'MATCH' && parts.length === 2) {
      if (RULE_ACTIONS.includes(payload.toUpperCase() as RuleAction)) {
        action = payload.toUpperCase() as RuleAction;
        payload = '';
        notes.length = 0;
      } else if (payload) {
        notes.unshift(`原组名:${payload}`);
        action = 'PROXY';
        payload = '';
        issues.push(issue('info', 'ENHANCED', `第 ${i + 1} 行：自定义策略组「${parts[1]}」已按「走代理」导入（本客户端代理流量统一走当前节点），请核对该组确为代理组`));
      }
    }
    // Clash legacy 的 IPv6 类型：IP-CIDR6 → IP-CIDR（内核按地址族自动识别）
    if ((kind as string) === 'IP-CIDR6') {
      kind = 'IP-CIDR';
      notes.push('源自IP-CIDR6');
      issues.push(issue('info', 'ENHANCED', `第 ${i + 1} 行：IP-CIDR6 已按 IP-CIDR 导入（内核按地址族自动识别 IPv6）`));
    }
    // 第三段是自定义策略组名（如「星辰加速」）：本客户端无策略组，统一按走代理导入
    if (parts[2] && !RULE_ACTIONS.includes(action)) {
      notes.unshift(`原组名:${parts[2]}`);
      action = 'PROXY';
      issues.push(issue('info', 'ENHANCED', `第 ${i + 1} 行：自定义策略组「${parts[2]}」已按「走代理」导入，请核对该组确为代理组`));
    }
    if (!RULE_KINDS.includes(kind)) {
      issues.push(issue('error', 'PARSE_ERROR', `第 ${i + 1} 行规则类型「${parts[0]}」无法识别，已拒绝导入：${line.slice(0, 120)}`, { value: line.slice(0, 200) }));
      return;
    }
    if (!RULE_ACTIONS.includes(action)) {
      issues.push(issue('error', 'PARSE_ERROR', `第 ${i + 1} 行动作「${parts[2] ?? '空'}」无法识别，已拒绝导入：${line.slice(0, 120)}`, { value: line.slice(0, 200) }));
      return;
    }
    const rule = createRule({ kind, payload, action, comment: notes.join(' ') });
    const errs = validateRule(rule);
    if (errs.length) {
      issues.push(issue('error', 'INVALID_VALUE', `第 ${i + 1} 行：${errs.join('；')}`, { value: line.slice(0, 200) }));
      return;
    }
    rules.push(rule);
  });
  return { rules, issues };
}

export function serializeRuleText(rules: RoutingRule[]): string {
  return rules.map(r => {
    // MATCH 无 payload，但保留空位，保证「导出 → 再导入」字段不会错位
    const cells = r.kind === 'MATCH'
      ? ['MATCH', '', r.action, ...(r.comment ? [r.comment] : [])]
      : [r.kind, r.payload, r.action, ...(r.comment ? [r.comment] : [])];
    return cells.join(',').replace(/,\s*$/, '');
  }).join('\n');
}

/* ───────────────────── 各内核能力矩阵 ───────────────────── */

const UNSUPPORTED: Record<KernelType, Partial<Record<RuleKind, string>>> = {
  xray: {
    'PROCESS-NAME': 'Xray routing 不支持按进程名匹配（无进程信息来源）',
    'PROCESS-PATH': 'Xray routing 不支持按进程路径匹配',
    'SRC-PORT': 'Xray 支持 sourcePort，但转换需要逐条拆分端口段，当前未实现以避免静默丢失',
  },
  'sing-box': {
    GEOSITE: 'sing-box 的 geosite 需要 rule_set / geosite 资源，当前未随程序分发；请改用 DOMAIN-SUFFIX 或切换 Mihomo',
    GEOIP: 'sing-box 的 geoip 需要 rule_set / geoip 资源，当前未随程序分发；请改用 IP-CIDR 或切换 Mihomo',
    'SRC-PORT': 'sing-box 路由规则无 source_port 字段，无法表达',
  },
  mihomo: {},
};

export function unsupportedKinds(kernel: KernelType): Partial<Record<RuleKind, string>> {
  return UNSUPPORTED[kernel] ?? {};
}

/**
 * Xray / sing-box 的 outbound tag 是节点名，另有内置的 direct 与 block；
 * 不存在名为 "proxy" 的出站，指向它会导致内核启动失败。
 */
function actionOutbound(action: RuleAction, kernel: KernelType, proxyTag: string): string {
  if (action === 'DIRECT') return 'direct';
  if (action === 'REJECT') return 'block';
  return kernel === 'mihomo' ? 'PROXY' : proxyTag;
}

function portList(p: string): number[] {
  const out: number[] = [];
  for (const seg of p.split(',')) {
    const m = seg.trim().match(/^(\d+)(?:-(\d+))?$/);
    if (!m) continue;
    const a = Number(m[1]), b = m[2] ? Number(m[2]) : a;
    for (let v = a; v <= b && out.length < 64; v++) out.push(v);
  }
  return out;
}

export interface RoutingBuildResult {
  kernel: KernelType;
  /** 可直接写进内核配置的对象 / 字符串 */
  items: unknown[];
  /** 未能下发的规则（原样返回，供 UI 列出） */
  skipped: RoutingRule[];
  issues: ParseIssue[];
  applied: number;
}

/** 按内核生成规则；任何无法表达的规则都进 skipped + issues */
export interface RoutingBuildOptions {
  /** Xray geo 资源可用性（由运行层 ensureXrayGeoFiles 探测/下载后传入）；缺省视为不可用，不追加 geo 规则 */
  xrayGeo?: { geosite?: boolean; geoip?: boolean };
}

export function buildRoutingForKernel(cfg: RoutingConfig, kernel: KernelType, proxyTag = 'PROXY', opts?: RoutingBuildOptions): RoutingBuildResult {
  const issues: ParseIssue[] = [];
  const skipped: RoutingRule[] = [];
  const items: unknown[] = [];
  const active = cfg.rules.filter(r => r.enabled);
  const bad = unsupportedKinds(kernel);

  for (const r of active) {
    if (bad[r.kind]) {
      skipped.push(r);
      issues.push(issue('error', 'KERNEL_LIMIT',
        `内核 ${kernel} 无法下发规则「${r.kind},${r.payload},${r.action}」：${bad[r.kind]}。请禁用该规则、改用支持的写法或切换内核。`,
        { kernel, field: 'rules', value: serializeRuleText([r]) }));
      continue;
    }
    const out = actionOutbound(r.action, kernel, proxyTag);
    if (kernel === 'xray') {
      const rule: Record<string, unknown> = { type: 'field', outboundTag: out };
      if (r.kind === 'DOMAIN') rule.domain = [r.payload];
      else if (r.kind === 'DOMAIN-SUFFIX') rule.domain = [`domain:${r.payload}`];
      else if (r.kind === 'DOMAIN-KEYWORD') rule.domain = [`keyword:${r.payload}`];
      else if (r.kind === 'GEOSITE') rule.domain = [`geosite:${r.payload.toLowerCase()}`];
      else if (r.kind === 'GEOIP') rule.ip = [`geoip:${r.payload.toLowerCase()}`];
      else if (r.kind === 'IP-CIDR') rule.ip = [r.payload];
      else if (r.kind === 'DST-PORT') rule.port = r.payload;
      else if (r.kind === 'PROCESS-NAME' || r.kind === 'PROCESS-PATH') { /* 已在上方拦截 */ }
      else if (r.kind === 'MATCH') rule.network = 'tcp,udp'; // Xray 拒绝只有 outboundTag 的规则（"no effective fields"），tcp+udp 即全匹配
      items.push(rule);
    } else if (kernel === 'sing-box') {
      const rule: Record<string, unknown> = { outbound: out };
      if (r.kind === 'DOMAIN') rule.domain = [r.payload];
      else if (r.kind === 'DOMAIN-SUFFIX') rule.domain_suffix = [r.payload];
      else if (r.kind === 'DOMAIN-KEYWORD') rule.domain_keyword = [r.payload];
      else if (r.kind === 'IP-CIDR') rule.ip_cidr = [r.payload];
      else if (r.kind === 'PROCESS-NAME') rule.process_name = [r.payload];
      else if (r.kind === 'PROCESS-PATH') rule.process_path = [r.payload];
      else if (r.kind === 'DST-PORT') rule.port = portList(r.payload);
      else if (r.kind === 'MATCH') rule.network = ['tcp', 'udp']; // sing-box 校验"missing conditions"，tcp+udp 即全匹配
      items.push(rule);
    } else {
      const text = r.kind === 'MATCH'
        ? `MATCH,${r.action}`
        : `${r.kind},${r.payload},${r.action}${r.comment ? ',' + r.comment : ''}`;
      items.push(text);
    }
  }

  // 内核层国内全量直连（借鉴 FlClash：分流在内核 rule 层做，系统代理只负责把流量送进来）。
  // 白名单只有 37 个高频站，白名单外的国内站走节点会绕路且暴露国外 IP。
  // - Mihomo：运行时自动下载 geo 数据，默认追加 GEOSITE/GEOIP cn
  // - Xray：geoip.dat / geosite.dat 由运行层按需下载（见 main/runtime/geo-files.ts），
  //   下载成功才追加（opts.xrayGeo 标记文件可用性），缺文件时绝不追加——内核会拒绝加载
  // 用户已手动配置过 GEOSITE/GEOIP 的 cn 规则时不重复追加，尊重手动配置。
  // 注意：必须插在第一条 MATCH 兜底之前——内核规则自上而下匹配，落在兜底之后的规则永远不生效。
  if (cfg.autoCnDirect !== false && (kernel === 'mihomo' || kernel === 'xray')) {
    const hasGeositeCn = active.some(r => r.kind === 'GEOSITE' && r.payload.toLowerCase() === 'cn');
    const hasGeoipCn = active.some(r => r.kind === 'GEOIP' && r.payload.toLowerCase() === 'cn');
    const wantGeosite = !hasGeositeCn && (kernel === 'mihomo' || opts?.xrayGeo?.geosite === true);
    const wantGeoip = !hasGeoipCn && (kernel === 'mihomo' || opts?.xrayGeo?.geoip === true);
    if (wantGeosite || wantGeoip) {
      let insertAt = items.length;
      if (kernel === 'mihomo') {
        const matchIdx = items.findIndex(x => typeof x === 'string' && x.startsWith('MATCH'));
        insertAt = matchIdx >= 0 ? matchIdx : items.length;
      } else {
        const catchAllIdx = items.findIndex(x => typeof x === 'object' && x !== null && (x as Record<string, unknown>).network === 'tcp,udp');
        insertAt = catchAllIdx >= 0 ? catchAllIdx : items.length;
      }
      const extra: unknown[] = [];
      if (wantGeosite) {
        extra.push(kernel === 'mihomo'
          ? 'GEOSITE,cn,DIRECT,自动：国内域名全量直连'
          : { type: 'field', outboundTag: 'direct', domain: ['geosite:cn'] });
      }
      if (wantGeoip) {
        extra.push(kernel === 'mihomo'
          ? 'GEOIP,cn,DIRECT,no-resolve,自动：国内IP全量直连'
          : { type: 'field', outboundTag: 'direct', ip: ['geoip:cn'] });
      }
      items.splice(insertAt, 0, ...extra);
      issues.push(issue('info', 'ENHANCED',
        `已为 ${kernel === 'mihomo' ? 'Mihomo' : 'Xray'} 自动追加国内全量直连（geosite:cn / geoip:cn），白名单外的国内站也走本地网络`,
        { kernel }));
    }
  }

  // 收尾：保证任何内核都有一个兜底规则，否则内核的默认行为可能与用户预期不同
  const hasCatchAll = active.some(r => r.kind === 'MATCH' && !bad[r.kind]);
  if (!hasCatchAll) {
    if (kernel === 'xray') items.push({ type: 'field', outboundTag: actionOutbound(cfg.defaultAction, kernel, proxyTag), network: 'tcp,udp' });
    else if (kernel === 'sing-box') items.push({ outbound: actionOutbound(cfg.defaultAction, kernel, proxyTag), network: ['tcp', 'udp'] });
    else items.push(`MATCH,${cfg.defaultAction}`);
    issues.push(issue('info', 'DEGRADED',
      `规则列表没有 MATCH 兜底，已按默认动作 ${cfg.defaultAction} 补一条（不会静默改变分流方向）`, { kernel }));
  }
  return { kernel, items, skipped, issues, applied: items.length - (hasCatchAll ? 0 : 1) };
}

/** 供 UI 展示的能力矩阵 */
export function routingCoverage() {
  return (['xray', 'sing-box', 'mihomo'] as KernelType[]).map(kernel => ({
    kernel,
    supported: RULE_KINDS.filter(k => !unsupportedKinds(kernel)[k]),
    unsupported: Object.entries(unsupportedKinds(kernel)).map(([kind, reason]) => ({ kind, reason: String(reason) })),
  }));
}
