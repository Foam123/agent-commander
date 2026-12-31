import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { HostPlatform } from '../config/host-platform.js';

export type AppToolHandler = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;

export class AppToolNotFoundError extends Error {
  readonly code = 'APP_TOOL_NOT_FOUND';
  readonly toolName: string;

  constructor(toolName: string) {
    super(`Unknown app tool: ${toolName}`);
    this.name = 'AppToolNotFoundError';
    this.toolName = toolName;
  }
}

export class AppToolRegistry {
  private readonly handlers = new Map<string, AppToolHandler>();

  register(name: string, handler: AppToolHandler): void {
    this.handlers.set(name, handler);
  }

  has(name: string): boolean {
    return this.handlers.has(name);
  }

  names(): string[] {
    return [...this.handlers.keys()];
  }

  async invoke(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const handler = this.handlers.get(name);
    if (!handler) {
      throw new AppToolNotFoundError(name);
    }
    return await handler(args);
  }
}

export interface WebPanelServerOptions {
  getPanelHtml: () => Promise<string>;
  invokeAppTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  hostPlatform: HostPlatform;
  openBrowser?: boolean;
}

export interface OpenPanelResult {
  url: string;
  port: number;
  browserOpened: boolean;
}

type PanelTab = 'workers' | 'agents' | 'usage';

interface WebBridgePayload {
  token: string;
  hostPlatform: HostPlatform;
  initialTab?: PanelTab;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function isPanelTab(value: string | null | undefined): value is PanelTab {
  return value === 'workers' || value === 'agents' || value === 'usage';
}

function serializeTokenEqual(expectedToken: string, providedToken: string | undefined): boolean {
  if (typeof providedToken !== 'string' || providedToken.length === 0) return false;
  const expected = Buffer.from(expectedToken, 'utf8');
  const provided = Buffer.from(providedToken, 'utf8');
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function isUnknownAppToolError(error: unknown): boolean {
  if (error instanceof AppToolNotFoundError) return true;
  if (error && typeof error === 'object') {
    const candidate = error as {
      code?: unknown;
      name?: unknown;
      status?: unknown;
      statusCode?: unknown;
    };
    if (candidate.code === 'APP_TOOL_NOT_FOUND') return true;
    if (candidate.name === 'AppToolNotFoundError') return true;
    if (candidate.status === 404 || candidate.statusCode === 404) return true;
  }
  if (error instanceof Error) {
    return /unknown (?:app )?tool|tool\b.*\bnot found|app tool not found|not registered/i.test(
      error.message,
    );
  }
  return false;
}

function isZodValidationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; issues?: unknown };
  return (
    candidate.name === 'ZodError' ||
    (Array.isArray(candidate.issues) && typeof candidate.name === 'string' && candidate.name.includes('Zod'))
  );
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders ?? {}),
  });
  res.end(body);
}

function sendText(res: ServerResponse, status: number, body: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function isLoopbackHostHeader(value: string): boolean {
  let host = value.trim().toLowerCase();
  if (!host) return false;
  if (host.startsWith('[')) {
    const closeIndex = host.indexOf(']');
    if (closeIndex < 0) return false;
    const bracketHost = host.slice(0, closeIndex + 1);
    const rest = host.slice(closeIndex + 1);
    if (rest !== '' && !/^:\d+$/.test(rest)) return false;
    return bracketHost === '[::1]';
  }
  const colonIndex = host.lastIndexOf(':');
  if (colonIndex >= 0) {
    if (host.indexOf(':') !== colonIndex) return false;
    const portPart = host.slice(colonIndex + 1);
    if (!/^\d+$/.test(portPart)) return false;
    host = host.slice(0, colonIndex);
  }
  return host === '127.0.0.1' || host === 'localhost';
}

function injectWebBridgeScript(html: string, payload: WebBridgePayload): string {
  const json = JSON.stringify(payload).replace(/<\//g, '<\\/');
  const script = `<script>window.__AC_WEB_BRIDGE__=${json};</script>`;
  const closeHead = /<\/head>/i.exec(html);
  if (closeHead?.index !== undefined) {
    return `${html.slice(0, closeHead.index)}${script}${html.slice(closeHead.index)}`;
  }
  const openHead = /<head[^>]*>/i.exec(html);
  if (openHead?.index !== undefined) {
    const insertAt = openHead.index + openHead[0].length;
    return `${html.slice(0, insertAt)}${script}${html.slice(insertAt)}`;
  }
  return `${script}${html}`;
}

type BodyReadResult =
  | { ok: true; body: Buffer }
  | { ok: false; status: number; error: string };

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<BodyReadResult> {
  return new Promise<BodyReadResult>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result: BodyReadResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalBytes += buffer.length;
      if (totalBytes > maxBytes) {
        finish({ ok: false, status: 413, error: 'Request body exceeds the 2 MiB limit.' });
        req.resume();
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      finish({ ok: true, body: Buffer.concat(chunks) });
    });
    req.on('error', () => {
      finish({ ok: false, status: 400, error: 'Failed to read request body.' });
    });
    req.on('aborted', () => {
      finish({ ok: false, status: 400, error: 'Request aborted.' });
    });
  });
}

function shouldOpenBrowser(openBrowser: boolean): boolean {
  if (!openBrowser) return false;
  if (process.env.AGENT_COMMANDER_NO_OPEN_BROWSER === '1') return false;
  if (process.env.VITEST === 'true') return false;
  return true;
}

function launchBrowser(url: string): boolean {
  try {
    let child;
    if (process.platform === 'win32') {
      // `start` treats the first quoted argument as the window title, so the URL
      // must be quoted to keep `&` query separators inside a single argument.
      child = spawn('cmd.exe', ['/d', '/c', `start "" "${url}"`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export class WebPanelServer {
  readonly token: string;
  readonly hostPlatform: HostPlatform;
  private readonly getPanelHtml: () => Promise<string>;
  private readonly invokeAppTool: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  private readonly openBrowser: boolean;
  private httpServer: Server | undefined;
  private startPromise: Promise<void> | undefined;
  private closePromise: Promise<void> | undefined;
  private port: number | undefined;

  constructor(options: WebPanelServerOptions) {
    this.token = randomBytes(32).toString('hex');
    this.hostPlatform = options.hostPlatform;
    this.getPanelHtml = options.getPanelHtml;
    this.invokeAppTool = options.invokeAppTool;
    this.openBrowser = options.openBrowser ?? true;
  }

  async ensureStarted(): Promise<void> {
    if (this.port !== undefined) return;
    if (this.startPromise) {
      await this.startPromise;
      return;
    }
    const startPromise = this.startServer();
    this.startPromise = startPromise;
    try {
      await startPromise;
    } finally {
      if (this.startPromise === startPromise) {
        this.startPromise = undefined;
      }
    }
  }

  getPanelUrl(tab?: string): string {
    if (this.port === undefined) {
      throw new Error('WebPanelServer has not been started. Call ensureStarted() first.');
    }
    const base = `http://127.0.0.1:${this.port}/?token=${this.token}`;
    if (isPanelTab(tab)) {
      return `${base}&tab=${encodeURIComponent(tab)}`;
    }
    return base;
  }

  async openPanel(tab?: string): Promise<OpenPanelResult> {
    await this.ensureStarted();
    const port = this.port;
    if (port === undefined) {
      throw new Error('WebPanelServer failed to bind a local port.');
    }
    const url = this.getPanelUrl(tab);
    let browserOpened = false;
    if (shouldOpenBrowser(this.openBrowser)) {
      browserOpened = launchBrowser(url);
    }
    return { url, port, browserOpened };
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const closePromise = this.performClose().finally(() => {
      if (this.closePromise === closePromise) {
        this.closePromise = undefined;
      }
    });
    this.closePromise = closePromise;
    return closePromise;
  }

  private async performClose(): Promise<void> {
    const pendingStart = this.startPromise;
    if (pendingStart) {
      await pendingStart.catch(() => undefined);
    }
    const server = this.httpServer;
    this.httpServer = undefined;
    this.port = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        server.close(() => done());
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      } catch {
        done();
      }
    });
  }

  private startServer(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.handleRequest(req, res);
      });
      this.httpServer = server;
      const onListenError = (error: Error): void => {
        server.off('error', onListenError);
        if (this.httpServer === server) this.httpServer = undefined;
        this.port = undefined;
        reject(error);
      };
      server.once('error', onListenError);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', onListenError);
        server.on('error', () => undefined);
        const address = server.address();
        if (!address || typeof address === 'string') {
          if (this.httpServer === server) this.httpServer = undefined;
          reject(new Error('WebPanelServer could not determine its listening port.'));
          return;
        }
        this.port = (address as AddressInfo).port;
        server.unref?.();
        resolve();
      });
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      const hostHeader = req.headers.host;
      if (hostHeader !== undefined && !isLoopbackHostHeader(hostHeader)) {
        if (url.pathname === '/api/tool') {
          sendJson(res, 403, { error: 'Forbidden: invalid host' });
        } else {
          sendText(res, 403, 'Forbidden: invalid host');
        }
        return;
      }

      if (url.pathname === '/') {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method Not Allowed' }, { Allow: 'GET' });
          return;
        }
        await this.handlePanelGet(url, res);
        return;
      }

      if (url.pathname === '/api/tool') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST' });
          return;
        }
        await this.handleToolPost(req, res);
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: errorMessage(error) });
      } else {
        res.end();
      }
    }
  }

  private async handlePanelGet(url: URL, res: ServerResponse): Promise<void> {
    const providedToken = url.searchParams.get('token') ?? undefined;
    if (!serializeTokenEqual(this.token, providedToken)) {
      sendText(res, 403, 'Forbidden');
      return;
    }
    const tabParam = url.searchParams.get('tab');
    const initialTab = isPanelTab(tabParam) ? tabParam : undefined;
    let html: string;
    try {
      html = await this.getPanelHtml();
    } catch (error) {
      sendText(res, 500, `Failed to load Agent Commander panel: ${errorMessage(error)}`);
      return;
    }
    const payload: WebBridgePayload = {
      token: this.token,
      hostPlatform: this.hostPlatform,
      ...(initialTab ? { initialTab } : {}),
    };
    if (res.headersSent) {
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
    });
    res.end(injectWebBridgeScript(html, payload));
  }

  private async handleToolPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawHeaderToken = req.headers['x-ac-token'];
    const providedHeaderToken = Array.isArray(rawHeaderToken)
      ? rawHeaderToken[0]
      : rawHeaderToken;
    if (!serializeTokenEqual(this.token, providedHeaderToken)) {
      sendJson(res, 403, { error: 'Forbidden: invalid or missing token' });
      return;
    }

    const rawOrigin = req.headers.origin;
    if (rawOrigin !== undefined) {
      const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
      const port = this.port;
      const allowedOrigins = new Set([
        `http://127.0.0.1:${port}`,
        `http://localhost:${port}`,
        `http://[::1]:${port}`,
      ]);
      if (!origin || !allowedOrigins.has(origin)) {
        sendJson(res, 403, { error: 'Forbidden: invalid origin' });
        return;
      }
    }

    const bodyResult = await readRequestBody(req, MAX_BODY_BYTES);
    if (!bodyResult.ok) {
      sendJson(res, bodyResult.status, { error: bodyResult.error });
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(bodyResult.body.toString('utf8'));
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return;
    }
    if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
      sendJson(res, 400, { error: 'Request body must be a JSON object' });
      return;
    }

    const { name, arguments: rawArgs } = parsedBody as {
      name?: unknown;
      arguments?: unknown;
    };
    if (typeof name !== 'string' || !name.startsWith('app_')) {
      sendJson(res, 403, { error: 'Forbidden: only app_* tools may be invoked' });
      return;
    }

    let args: Record<string, unknown>;
    if (rawArgs === undefined || rawArgs === null) {
      args = {};
    } else if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      args = rawArgs as Record<string, unknown>;
    } else {
      sendJson(res, 400, { error: 'Tool arguments must be a JSON object' });
      return;
    }

    try {
      const result = await this.invokeAppTool(name, args);
      sendJson(res, 200, result);
    } catch (error) {
      if (isUnknownAppToolError(error)) {
        sendJson(res, 404, { error: errorMessage(error) });
        return;
      }
      if (isZodValidationError(error)) {
        const issues = (error as { issues?: unknown }).issues;
        sendJson(res, 400, {
          error: errorMessage(error),
          ...(issues !== undefined ? { issues } : {}),
        });
        return;
      }
      sendJson(res, 500, { error: errorMessage(error) });
    }
  }
}
