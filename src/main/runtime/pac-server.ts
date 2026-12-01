/**
 * PAC 本地 HTTP 服务
 *
 * 为什么必须用 HTTP 而不是 file://：
 *   AutoConfigURL 指向 file:///...pac.js 时，相当一部分系统代理消费方
 *   （.NET / IE 内核系组件、部分 Chromium 构建的安全策略）不加载 file 协议的
 *   PAC，解析结果退化为 DIRECT——表现为「系统代理已接管但浏览器不走代理」。
 *   Clash 系客户端同样把 PAC 放在 http://127.0.0.1:<port>/pac 上，全平台通用。
 *
 * 服务只绑定 127.0.0.1，端口从 21814 起顺延试探（最多 5 个），只响应：
 *   GET/HEAD /pac.js  → 200 application/x-ns-proxy-autoconfig + 当前脚本
 *   其余路径          → 404
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const PAC_HTTP_PORT_BASE = 21814;
export const PAC_HTTP_PORT_TRIES = 5;
export const PAC_HTTP_PATH = '/pac.js';
export const PAC_CONTENT_TYPE = 'application/x-ns-proxy-autoconfig';

export interface PacServerHandle {
  port: number;
  /** 完整 AutoConfigURL，如 http://127.0.0.1:21814/pac.js */
  url: string;
}

let server: http.Server | null = null;
/** 当前对外提供的 PAC 脚本内容；未初始化前返回安全兜底（全直连，不断网） */
let script = 'function FindProxyForURL(url, host) { return "DIRECT"; }';

/** 当前 PAC 是否已可访问（仅用于测试与状态展示） */
export function pacServerRunning(): boolean {
  return server !== null;
}

/** 仅供测试注入当前脚本；生产路径一律走 startPacHttpServer / updatePacScript */
export function resetPacServerForTest(): void {
  if (server) {
    server.close();
    server = null;
  }
  script = 'function FindProxyForURL(url, host) { return "DIRECT"; }';
}

/**
 * 启动 PAC HTTP 服务并写入初始脚本。已在运行则只更新脚本（幂等）。
 * 端口被占用（其他程序占了 21814）时自动顺延，全占用才失败——失败信息里给出具体端口段。
 */
export function startPacHttpServer(initialScript: string, preferredPort = PAC_HTTP_PORT_BASE): Promise<PacServerHandle> {
  script = initialScript;
  if (server) {
    return Promise.resolve({ port: (server.address() as AddressInfo).port, url: urlOf((server.address() as AddressInfo).port) });
  }
  return new Promise((resolve, reject) => {
    const tryListen = (port: number, left: number): void => {
      const srv = http.createServer(onRequest);
      srv.once('error', err => {
        const code = (err as NodeJS.ErrnoException).code;
        if (left > 0 && (code === 'EADDRINUSE' || code === 'EACCES')) {
          tryListen(port + 1, left - 1);
        } else {
          reject(new Error(`PAC HTTP 服务无法监听 127.0.0.1:${port}-${port + PAC_HTTP_PORT_TRIES - 1}：${code ?? String(err)}`));
        }
      });
      srv.listen(port, '127.0.0.1', () => {
        srv.removeAllListeners('error');
        server = srv;
        // unref：PAC 服务不阻止进程退出（生产里 Electron 有其他常驻句柄；
        // 测试环境没有，不 unref 会让整个测试套件挂起直到超时）
        srv.unref();
        const real = (srv.address() as AddressInfo).port;
        resolve({ port: real, url: urlOf(real) });
      });
    };
    tryListen(preferredPort, PAC_HTTP_PORT_TRIES - 1);
  });
}

/** 更新对外提供的 PAC 脚本（切换节点 / 端口漂移后调用，无需重启服务） */
export function updatePacScript(next: string): void {
  script = next;
}

/** 关闭服务（客户端退出时随进程自然消亡，这里供显式清理与测试使用） */
export function stopPacHttpServer(): Promise<void> {
  const srv = server;
  server = null;
  if (!srv) return Promise.resolve();
  return new Promise(resolve => srv.close(() => resolve()));
}

function urlOf(port: number): string {
  return `http://127.0.0.1:${port}${PAC_HTTP_PATH}`;
}

function onRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  const path = (req.url ?? '').split('?')[0]!;
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (path === PAC_HTTP_PATH) {
      const body = Buffer.from(script, 'utf8');
      res.writeHead(200, {
        'Content-Type': PAC_CONTENT_TYPE,
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found（PAC 地址只允许 GET /pac.js）');
    return;
  }
  res.writeHead(405, { Allow: 'GET, HEAD' });
  res.end();
}
