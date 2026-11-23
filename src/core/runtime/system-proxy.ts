/**
 * 内核运行层 —— 系统代理脚本（纯字符串逻辑，便于测试）
 *
 * 铁律：改动前必须保存原始快照，断开 / 退出时按快照精确恢复。
 * 只实现 Windows（本机目标平台）。macOS / Linux 明确返回不支持，绝不静默假装成功。
 * 脚本由主进程写成临时 .ps1 后用 `-File` 执行（不用 -EncodedCommand：
 * 明文脚本便于用户审计，也不会被杀软把 base64 命令当成可疑行为拦掉）。
 */

import type { SystemProxySnapshot } from './types.js';

const REG_PATH = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

/** 刷新 WinINET，让已运行的浏览器立刻读到新设置 */
const REFRESH = `
try {
  Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class WinInetRefresh { [DllImport("wininet.dll", SetLastError=true, CharSet=CharSet.Auto)] public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength); }' -ErrorAction SilentlyContinue
  [WinInetRefresh]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null
  [WinInetRefresh]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null
} catch { }
`;

export interface ProxyScript {
  script: string;
  platform: string;
  description: string;
}

export function readSystemProxyScript(platform: string): ProxyScript | null {
  if (!platform.startsWith('win')) return null;
  return {
    platform,
    description: '读取当前用户的系统代理原始设置',
    script: `
$ErrorActionPreference = 'SilentlyContinue'
$p = '${REG_PATH}'
$v = Get-ItemProperty -Path $p
[pscustomobject]@{
  proxyEnable   = $v.ProxyEnable
  proxyServer   = $v.ProxyServer
  proxyOverride = $v.ProxyOverride
  autoConfigURL = $v.AutoConfigURL
} | ConvertTo-Json -Compress
`.trim(),
  };
}

export function applySystemProxyScript(platform: string, server: string): ProxyScript | null {
  if (!platform.startsWith('win')) return null;
  return {
    platform,
    description: `启用系统代理 → ${server}（保留原始快照，断开时恢复）`,
    script: `
$ErrorActionPreference = 'Stop'
$p = '${REG_PATH}'
Set-ItemProperty -Path $p -Name ProxyEnable -Value 1 -Type DWord
Set-ItemProperty -Path $p -Name ProxyServer -Value '${server.replace(/'/g, "''")}'
# 本地回环必须绕过代理：否则访问 127.0.0.1 / localhost 会被送回代理端口，
# 内核自己的控制接口、本地调试页面都可能因此连不上。原来有值就合并去重，不整体覆盖。
$need = @('127.0.0.1','localhost','<local>')
$cur = (Get-ItemProperty -Path $p).ProxyOverride
$parts = if ($cur) { @($cur -split ';' | Where-Object { $_ }) } else { @() }
foreach ($n in $need) { if ($parts -notcontains $n) { $parts += $n } }
Set-ItemProperty -Path $p -Name ProxyOverride -Value ($parts -join ';') -Type String
$auto = (Get-ItemProperty -Path $p).AutoConfigURL
if ($auto) { Remove-ItemProperty -Path $p -Name AutoConfigURL }
${REFRESH}
Write-Output 'OK'
`.trim(),
  };
}

export function restoreSystemProxyScript(platform: string, snap: SystemProxySnapshot): ProxyScript | null {
  if (!platform.startsWith('win')) return null;
  const setOrRemove = (name: string, value: string | number | null, type: 'DWord' | 'String') => {
    if (value === null || value === undefined || value === '') {
      return `Remove-ItemProperty -Path $p -Name ${name} -ErrorAction SilentlyContinue`;
    }
    const literal = type === 'DWord' ? String(Number(value) || 0) : `'${String(value).replace(/'/g, "''")}'`;
    return `Set-ItemProperty -Path $p -Name ${name} -Value ${literal}${type === 'DWord' ? ' -Type DWord' : ''}`;
  };
  return {
    platform,
    description: '按启动前的快照恢复系统代理',
    script: `
$ErrorActionPreference = 'SilentlyContinue'
$p = '${REG_PATH}'
${setOrRemove('ProxyEnable', snap.proxyEnable, 'DWord')}
${setOrRemove('ProxyServer', snap.proxyServer, 'String')}
${setOrRemove('ProxyOverride', snap.proxyOverride, 'String')}
${setOrRemove('AutoConfigURL', snap.autoConfigUrl, 'String')}
${REFRESH}
Write-Output 'RESTORED'
`.trim(),
  };
}

/** 解析 read 脚本的 JSON 输出，任何字段缺失都保留为 null（恢复时会删除该键） */
export function parseWindowsSnapshot(stdout: string, platform = 'win32'): SystemProxySnapshot {
  const empty: SystemProxySnapshot = {
    capturedAt: Date.now(), platform,
    proxyEnable: null, proxyServer: null, proxyOverride: null, autoConfigUrl: null,
  };
  const text = String(stdout ?? '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return { ...empty, raw: text.slice(0, 500) };
  try {
    const o = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    const str = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));
    const enable = o.proxyEnable === null || o.proxyEnable === undefined ? null : Number(o.proxyEnable);
    return {
      capturedAt: Date.now(), platform,
      proxyEnable: Number.isFinite(enable as number) ? enable : null,
      proxyServer: str(o.proxyServer),
      proxyOverride: str(o.proxyOverride),
      autoConfigUrl: str(o.autoConfigURL ?? o.autoConfigUrl),
      raw: text.slice(0, 500),
    };
  } catch {
    return { ...empty, raw: text.slice(0, 500) };
  }
}

export function systemProxySupported(platform: string): boolean {
  return platform.startsWith('win');
}

/** 生成给用户的手动配置说明（不支持的平台 / 权限不足时展示，不假装成功） */
export function manualProxyHint(platform: string, server: string): string {
  if (platform.startsWith('win')) {
    return `请在「设置 → 网络和 Internet → 代理」中手动设置 HTTP/SOCKS 代理为 ${server}；使用完毕后记得还原。`;
  }
  if (platform === 'darwin') {
    return `当前版本未实现 macOS 自动设置系统代理。请手动在「系统设置 → 网络 → 代理」中填入 ${server}。`;
  }
  return `当前版本未实现 Linux 桌面环境自动设置系统代理。请手动设置 http_proxy / https_proxy / all_proxy 为 ${server}。`;
}

/* ───────────────────────── PAC 智能分流模式 ─────────────────────────
 * 全局模式的死穴：ProxyEnable=1 指向客户端端口，客户端一关端口就死，
 * 浏览器所有流量（含国内站、网盘下载）全部失败——「不开代理就没网」。
 * PAC 模式把「谁走代理」的判断交给浏览器：
 *   国内域名 / 私网地址 → DIRECT（不经代理端口，客户端关不关都能访问）
 *   其余 → PROXY 127.0.0.1:端口，兜底再 DIRECT（代理死了也不断网）
 */

/** 生成 PAC 脚本（纯字符串逻辑，便于测试）。PAC 运行在 JScript 5.8（ES3），
 *  禁用 endsWith / includes / 箭头函数 / 正则 flags，只用 PAC 内建函数。 */
export function buildPacScript(server: string, directSuffixes: ReadonlyArray<string>): string {
  const list = directSuffixes.map(s => `    '${s.toLowerCase().replace(/'/g, '')}',`).join('\n');
  return `// 自动生成：万能代理客户端（PAC 智能分流）——本文件会被覆盖，勿手改
function FindProxyForURL(url, host) {
  host = String(host).toLowerCase();
  if (isPlainHostName(host)) return 'DIRECT';
  // IPv4 字面量：私网 / 回环直连（isInNet 只对 IP 字面量调用，避免 PAC 内做 DNS 解析拖慢）
  if (/^[0-9.]+$/.test(host)) {
    if (isInNet(host, '127.0.0.0', '255.0.0.0')) return 'DIRECT';
    if (isInNet(host, '10.0.0.0', '255.0.0.0')) return 'DIRECT';
    if (isInNet(host, '192.168.0.0', '255.255.0.0')) return 'DIRECT';
    if (isInNet(host, '172.16.0.0', '255.240.0.0')) return 'DIRECT';
    if (isInNet(host, '169.254.0.0', '255.255.0.0')) return 'DIRECT';
    return 'DIRECT';
  }
  var direct = [
${list}
  ];
  for (var i = 0; i < direct.length; i++) {
    if (dnsDomainIs(host, direct[i])) return 'DIRECT';
  }
  // 兜底 DIRECT：代理不在线时国外站也回落直连，宁可超时也不整个断网
  return 'PROXY ${server.replace(/'/g, '')}; DIRECT';
}
`;
}

/** PAC 模式写入脚本：AutoConfigURL 指向 PAC 文件，关闭全局 ProxyServer */
export function applySystemPacScript(platform: string, pacUrl: string): ProxyScript | null {
  if (!platform.startsWith('win')) return null;
  return {
    platform,
    description: `启用 PAC 智能分流 → ${pacUrl}`,
    script: `
$ErrorActionPreference = 'Stop'
$p = '${REG_PATH}'
Set-ItemProperty -Path $p -Name ProxyEnable -Value 0 -Type DWord
Set-ItemProperty -Path $p -Name AutoConfigURL -Value '${pacUrl.replace(/'/g, "''")}' -Type String
Remove-ItemProperty -Path $p -Name ProxyServer -ErrorAction SilentlyContinue
${REFRESH}
Write-Output 'OK'
`.trim(),
  };
}

/* ───────────────────── 启动自检：清理残留死代理 ───────────────────── */

/**
 * 解析 Windows ProxyServer 值，判断是否指向本机回环端口。
 * 支持两种形态：`127.0.0.1:21812` 与逐协议分号形式 `http=127.0.0.1:21812;https=...`。
 * 返回端口；无法解析 / 混入了非回环地址（可能是用户的其他代理软件）→ null，不动它。
 */
export function parseLoopbackProxyPort(value: string | null | undefined): number | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const entries = text.includes('=')
    ? text.split(';').map(s => s.includes('=') ? s.slice(s.indexOf('=') + 1) : s)
    : [text];
  let port: number | null = null;
  for (const raw of entries) {
    const item = raw.trim();
    if (!item) continue;
    const m = /^(localhost|\[::1\]|(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::ffff:127\.\d{1,3}\.\d{1,3}\.\d{3}\])):(\d{2,5})$/i.exec(item);
    if (!m) return null; // 任何一项不是回环代理就不清理，避免误伤其他软件
    port = Number(m[2]);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  }
  return port;
}

/** 清理脚本：关闭全局代理开关并清掉代理地址（AutoConfigURL 的 PAC 兜底 DIRECT 不断网，不在此处理） */
export function clearSystemProxyScript(platform: string): ProxyScript | null {
  if (!platform.startsWith('win')) return null;
  return {
    platform,
    description: '清理指向死端口的残留系统代理',
    script: `
$ErrorActionPreference = 'Stop'
$p = '${REG_PATH}'
Set-ItemProperty -Path $p -Name ProxyEnable -Value 0 -Type DWord
Remove-ItemProperty -Path $p -Name ProxyServer -ErrorAction SilentlyContinue
${REFRESH}
Write-Output 'OK'
`.trim(),
  };
}
