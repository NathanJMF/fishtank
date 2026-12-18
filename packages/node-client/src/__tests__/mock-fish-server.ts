import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  OWNER_PROTOCOL_HEADER,
  OWNER_PROTOCOL_MAJOR,
  OWNER_PROTOCOL_MINOR,
  OWNER_WS_SUBPROTOCOL,
  encodeBinaryFrame,
  type AdblockStats,
  type ConsumerPairStatus,
  type LanTlsPin,
  type OpenActivityEvent,
  type OwnerNodeInfo,
  type OwnerTokenInfo,
  type OwnerWsClientMessage,
  type PendingTlsApproval,
  type SessionSummary,
  type TabSummary,
} from '@fish/protocol';
import type { GeneratedCert } from './test-certs.js';

export interface RecordedHttpRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

export interface MockFishServerOptions {
  readonly nodeId: string;
  readonly nodeName?: string;
  readonly serverCert: GeneratedCert;
  readonly clientCaPem?: string;
  readonly expectedBearerToken?: string;
  readonly initialSessions?: SessionSummary[];
  readonly initialPendingTls?: PendingTlsApproval[];
  readonly initialTlsPins?: LanTlsPin[];
  readonly initialActivity?: OpenActivityEvent[];
  readonly legacyV022?: boolean;
  readonly legacyV030?: boolean;
}

export function makeTabSummary(
  overrides: Partial<TabSummary> & { tabId: string },
): TabSummary {
  const now = '2026-12-18T00:00:00.000Z';
  const url = overrides.url ?? 'https://example.com/';
  let origin: string | null = null;
  if (url !== 'about:blank') {
    try {
      origin = new URL(url).origin;
    } catch {
      origin = null;
    }
  }
  return {
    index: 0,
    title: `Tab ${overrides.tabId}`,
    url,
    origin,
    active: true,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

export function makeSessionSummary(overrides: Partial<SessionSummary> & { sessionId: string }): SessionSummary {
  const now = '2026-12-18T00:00:00.000Z';
  return {
    title: `Tab ${overrides.sessionId}`,
    url: 'https://example.com/',
    origin: 'https://example.com',
    state: 'idle',
    needsHumanReason: null,
    needsHumanMessage: null,
    secretTainted: false,
    controlEpoch: 1,
    ariaEpoch: 1,
    parentSessionId: null,
    createdAt: now,
    updatedAt: now,
    ownerOnly: false,
    ...overrides,
  };
}

export class MockFishServer {
  readonly nodeId: string;
  readonly server: https.Server;
  readonly wss: WebSocketServer;
  readonly httpRequests: RecordedHttpRequest[] = [];
  readonly wsClientMessages: OwnerWsClientMessage[] = [];
  readonly connectedClients = new Set<WebSocket>();

  sessions: SessionSummary[];
  pendingTls: PendingTlsApproval[];
  tlsPins: LanTlsPin[];
  activity: OpenActivityEvent[];
  tokens: OwnerTokenInfo[];
  adblock: AdblockStats;
  keeperStatus: ConsumerPairStatus;

  private port = 0;
  private leaseCounter = 0;
  private controlEpoch = 1;
  private tabCounter = 10;

  constructor(private readonly options: MockFishServerOptions) {
    this.nodeId = options.nodeId;
    this.sessions = [...(options.initialSessions ?? [])];
    this.pendingTls = [...(options.initialPendingTls ?? [])];
    this.tlsPins = [...(options.initialTlsPins ?? [])];
    this.activity = [...(options.initialActivity ?? [])];
    this.tokens = [
      {
        tokenId: 'tok_01',
        kind: 'agent',
        label: 'Default Agent',
        scope: { allowKeeperFill: false, allowLanTargets: false, allowFileUpload: false },
        createdAt: '2026-12-18T00:00:00.000Z',
        expiresAt: null,
        lastUsedAt: null,
        revoked: false,
      },
    ];
    this.adblock = {
      enabled: true,
      status: 'ready',
      totalBlocked: 7,
      malwareBlocked: 1,
      adsBlocked: 6,
      malwareRuleCount: 1000,
      adsRuleCount: 5000,
      lastRefreshedAt: '2026-12-18T00:00:00.000Z',
      bypassDomains: [],
      allowMalwareDomains: [],
    };
    this.keeperStatus = {
      state: 'paired_ram',
      consumerId: 'fish',
      pipePath: '/tmp/example-keeper.sock',
      keychainStorage: 'ram_only',
      keeperVersion: '0.3.1',
      lastCheckedAt: '2026-12-18T00:00:00.000Z',
      errorMessage: null,
    };

    this.server = https.createServer(
      {
        cert: options.serverCert.certPem,
        key: options.serverCert.keyPem,
        minVersion: 'TLSv1.3',
        ...(options.clientCaPem
          ? {
              ca: [options.clientCaPem],
              requestCert: true,
              rejectUnauthorized: true,
            }
          : {}),
      },
      (req, res) => {
        void this.handleHttp(req, res);
      },
    );

    this.wss = new WebSocketServer({
      noServer: true,
      handleProtocols: (protocols) =>
        protocols.has(OWNER_WS_SUBPROTOCOL) ? OWNER_WS_SUBPROTOCOL : false,
    });

    this.server.on('upgrade', (req, socket, head) => {
      if (req.url !== '/ws/v1/owner') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!this.checkAuthHeader(req.headers.authorization)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleWsConnection(ws);
      });
    });
  }

  get url(): string {
    return `https://127.0.0.1:${this.port}`;
  }

  getNodeInfo(): OwnerNodeInfo {
    const legacyV022 = this.options.legacyV022 === true;
    const legacyV030 = this.options.legacyV030 === true;
    return {
      nodeId: this.nodeId,
      nodeName: this.options.nodeName ?? `Mock Node ${this.nodeId}`,
      fishVersion: legacyV022 ? '0.2.2' : legacyV030 ? '0.3.0' : '0.3.1',
      protocolMajor: OWNER_PROTOCOL_MAJOR,
      protocolMinor: legacyV022 ? 0 : legacyV030 ? 1 : OWNER_PROTOCOL_MINOR,
      capabilities: legacyV022
        ? ['binary_frames_v1', 'select_popover_v1', 'adblock_v1']
        : legacyV030
          ? ['binary_frames_v1', 'select_popover_v1', 'adblock_v1', 'tabs.v1']
          : ['binary_frames_v1', 'select_popover_v1', 'adblock_v1', 'tabs.v1', 'pointer.v1'],
      hostname: `${this.nodeId}.example.local`,
      platform: 'linux',
      arch: 'x64',
      keeperStatus: this.keeperStatus,
      trustedLanCidrs: ['192.168.10.0/24'],
      adblock: this.adblock,
      uptimeSec: 120,
      activeSessions: this.sessions.filter((s) => s.state !== 'closed').length,
      maxSessions: 16,
    };
  }

  private ensureSessionTabs(session: SessionSummary): TabSummary[] {
    if (!session.tabs || session.tabs.length === 0) {
      const initialTab = makeTabSummary({
        tabId: session.activeTabId ?? `tab_init_${session.sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
        index: 0,
        title: session.title,
        url: session.url,
        origin: session.origin,
        active: true,
      });
      session.tabs = [initialTab];
      session.activeTabId = initialTab.tabId;
    }
    return session.tabs;
  }

  private syncSessionActiveTab(session: SessionSummary, activeTabId: string): TabSummary {
    const tabs = this.ensureSessionTabs(session);
    const reindexed = tabs.map((t, idx) => ({
      ...t,
      index: idx,
      active: t.tabId === activeTabId,
    }));
    const active = reindexed.find((t) => t.tabId === activeTabId) ?? reindexed[0]!;
    active.active = true;
    session.tabs = reindexed;
    session.activeTabId = active.tabId;
    session.title = active.title;
    session.url = active.url;
    session.origin = active.origin;
    session.updatedAt = new Date().toISOString();
    return active;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address() as AddressInfo;
        this.port = addr.port;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const ws of [...this.connectedClients]) {
      ws.terminate();
    }
    this.connectedClients.clear();
    await new Promise<void>((resolve) => {
      this.wss.close(() => {
        this.server.close(() => resolve());
      });
    });
  }

  broadcastJson(msg: unknown): void {
    const payload = JSON.stringify(msg);
    for (const ws of this.connectedClients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(payload);
      }
    }
  }

  broadcastBinaryFrame(input: {
    sessionId: string;
    seq: number;
    timestampMs?: number;
    viewportWidth?: number;
    viewportHeight?: number;
    flags?: number;
    jpegPayload?: Uint8Array;
  }): Uint8Array {
    const frame = encodeBinaryFrame({
      sessionId: input.sessionId,
      seq: input.seq,
      timestampMs: input.timestampMs ?? Date.now(),
      viewportWidth: input.viewportWidth ?? 480,
      viewportHeight: input.viewportHeight ?? 270,
      flags: input.flags ?? 0,
      payload:
        input.jpegPayload ??
        new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]),
    });
    for (const ws of this.connectedClients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(frame, { binary: true });
      }
    }
    return frame;
  }

  dropAllWsConnections(): void {
    for (const ws of [...this.connectedClients]) {
      ws.terminate();
    }
  }

  private checkAuthHeader(authHeader: string | undefined): boolean {
    if (!this.options.expectedBearerToken) {
      return true;
    }
    return authHeader === `Bearer ${this.options.expectedBearerToken}`;
  }

  private async handleHttp(
    req: https.Server extends never ? never : import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
  ): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let parsedBody: unknown = undefined;
    if (rawBody.trim().length > 0) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = rawBody;
      }
    }

    const url = req.url ?? '/';
    const method = req.method ?? 'GET';
    this.httpRequests.push({
      method,
      url,
      headers: { ...req.headers },
      body: parsedBody,
    });

    if (req.headers[OWNER_PROTOCOL_HEADER] !== String(OWNER_PROTOCOL_MAJOR)) {
      res.writeHead(426, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 'protocol_version_mismatch',
          message: 'Missing or unsupported X-Fish-Protocol header',
        }),
      );
      return;
    }

    if (!this.checkAuthHeader(req.headers.authorization)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'unauthorized', message: 'Invalid Owner token' }));
      return;
    }

    const parsedUrl = new URL(url, 'https://127.0.0.1');
    const pathname = parsedUrl.pathname;

    const sendJson = (status: number, data: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (method === 'GET' && pathname === '/api/v1/owner/info') {
      sendJson(200, this.getNodeInfo());
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/owner/sessions') {
      const includeClosed = parsedUrl.searchParams.get('includeClosed') === 'true';
      const list = includeClosed
        ? this.sessions
        : this.sessions.filter((s) => s.state !== 'closed');
      sendJson(200, { sessions: list });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/owner/sessions') {
      const body = (parsedBody ?? {}) as Record<string, unknown>;
      const session = makeSessionSummary({
        sessionId: `sess_created_${this.sessions.length + 1}`,
        url: typeof body.url === 'string' ? body.url : 'about:blank',
        label: typeof body.label === 'string' ? body.label : undefined,
        ownerOnly: body.ownerOnly !== false,
      });
      this.sessions.push(session);
      sendJson(201, { session });
      return;
    }

    const tabActivateMatch = /^\/api\/v1\/owner\/sessions\/([^/]+)\/tabs\/([^/]+)\/activate$/.exec(
      pathname,
    );
    if (method === 'POST' && tabActivateMatch) {
      const sid = decodeURIComponent(tabActivateMatch[1]!);
      const tabId = decodeURIComponent(tabActivateMatch[2]!);
      const existing = this.sessions.find((s) => s.sessionId === sid);
      if (!existing) {
        sendJson(404, { code: 'session_not_found', message: 'Session not found' });
        return;
      }
      const tabs = this.ensureSessionTabs(existing);
      if (!tabs.some((t) => t.tabId === tabId)) {
        sendJson(404, { code: 'not_found', message: 'Tab not found' });
        return;
      }
      const active = this.syncSessionActiveTab(existing, tabId);
      this.broadcastJson({ type: 'session.updated', session: existing });
      sendJson(200, {
        tab: active,
        tabs: existing.tabs,
        activeTabId: existing.activeTabId,
        session: existing,
      });
      return;
    }

    const tabItemMatch = /^\/api\/v1\/owner\/sessions\/([^/]+)\/tabs\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && tabItemMatch) {
      const sid = decodeURIComponent(tabItemMatch[1]!);
      const tabId = decodeURIComponent(tabItemMatch[2]!);
      const existing = this.sessions.find((s) => s.sessionId === sid);
      if (!existing) {
        sendJson(404, { code: 'session_not_found', message: 'Session not found' });
        return;
      }
      const tabs = this.ensureSessionTabs(existing);
      const idx = tabs.findIndex((t) => t.tabId === tabId);
      if (idx === -1) {
        sendJson(404, { code: 'not_found', message: 'Tab not found' });
        return;
      }
      const remaining = tabs.filter((t) => t.tabId !== tabId);
      if (remaining.length === 0) {
        this.tabCounter += 1;
        remaining.push(
          makeTabSummary({
            tabId: `tab_${this.tabCounter}`,
            index: 0,
            title: '',
            url: 'about:blank',
            origin: null,
            active: true,
          }),
        );
      }
      existing.tabs = remaining;
      const nextActiveId =
        existing.activeTabId === tabId
          ? remaining[Math.min(idx, remaining.length - 1)]!.tabId
          : (existing.activeTabId ?? remaining[0]!.tabId);
      this.syncSessionActiveTab(existing, nextActiveId);
      this.broadcastJson({ type: 'session.updated', session: existing });
      sendJson(200, {
        closedTabId: tabId,
        activeTabId: existing.activeTabId,
        tabs: existing.tabs,
        session: existing,
      });
      return;
    }

    const tabsCollectionMatch = /^\/api\/v1\/owner\/sessions\/([^/]+)\/tabs$/.exec(pathname);
    if (tabsCollectionMatch) {
      const sid = decodeURIComponent(tabsCollectionMatch[1]!);
      const existing = this.sessions.find((s) => s.sessionId === sid);
      if (!existing) {
        sendJson(404, { code: 'session_not_found', message: 'Session not found' });
        return;
      }
      const tabs = this.ensureSessionTabs(existing);
      if (method === 'GET') {
        sendJson(200, {
          tabs,
          activeTabId: existing.activeTabId ?? tabs[0]!.tabId,
          controlEpoch: existing.controlEpoch,
        });
        return;
      }
      if (method === 'POST') {
        const body = (parsedBody ?? {}) as { url?: string; activate?: boolean };
        this.tabCounter += 1;
        const url = body.url ?? 'about:blank';
        const activate = body.activate !== false;
        const createdTab = makeTabSummary({
          tabId: `tab_${this.tabCounter}`,
          index: tabs.length,
          title: url === 'about:blank' ? '' : `Page ${this.tabCounter}`,
          url,
          active: activate,
        });
        existing.tabs = [...tabs, createdTab];
        const nextActiveId = activate
          ? createdTab.tabId
          : (existing.activeTabId ?? existing.tabs[0]!.tabId);
        this.syncSessionActiveTab(existing, nextActiveId);
        const syncedCreated = existing.tabs!.find((t) => t.tabId === createdTab.tabId)!;
        this.broadcastJson({ type: 'session.updated', session: existing });
        sendJson(201, {
          tab: syncedCreated,
          tabs: existing.tabs,
          activeTabId: existing.activeTabId,
          session: existing,
        });
        return;
      }
    }

    const navigateMatch = /^\/api\/v1\/owner\/sessions\/([^/]+)\/navigate$/.exec(pathname);
    if (method === 'POST' && navigateMatch) {
      const sid = decodeURIComponent(navigateMatch[1]!);
      const existing = this.sessions.find((s) => s.sessionId === sid);
      if (!existing) {
        sendJson(404, { code: 'session_not_found', message: 'Session not found' });
        return;
      }
      const body = (parsedBody ?? {}) as { action: 'back' | 'forward' | 'reload' | 'goto'; url?: string };
      const tabs = this.ensureSessionTabs(existing);
      const activeId = existing.activeTabId ?? tabs[0]!.tabId;
      const active = tabs.find((t) => t.tabId === activeId) ?? tabs[0]!;
      if (body.action === 'goto' && body.url) {
        active.url = body.url;
        active.origin = body.url === 'about:blank' ? null : new URL(body.url).origin;
        active.title = `Navigated ${body.url}`;
        active.canGoBack = true;
      }
      this.syncSessionActiveTab(existing, active.tabId);
      this.broadcastJson({ type: 'session.updated', session: existing });
      sendJson(200, { session: existing });
      return;
    }

    const sessionActionMatch = /^\/api\/v1\/owner\/sessions\/([^/]+)(?:\/(pause|resume))?$/.exec(
      pathname,
    );
    if (sessionActionMatch) {
      const sid = decodeURIComponent(sessionActionMatch[1]!);
      const action = sessionActionMatch[2];
      const existing = this.sessions.find((s) => s.sessionId === sid);
      if (!existing) {
        sendJson(404, { code: 'session_not_found', message: 'Session not found' });
        return;
      }
      if (method === 'DELETE' && !action) {
        this.sessions = this.sessions.filter((s) => s.sessionId !== sid);
        res.writeHead(204);
        res.end();
        return;
      }
      if (method === 'POST' && action === 'pause') {
        const body = (parsedBody ?? {}) as { reason?: string };
        existing.state = 'paused';
        existing.pauseReason = body.reason ?? 'owner_paused';
        sendJson(200, { session: existing });
        return;
      }
      if (method === 'POST' && action === 'resume') {
        existing.state = 'idle';
        existing.pauseReason = null;
        sendJson(200, { session: existing });
        return;
      }
    }

    if (method === 'GET' && pathname === '/api/v1/owner/tls/pins') {
      sendJson(200, { pins: this.tlsPins });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/owner/tls/pending') {
      sendJson(200, { pending: this.pendingTls });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/owner/tls/decide') {
      const body = parsedBody as { approvalId: string; approved: boolean };
      this.pendingTls = this.pendingTls.filter((p) => p.approvalId !== body.approvalId);
      sendJson(200, { approved: body.approved, pin: null });
      return;
    }

    if (method === 'DELETE' && pathname === '/api/v1/owner/tls/pins') {
      const body = parsedBody as { origin: string };
      this.tlsPins = this.tlsPins.filter((p) => p.origin !== body.origin);
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/owner/tokens') {
      sendJson(200, { tokens: this.tokens });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/owner/tokens') {
      const body = parsedBody as { kind: 'agent' | 'owner'; label?: string };
      const info: OwnerTokenInfo = {
        tokenId: `tok_${this.tokens.length + 1}`,
        kind: body.kind,
        label: body.label,
        createdAt: '2026-12-18T00:00:00.000Z',
        expiresAt: null,
        lastUsedAt: null,
        revoked: false,
      };
      this.tokens.push(info);
      const prefix = body.kind === 'owner' ? 'fown_' : 'ftk_';
      sendJson(201, { token: `${prefix}${'c'.repeat(64)}`, info });
      return;
    }

    const tokenDeleteMatch = /^\/api\/v1\/owner\/tokens\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && tokenDeleteMatch) {
      const tokenId = decodeURIComponent(tokenDeleteMatch[1]!);
      this.tokens = this.tokens.filter((t) => t.tokenId !== tokenId);
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/owner/activity') {
      sendJson(200, { events: this.activity });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/owner/keeper/auto-pair') {
      this.keeperStatus = { ...this.keeperStatus, state: 'paired_ram' };
      sendJson(200, { keeperStatus: this.keeperStatus });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/owner/keeper/clear') {
      this.keeperStatus = { ...this.keeperStatus, state: 'unpaired' };
      sendJson(200, { keeperStatus: this.keeperStatus });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/owner/adblock/stats') {
      sendJson(200, this.adblock);
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/owner/adblock/policy') {
      const body = parsedBody as { enabled?: boolean; bypassDomains?: string[] };
      this.adblock = {
        ...this.adblock,
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.bypassDomains !== undefined ? { bypassDomains: body.bypassDomains } : {}),
      };
      sendJson(200, this.adblock);
      return;
    }

    sendJson(404, { code: 'not_found', message: `Unknown path ${pathname}` });
  }

  private handleWsConnection(ws: WebSocket): void {
    this.connectedClients.add(ws);
    ws.on('close', () => {
      this.connectedClients.delete(ws);
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        return;
      }
      const parsed = JSON.parse(data.toString('utf8')) as OwnerWsClientMessage;
      this.wsClientMessages.push(parsed);

      if (parsed.type === 'hello') {
        const legacyV022 = this.options.legacyV022 === true;
        const legacyV030 = this.options.legacyV030 === true;
        ws.send(
          JSON.stringify({
            type: 'welcome',
            protocolMajor: OWNER_PROTOCOL_MAJOR,
            protocolMinor: legacyV022 ? 0 : legacyV030 ? 1 : OWNER_PROTOCOL_MINOR,
            capabilities: legacyV022
              ? ['binary_frames_v1', 'select_popover_v1']
              : legacyV030
                ? ['binary_frames_v1', 'select_popover_v1', 'tabs.v1']
                : ['binary_frames_v1', 'select_popover_v1', 'tabs.v1', 'pointer.v1'],
            nodeInfo: this.getNodeInfo(),
            sessions: this.sessions,
            pendingTls: this.pendingTls,
            tlsPins: this.tlsPins,
            recentActivity: this.activity,
          }),
        );
      } else if (parsed.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: parsed.ts, serverTs: Date.now() }));
      } else if (parsed.type === 'takeover.acquire') {
        this.leaseCounter += 1;
        this.controlEpoch += 1;
        const leaseId = `lease_${this.leaseCounter}`;
        ws.send(
          JSON.stringify({
            type: 'takeover.acquired',
            sessionId: parsed.sessionId,
            leaseId,
            controlEpoch: this.controlEpoch,
            leaseExpiresAt: new Date(Date.now() + 30_000).toISOString(),
            viewport: { width: 1280, height: 720 },
          }),
        );
      } else if (parsed.type === 'takeover.release') {
        this.controlEpoch += 1;
        ws.send(
          JSON.stringify({
            type: 'takeover.released',
            sessionId: parsed.sessionId,
            leaseId: parsed.leaseId,
            controlEpoch: this.controlEpoch,
          }),
        );
      } else if (parsed.type === 'tab.new') {
        const existing = this.sessions.find((s) => s.sessionId === parsed.sessionId);
        if (existing) {
          const tabs = this.ensureSessionTabs(existing);
          this.tabCounter += 1;
          const url = parsed.url ?? 'about:blank';
          const activate = parsed.activate !== false;
          const createdTab = makeTabSummary({
            tabId: `tab_${this.tabCounter}`,
            index: tabs.length,
            title: url === 'about:blank' ? '' : `WS Tab ${this.tabCounter}`,
            url,
            active: activate,
          });
          existing.tabs = [...tabs, createdTab];
          const nextActiveId = activate
            ? createdTab.tabId
            : (existing.activeTabId ?? existing.tabs[0]!.tabId);
          this.syncSessionActiveTab(existing, nextActiveId);
          this.broadcastJson({ type: 'session.updated', session: existing });
        }
      } else if (parsed.type === 'tab.switch') {
        const existing = this.sessions.find((s) => s.sessionId === parsed.sessionId);
        if (existing) {
          const tabs = this.ensureSessionTabs(existing);
          if (tabs.some((t) => t.tabId === parsed.tabId)) {
            this.syncSessionActiveTab(existing, parsed.tabId);
            this.broadcastJson({ type: 'session.updated', session: existing });
          }
        }
      } else if (parsed.type === 'tab.close') {
        const existing = this.sessions.find((s) => s.sessionId === parsed.sessionId);
        if (existing) {
          const tabs = this.ensureSessionTabs(existing);
          const idx = tabs.findIndex((t) => t.tabId === parsed.tabId);
          if (idx !== -1) {
            const remaining = tabs.filter((t) => t.tabId !== parsed.tabId);
            if (remaining.length === 0) {
              this.tabCounter += 1;
              remaining.push(
                makeTabSummary({
                  tabId: `tab_${this.tabCounter}`,
                  index: 0,
                  title: '',
                  url: 'about:blank',
                  origin: null,
                  active: true,
                }),
              );
            }
            existing.tabs = remaining;
            const nextActiveId =
              existing.activeTabId === parsed.tabId
                ? remaining[Math.min(idx, remaining.length - 1)]!.tabId
                : (existing.activeTabId ?? remaining[0]!.tabId);
            this.syncSessionActiveTab(existing, nextActiveId);
            this.broadcastJson({ type: 'session.updated', session: existing });
          }
        }
      }
    });
  }
}
