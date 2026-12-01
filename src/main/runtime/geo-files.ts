/**
 * Xray geo 资源文件按需下载（geoip.dat / geosite.dat）
 *
 * 借鉴 FlClash：国内分流在内核 rule 层全量做（GEOSITE:cn / GEOIP:cn 直连），
 * 不依赖手工维护的域名白名单。Mihomo 运行时会自己下载 geo 数据，
 * Xray 不会——这里在连接前探测并按需下载到 xray.exe 同目录（Xray 默认资源目录）。
 *
 * 下载源与 config-builder 的 geox-url 一致（fastly.jsdelivr 镜像 MetaCubeX meta-rules-dat），
 * 该格式对 Xray / v2ray / Mihomo 通用。
 *
 * 失败哲学：下载失败绝不阻断连接，返回 false 让运行层跳过 geo 规则、回落到
 * 域名白名单分流——宁可少分流，不能连不上。
 */

import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';

export const XRAY_GEO_SOURCES = {
  geosite: 'https://fastly.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geosite.dat',
  geoip: 'https://fastly.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geoip.dat',
} as const;

export type XrayGeoKind = keyof typeof XRAY_GEO_SOURCES;
/** 小于该大小的 geo 文件视为损坏（截断 / 错误页），重新下载 */
const MIN_GEO_BYTES = 1_000_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 4;

export interface XrayGeoStatus {
  geosite: boolean;
  geoip: boolean;
  /** 本次实际下载了哪些文件（日志用） */
  downloaded: XrayGeoKind[];
}

export function xrayGeoFilePath(binDir: string, kind: XrayGeoKind): string {
  return path.join(binDir, kind === 'geosite' ? 'geosite.dat' : 'geoip.dat');
}

function geoFileHealthy(file: string): boolean {
  try {
    const st = fs.statSync(file);
    return st.isFile() && st.size >= MIN_GEO_BYTES;
  } catch {
    return false;
  }
}

/** GET 下载到临时文件再原子改名；跟随重定向；任何失败都返回 false（不抛错） */
async function downloadToFile(url: string, dest: string): Promise<boolean> {
  const tmp = `${dest}.tmp-${process.pid}`;
  try {
    await new Promise<void>((resolve, reject) => {
      const get = (current: string, redirects: number): void => {
        const mod = current.startsWith('https:') ? https : http;
        const req = mod.get(current, { timeout: DOWNLOAD_TIMEOUT_MS }, res => {
          const status = res.statusCode ?? 0;
          const loc = res.headers.location;
          if (status >= 300 && status < 400 && loc) {
            res.resume();
            if (redirects >= MAX_REDIRECTS) return reject(new Error(`重定向超过 ${MAX_REDIRECTS} 次`));
            return get(new URL(loc, current).toString(), redirects + 1);
          }
          if (status !== 200) {
            res.resume();
            return reject(new Error(`HTTP ${status}`));
          }
          const out = fs.createWriteStream(tmp);
          res.on('error', reject);
          out.on('error', reject);
          out.on('finish', () => out.close(() => resolve()));
          res.pipe(out);
        });
        req.on('timeout', () => req.destroy(new Error('下载超时')));
        req.on('error', reject);
      };
      get(url, 0);
    });
    if (!geoFileHealthy(tmp)) throw new Error('下载内容过小，疑似错误页或截断');
    fs.renameSync(tmp, dest);
    return true;
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    return false;
  }
}

/**
 * 确保 bin 目录下 geoip.dat / geosite.dat 可用。
 * opts.download 缺省为 false —— 只探测本地文件（测试 / 快速路径，零网络依赖）；
 * 显式传 true 才会下载缺失文件（生产 main.ts 打开）。
 * 返回每个文件是否可用，供 buildRoutingForKernel 决定是否追加 geo 规则。
 */
export async function ensureXrayGeoFiles(
  binDir: string,
  opts?: { download?: boolean; kinds?: readonly XrayGeoKind[] },
): Promise<XrayGeoStatus> {
  const kinds = opts?.kinds ?? (['geosite', 'geoip'] as const);
  const status: XrayGeoStatus = { geosite: false, geoip: false, downloaded: [] };
  for (const kind of kinds) {
    const dest = xrayGeoFilePath(binDir, kind);
    if (geoFileHealthy(dest)) {
      status[kind] = true;
      continue;
    }
    if (opts?.download !== true) continue;
    if (await downloadToFile(XRAY_GEO_SOURCES[kind], dest)) {
      status[kind] = true;
      status.downloaded.push(kind);
    }
  }
  return status;
}
