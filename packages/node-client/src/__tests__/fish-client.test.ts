import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BINARY_FRAME_FLAG_IMMEDIATE,
  BINARY_FRAME_FLAG_TAKEOVER,
  OWNER_PROTOCOL_HEADER,
} from '@fish/protocol';
import { NodeCredentialProvider, type SafeStorageAdapter } from '../credential-provider.js';
import {
  FishClient,
  FishTlsIdentityError,
  FishTlsPinMismatchError,
  type FishClientFrameEvent,
} from '../fish-client.js';
import { MockFishServer, makeSessionSummary, makeTabSummary } from './mock-fish-server.js';
import { generateEcdsaCert } from './test-certs.js';

const OWNER_TOKEN = `fown_${'1'.repeat(64)}`;

const mockSafeStorage: SafeStorageAdapter = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(text, 'utf8'),
  decryptString: (buf) => buf.toString('utf8'),
};

function waitForCondition(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for condition'));
      }
    }, 15);
  });
}

describe('FishClient (TLS 1.3 HTTPS + WSS)', () => {
  const servers: MockFishServer[] = [];
  const clients: FishClient[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const c of clients.splice(0)) {
      c.close();
    }
    for (const s of servers.splice(0)) {
      await s.stop();
    }
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function createBearerCredentials(provider: NodeCredentialProvider, nodeId: string) {
    const enc = provider.encryptBearerToken(OWNER_TOKEN);
    return provider.resolveCredentials(
      nodeId,
      { mode: 'safeStorage', encryptedTokenBase64: enc },
      { layer: 'layer1_static' },
    );
  }

  it('enforces pinned_sha256 TLS 1.3, calls all Owner HTTP endpoints, and rejects mismatched pins before sending Bearer tokens', async () => {
    const serverCert = generateEcdsaCert({
      subject: { cn: 'node-pin-01' },
      dnsNames: ['localhost'],
      ipv4Addresses: ['127.0.0.1'],
    });
    const server = new MockFishServer({
      nodeId: 'node-pin-01',
      serverCert,
      expectedBearerToken: OWNER_TOKEN,
      initialSessions: [makeSessionSummary({ sessionId: 'sess_01' })],
      initialPendingTls: [
        {
          approvalId: 'appr_1',
          sessionId: 'sess_01',
          origin: 'https://192.168.10.1',
          url: 'https://192.168.10.1/',
          resolvedPrivateIp: '192.168.10.1',
          leafSha256: 'a'.repeat(64),
          subject: 'CN=router.example.local',
          issuer: 'CN=router.example.local',
          validFrom: '2026-01-01T00:00:00.000Z',
          validTo: '2027-01-01T00:00:00.000Z',
          errorCode: -202,
          errorDescription: 'ERR_CERT_AUTHORITY_INVALID',
          isSelfSigned: true,
          sanList: ['192.168.10.1'],
          requestedAt: '2026-12-18T00:00:00.000Z',
        },
      ],
      initialTlsPins: [
        {
          origin: 'https://192.168.10.2',
          leafSha256: 'b'.repeat(64),
          scope: 'session',
          resolvedPrivateIp: '192.168.10.2',
          createdAt: '2026-12-18T00:00:00.000Z',
          expiresAt: null,
        },
      ],
      initialActivity: [
        {
          id: 'evt_1',
          sessionId: 'sess_01',
          timestamp: '2026-12-18T00:00:00.000Z',
          kind: 'session_opened',
          summary: 'Opened session',
        },
      ],
    });
    servers.push(server);
    await server.start();

    // 1. Mismatched pin MUST fail closed AND never transmit any HTTP request or Bearer token
    const badProvider = new NodeCredentialProvider({ safeStorage: mockSafeStorage });
    const badClient = new FishClient({
      nodeId: 'node-pin-01',
      url: server.url,
      layer: 'layer1_static',
      tls: { mode: 'pinned_sha256', leafSha256: 'f'.repeat(64) },
      credentials: createBearerCredentials(badProvider, 'node-pin-01'),
      autoReconnect: false,
    });
    clients.push(badClient);

    await expect(badClient.getInfo()).rejects.toBeInstanceOf(FishTlsPinMismatchError);
    expect(server.httpRequests.length).toBe(0);

    await expect(badClient.connect()).rejects.toBeInstanceOf(FishTlsPinMismatchError);
    expect(badClient.getState()).toBe('auth_failed');

    // 2. Matching pin succeeds across all Owner HTTP endpoints
    const provider = new NodeCredentialProvider({ safeStorage: mockSafeStorage });
    const client = new FishClient({
      nodeId: 'node-pin-01',
      url: server.url,
      layer: 'layer1_static',
      tls: { mode: 'pinned_sha256', leafSha256: serverCert.sha256 },
      credentials: createBearerCredentials(provider, 'node-pin-01'),
    });
    clients.push(client);

    const info = await client.getInfo();
    expect(info.nodeId).toBe('node-pin-01');
    expect(server.httpRequests[0]!.headers[OWNER_PROTOCOL_HEADER]).toBe('1');
    expect(server.httpRequests[0]!.headers.authorization).toBe(`Bearer ${OWNER_TOKEN}`);

    const sessions = await client.listSessions();
    expect(sessions.map((s) => s.sessionId)).toEqual(['sess_01']);

    const created = await client.createSession({
      url: 'https://example.org/',
      label: 'Docs',
      ownerOnly: true,
    });
    expect(created.ownerOnly).toBe(true);

    const paused = await client.pauseSession('sess_01', 'manual_review');
    expect(paused.state).toBe('paused');
    const resumed = await client.resumeSession('sess_01');
    expect(resumed.state).toBe('idle');

    const pins = await client.getTlsPins();
    expect(pins).toHaveLength(1);
    const pending = await client.getPendingTls();
    expect(pending).toHaveLength(1);

    const decision = await client.decideTls({
      approvalId: 'appr_1',
      approved: true,
      scope: 'session',
    });
    expect(decision.approved).toBe(true);
    await client.revokeTlsPin('https://192.168.10.2');
    expect(await client.getTlsPins()).toHaveLength(0);

    const tokens = await client.listTokens();
    expect(tokens).toHaveLength(1);
    const issued = await client.createToken({ kind: 'agent', label: 'CI Worker' });
    expect(issued.token.startsWith('ftk_')).toBe(true);
    await client.revokeToken(issued.info.tokenId);

    const activity = await client.getActivity({ sessionId: 'sess_01', limit: 10 });
    expect(activity).toHaveLength(1);

    const keeperPaired = await client.keeperAutoPair();
    expect(keeperPaired.state).toBe('paired_ram');
    const keeperCleared = await client.keeperClear();
    expect(keeperCleared.state).toBe('unpaired');

    const adblockStats = await client.getAdblockStats();
    expect(adblockStats.enabled).toBe(true);
    const adblockUpdated = await client.updateAdblockPolicy({
      enabled: false,
      bypassDomains: ['docs.example.com'],
    });
    expect(adblockUpdated.enabled).toBe(false);
    expect(adblockUpdated.bypassDomains).toEqual(['docs.example.com']);

    await client.closeSession(created.sessionId);
    expect((await client.listSessions()).map((s) => s.sessionId)).toEqual(['sess_01']);
  });

  it('uses ws.binaryType="arraybuffer" and delivers zero-copy unpooled exact-length ArrayBuffers (never 8192-byte slab)', async () => {
    const serverCert = generateEcdsaCert({
      subject: { cn: 'node-bin-01' },
      ipv4Addresses: ['127.0.0.1'],
    });
    const server = new MockFishServer({
      nodeId: 'node-bin-01',
      serverCert,
      expectedBearerToken: OWNER_TOKEN,
      initialSessions: [makeSessionSummary({ sessionId: 'sess_stream' })],
    });
    servers.push(server);
    await server.start();

    const provider = new NodeCredentialProvider({ safeStorage: mockSafeStorage });
    const client = new FishClient({
      nodeId: 'node-bin-01',
      url: server.url,
      layer: 'layer1_static',
      tls: { mode: 'pinned_sha256', leafSha256: serverCert.sha256 },
      credentials: createBearerCredentials(provider, 'node-bin-01'),
    });
    clients.push(client);

    const frames: FishClientFrameEvent[] = [];
    client.on('frame', (frame) => frames.push(frame));

    const welcome = await client.connect();
    expect(welcome.nodeInfo.nodeId).toBe('node-bin-01');
    expect(client.getWsBinaryType()).toBe('arraybuffer');

    const smallJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const sentWireFrame = server.broadcastBinaryFrame({
      sessionId: 'sess_stream',
      seq: 7,
      viewportWidth: 1440,
      viewportHeight: 900,
      flags: BINARY_FRAME_FLAG_IMMEDIATE | BINARY_FRAME_FLAG_TAKEOVER,
      jpegPayload: smallJpeg,
    });

    await waitForCondition(() => frames.length === 1);

    const received = frames[0]!;
    expect(received.nodeId).toBe('node-bin-01');
    expect(received.sessionId).toBe('sess_stream');
    expect(received.seq).toBe(7);
    expect(received.viewportWidth).toBe(1440);
    expect(received.viewportHeight).toBe(900);
    expect(received.immediateCapture).toBe(true);
    expect(received.takeoverTier).toBe(true);

    // CRITICAL: unpooled exact-length ArrayBuffer contract (NOT an 8192-byte Buffer.poolSize slab!)
    expect(received.jpegBytes).toBeInstanceOf(Uint8Array);
    expect(received.jpegBytes.buffer).toBeInstanceOf(ArrayBuffer);
    expect(received.jpegBytes.buffer.byteLength).toBe(sentWireFrame.byteLength);
    expect(received.jpegBytes.buffer.byteLength).not.toBe(8192);
    expect(received.jpegBytes.byteOffset).toBe(22 + 'sess_stream'.length);
    expect(received.jpegBytes.byteLength).toBe(smallJpeg.byteLength);
    expect(Buffer.from(received.jpegBytes)).toEqual(Buffer.from(smallJpeg));

    // Verify stream.ack works
    expect(client.ackFrame('sess_stream', 7)).toBe(true);
    await waitForCondition(() =>
      server.wsClientMessages.some((m) => m.type === 'stream.ack' && m.seq === 7),
    );
  });

  it('gracefully ignores unknown future WS push types without disconnecting', async () => {
    const serverCert = generateEcdsaCert({
      subject: { cn: 'node-fwd-01' },
      ipv4Addresses: ['127.0.0.1'],
    });
    const server = new MockFishServer({
      nodeId: 'node-fwd-01',
      serverCert,
      expectedBearerToken: OWNER_TOKEN,
    });
    servers.push(server);
    await server.start();

    const unknownSeen: Array<{ type: string; raw: Record<string, unknown> }> = [];
    const provider = new NodeCredentialProvider({ safeStorage: mockSafeStorage });
    const client = new FishClient({
      nodeId: 'node-fwd-01',
      url: server.url,
      layer: 'layer1_static',
      tls: { mode: 'pinned_sha256', leafSha256: serverCert.sha256 },
      credentials: createBearerCredentials(provider, 'node-fwd-01'),
      onUnknownMessage: (type, raw) => unknownSeen.push({ type, raw }),
    });
    clients.push(client);

    await client.connect();

    // Send unknown future v1.2 message
    server.broadcastJson({
      type: 'future.telemetry.v1_2',
      nodeId: 'node-fwd-01',
      payload: { samples: [1, 2, 3] },
    });

    await waitForCondition(() => unknownSeen.length === 1);
    expect(unknownSeen[0]!.type).toBe('future.telemetry.v1_2');
    expect(client.isConnected()).toBe(true);

    // Subsequent known message still works over the same connection
    let pongSeen = false;
    client.on('pong', () => {
      pongSeen = true;
    });
    client.ping(12345);
    await waitForCondition(() => pongSeen);
    expect(client.isConnected()).toBe(true);
  });

  it('supports fish_server_ca + OU=fish-node + mTLS and fails closed without OU=fish-node', async () => {
    const fishServerCa = generateEcdsaCert({
      subject: { cn: 'Fish Server CA', o: 'Example Lab' },
      isCa: true,
    });
    const ownerClientCa = generateEcdsaCert({
      subject: { cn: 'Owner Client CA', o: 'Example Lab' },
      isCa: true,
    });
    const validServerCert = generateEcdsaCert({
      subject: { cn: 'ephemeral-node-01', ou: 'fish-node' },
      issuer: fishServerCa,
      ipv4Addresses: ['127.0.0.1'],
    });
    const missingOuServerCert = generateEcdsaCert({
      subject: { cn: 'wrong-ou-node', ou: 'general-vm' },
      issuer: fishServerCa,
      ipv4Addresses: ['127.0.0.1'],
    });
    const clientCert = generateEcdsaCert({
      subject: { cn: 'owner-workstation', ou: 'owner-client' },
      issuer: ownerClientCa,
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishtank-mtls-test-'));
    tempDirs.push(dir);
    const certPath = path.join(dir, 'client.crt');
    const keyPath = path.join(dir, 'client.key');
    fs.writeFileSync(certPath, clientCert.certPem, { mode: 0o644 });
    fs.writeFileSync(keyPath, clientCert.keyPem, { mode: 0o600 });

    const validServer = new MockFishServer({
      nodeId: 'mtls-valid',
      serverCert: validServerCert,
      clientCaPem: ownerClientCa.certPem,
    });
    const wrongOuServer = new MockFishServer({
      nodeId: 'mtls-wrong-ou',
      serverCert: missingOuServerCert,
      clientCaPem: ownerClientCa.certPem,
    });
    servers.push(validServer, wrongOuServer);
    await validServer.start();
    await wrongOuServer.start();

    const provider = new NodeCredentialProvider();
    const credsOk = provider.resolveCredentials(
      'mtls-valid',
      { mode: 'mtls', certPath, keyPath },
      { layer: 'layer3_discovered' },
    );

    const validClient = new FishClient({
      nodeId: 'mtls-valid',
      url: validServer.url,
      layer: 'layer3_discovered',
      tls: {
        mode: 'fish_server_ca',
        caPem: fishServerCa.certPem,
        requireFishNodeOu: true,
      },
      credentials: credsOk,
    });
    clients.push(validClient);

    const info = await validClient.getInfo();
    expect(info.nodeId).toBe('mtls-valid');
    // Verify zero Bearer header was sent to Layer 3 mTLS node
    expect(validServer.httpRequests[0]!.headers.authorization).toBeUndefined();

    // Server missing OU=fish-node must fail closed
    const credsBad = provider.resolveCredentials(
      'mtls-wrong-ou',
      { mode: 'mtls', certPath, keyPath },
      { layer: 'layer3_discovered' },
    );
    const badOuClient = new FishClient({
      nodeId: 'mtls-wrong-ou',
      url: wrongOuServer.url,
      layer: 'layer3_discovered',
      tls: {
        mode: 'fish_server_ca',
        caPem: fishServerCa.certPem,
        requireFishNodeOu: true,
      },
      credentials: credsBad,
      autoReconnect: false,
    });
    clients.push(badOuClient);

    await expect(badOuClient.getInfo()).rejects.toBeInstanceOf(FishTlsIdentityError);
  });

  it('sends takeover heartbeats, auto-reattaches with same takeoverId within grace window, and forwards remote inputs', async () => {
    const serverCert = generateEcdsaCert({
      subject: { cn: 'node-takeover-01' },
      ipv4Addresses: ['127.0.0.1'],
    });
    const server = new MockFishServer({
      nodeId: 'node-takeover-01',
      serverCert,
      expectedBearerToken: OWNER_TOKEN,
      initialSessions: [makeSessionSummary({ sessionId: 'sess_tk' })],
    });
    servers.push(server);
    await server.start();

    const provider = new NodeCredentialProvider({ safeStorage: mockSafeStorage });
    const client = new FishClient({
      nodeId: 'node-takeover-01',
      url: server.url,
      layer: 'layer1_static',
      tls: { mode: 'pinned_sha256', leafSha256: serverCert.sha256 },
      credentials: createBearerCredentials(provider, 'node-takeover-01'),
      takeoverHeartbeatIntervalMs: 60,
      reconnectBaseDelayMs: 60,
      reconnectMaxDelayMs: 120,
    });
    clients.push(client);

    await client.connect();

    const fixedTakeoverId = '0123456789abcdef0123456789abcdef';
    const lease = await client.acquireTakeover('sess_tk', fixedTakeoverId);
    expect(lease.takeoverId).toBe(fixedTakeoverId);
    expect(lease.sessionId).toBe('sess_tk');

    // Wait for at least one periodic takeover.heartbeat
    await waitForCondition(() =>
      server.wsClientMessages.some(
        (m) => m.type === 'takeover.heartbeat' && m.leaseId === lease.leaseId,
      ),
    );

    // Send remote input messages
    expect(
      client.sendInputMouse({
        sessionId: 'sess_tk',
        leaseId: lease.leaseId,
        controlEpoch: lease.controlEpoch,
        action: 'mousePressed',
        x: 100,
        y: 200,
        button: 'left',
        modifiers: 0,
      }),
    ).toBe(true);
    expect(
      client.sendInputKey({
        sessionId: 'sess_tk',
        leaseId: lease.leaseId,
        controlEpoch: lease.controlEpoch,
        action: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        modifiers: 0,
      }),
    ).toBe(true);
    expect(
      client.sendInputInsertText({
        sessionId: 'sess_tk',
        leaseId: lease.leaseId,
        controlEpoch: lease.controlEpoch,
        text: 'hello',
      }),
    ).toBe(true);
    expect(
      client.sendInputNavigate({
        sessionId: 'sess_tk',
        leaseId: lease.leaseId,
        controlEpoch: lease.controlEpoch,
        action: 'goto',
        url: 'https://example.com/app',
      }),
    ).toBe(true);
    expect(
      client.sendInputViewport({
        sessionId: 'sess_tk',
        leaseId: lease.leaseId,
        controlEpoch: lease.controlEpoch,
        width: 1280,
        height: 800,
      }),
    ).toBe(true);
    expect(
      client.sendSelectChoose({
        sessionId: 'sess_tk',
        leaseId: lease.leaseId,
        controlEpoch: lease.controlEpoch,
        values: ['opt1'],
      }),
    ).toBe(true);
    expect(client.handleDialog('sess_tk', true, 'ok')).toBe(true);
    expect(client.respondAuth401('sess_tk', 'operator', 'test-pw')).toBe(true);
    expect(client.cancelAuth401('sess_tk')).toBe(true);

    // Simulate network drop -> client must reconnect & auto-reattach using same takeoverId
    let reattachedLeaseId: string | null = null;
    client.on('takeover.reattached', (newLease) => {
      reattachedLeaseId = newLease.leaseId;
    });

    server.dropAllWsConnections();
    await waitForCondition(() => reattachedLeaseId !== null, 5_000);

    const acquireMsgs = server.wsClientMessages.filter((m) => m.type === 'takeover.acquire');
    expect(acquireMsgs.length).toBeGreaterThanOrEqual(2);
    expect(acquireMsgs[1]!.takeoverId).toBe(fixedTakeoverId);
    expect(reattachedLeaseId).not.toBe(lease.leaseId);

    // Release reattached lease with atomic pause: true
    await client.releaseTakeover('sess_tk', reattachedLeaseId!, {
      humanNote: 'Done',
      keepViewport: true,
      pause: true,
    });
    expect(client.getActiveTakeover()).toBeNull();

    const releaseMsg = server.wsClientMessages.find((m) => m.type === 'takeover.release');
    expect(releaseMsg).toEqual({
      type: 'takeover.release',
      sessionId: 'sess_tk',
      leaseId: reattachedLeaseId,
      humanNote: 'Done',
      keepViewport: true,
      pause: true,
    });
  });

  it('supports multi-tab Owner HTTP endpoints, WS tab takeover commands, and live session.updated propagation', async () => {
    const serverCert = generateEcdsaCert({
      subject: { cn: 'node-tabs-01' },
      ipv4Addresses: ['127.0.0.1'],
    });
    const initialTab = makeTabSummary({
      tabId: 'tab_01',
      index: 0,
      title: 'Home Page',
      url: 'https://home.example.com/',
      active: true,
    });
    const server = new MockFishServer({
      nodeId: 'node-tabs-01',
      serverCert,
      expectedBearerToken: OWNER_TOKEN,
      initialSessions: [
        makeSessionSummary({
          sessionId: 'sess_tabs',
          title: initialTab.title,
          url: initialTab.url,
          origin: initialTab.origin,
          activeTabId: initialTab.tabId,
          tabs: [initialTab],
        }),
      ],
    });
    servers.push(server);
    await server.start();

    const provider = new NodeCredentialProvider({ safeStorage: mockSafeStorage });
    const client = new FishClient({
      nodeId: 'node-tabs-01',
      url: server.url,
      layer: 'layer1_static',
      tls: { mode: 'pinned_sha256', leafSha256: serverCert.sha256 },
      credentials: createBearerCredentials(provider, 'node-tabs-01'),
    });
    clients.push(client);

    const updates: Array<{ activeTabId?: string; tabCount: number; url: string }> = [];
    client.on('session.updated', ({ session }) => {
      updates.push({
        activeTabId: session.activeTabId,
        tabCount: session.tabs?.length ?? 0,
        url: session.url,
      });
    });

    const welcome = await client.connect();
    expect(welcome.capabilities).toContain('tabs.v1');
    expect(welcome.capabilities).toContain('pointer.v1');
    expect(welcome.nodeInfo.fishVersion).toBe('0.3.1');
    const helloMsg = server.wsClientMessages.find((m) => m.type === 'hello');
    expect(helloMsg).toMatchObject({
      type: 'hello',
      clientVersion: '0.3.2',
      protocolMinor: 2,
      capabilities: expect.arrayContaining(['tabs.v1', 'pointer.v1']),
    });

    // 1. Owner HTTP multi-tab endpoints
    const listed = await client.listTabs('sess_tabs');
    expect(listed.activeTabId).toBe('tab_01');
    expect(listed.tabs).toHaveLength(1);

    const opened = await client.openTab('sess_tabs', {
      url: 'https://docs.example.com/guide',
      activate: true,
    });
    expect(opened.tab.url).toBe('https://docs.example.com/guide');
    expect(opened.activeTabId).toBe(opened.tab.tabId);
    expect(opened.tabs).toHaveLength(2);

    const activated = await client.activateTab('sess_tabs', 'tab_01');
    expect(activated.activeTabId).toBe('tab_01');
    expect(activated.session.url).toBe('https://home.example.com/');

    const navRes = await client.navigateSession('sess_tabs', {
      action: 'goto',
      url: 'https://home.example.com/settings',
    });
    expect(navRes.session.url).toBe('https://home.example.com/settings');

    const closed = await client.closeTab('sess_tabs', opened.tab.tabId);
    expect(closed.closedTabId).toBe(opened.tab.tabId);
    expect(closed.tabs).toHaveLength(1);
    expect(closed.activeTabId).toBe('tab_01');

    // 2. Owner WS fire-and-forget tab takeover commands
    const lease = await client.acquireTakeover('sess_tabs');
    updates.length = 0;

    expect(
      client.sendTabNew(
        'sess_tabs',
        lease.leaseId,
        lease.controlEpoch,
        'https://second.example.com/',
        true,
      ),
    ).toBe(true);
    await waitForCondition(() => updates.some((u) => u.tabCount === 2));
    const newTabId = updates.at(-1)!.activeTabId!;
    expect(newTabId).not.toBe('tab_01');

    expect(client.sendTabSwitch('sess_tabs', lease.leaseId, lease.controlEpoch, 'tab_01')).toBe(
      true,
    );
    await waitForCondition(() => updates.at(-1)?.activeTabId === 'tab_01');

    expect(client.sendTabClose('sess_tabs', lease.leaseId, lease.controlEpoch, newTabId)).toBe(
      true,
    );
    await waitForCondition(() => updates.at(-1)?.tabCount === 1);

    expect(server.wsClientMessages.some((m) => m.type === 'tab.new')).toBe(true);
    expect(
      server.wsClientMessages.some((m) => m.type === 'tab.switch' && m.tabId === 'tab_01'),
    ).toBe(true);
    expect(
      server.wsClientMessages.some((m) => m.type === 'tab.close' && m.tabId === newTabId),
    ).toBe(true);
  });

  it('maintains full backward compatibility with legacy Fish v0.2.2 nodes without tabs.v1', async () => {
    const serverCert = generateEcdsaCert({
      subject: { cn: 'node-v022' },
      ipv4Addresses: ['127.0.0.1'],
    });
    const server = new MockFishServer({
      nodeId: 'node-v022',
      serverCert,
      expectedBearerToken: OWNER_TOKEN,
      legacyV022: true,
      initialSessions: [makeSessionSummary({ sessionId: 'sess_legacy' })],
    });
    servers.push(server);
    await server.start();

    const provider = new NodeCredentialProvider({ safeStorage: mockSafeStorage });
    const client = new FishClient({
      nodeId: 'node-v022',
      url: server.url,
      layer: 'layer1_static',
      tls: { mode: 'pinned_sha256', leafSha256: serverCert.sha256 },
      credentials: createBearerCredentials(provider, 'node-v022'),
    });
    clients.push(client);

    const welcome = await client.connect();
    expect(welcome.protocolMinor).toBe(0);
    expect(welcome.nodeInfo.fishVersion).toBe('0.2.2');
    expect(welcome.nodeInfo.capabilities).not.toContain('tabs.v1');
    expect(welcome.sessions).toHaveLength(1);
    expect(welcome.sessions[0]!.tabs).toBeUndefined();
    expect(welcome.sessions[0]!.activeTabId).toBeUndefined();

    const sessions = await client.listSessions();
    expect(sessions[0]!.sessionId).toBe('sess_legacy');
    expect(sessions[0]!.tabs).toBeUndefined();
  });

  it('forwards valid agent.pointer events (pointer.v1), strips extra fields, and drops malformed payloads without disconnecting', async () => {
    const serverCert = generateEcdsaCert({
      subject: { cn: 'node-pointer-01' },
      ipv4Addresses: ['127.0.0.1'],
    });
    const server = new MockFishServer({
      nodeId: 'node-pointer-01',
      serverCert,
      expectedBearerToken: OWNER_TOKEN,
      initialSessions: [
        makeSessionSummary({
          sessionId: 'sess_ptr',
          activeTabId: 'tab_01',
          tabs: [makeTabSummary({ tabId: 'tab_01' })],
        }),
      ],
    });
    servers.push(server);
    await server.start();

    const warnings: string[] = [];
    const provider = new NodeCredentialProvider({ safeStorage: mockSafeStorage });
    const client = new FishClient({
      nodeId: 'node-pointer-01',
      url: server.url,
      layer: 'layer1_static',
      tls: { mode: 'pinned_sha256', leafSha256: serverCert.sha256 },
      credentials: createBearerCredentials(provider, 'node-pointer-01'),
      onProtocolWarning: (msg) => warnings.push(msg),
    });
    clients.push(client);

    const received: Array<Record<string, unknown>> = [];
    client.on('agent.pointer', (pointer) => {
      received.push(pointer as unknown as Record<string, unknown>);
    });

    await client.connect();

    server.broadcastJson({
      type: 'agent.pointer',
      sessionId: 'sess_ptr',
      tabId: 'tab_01',
      x: 320.5,
      y: 180.25,
      viewportWidth: 1280,
      viewportHeight: 720,
      action: 'click',
      box: { x: 280, y: 160, width: 120, height: 40 },
      ts: 1734540000000,
      unexpectedSecretField: 'must-be-stripped',
    });

    // Malformed pointer (negative x) must be dropped without disconnecting.
    server.broadcastJson({
      type: 'agent.pointer',
      sessionId: 'sess_ptr',
      tabId: 'tab_01',
      x: -5,
      y: 100,
      viewportWidth: 1280,
      viewportHeight: 720,
      action: 'click',
      ts: 1734540000100,
    });

    await waitForCondition(() => received.length === 1 && warnings.length >= 1);

    expect(received[0]).toEqual({
      sessionId: 'sess_ptr',
      tabId: 'tab_01',
      x: 320.5,
      y: 180.25,
      viewportWidth: 1280,
      viewportHeight: 720,
      action: 'click',
      box: { x: 280, y: 160, width: 120, height: 40 },
      ts: 1734540000000,
    });
    expect('unexpectedSecretField' in received[0]!).toBe(false);
    expect('type' in received[0]!).toBe(false);
    expect(client.isConnected()).toBe(true);
  });

  it('maintains graceful backward compatibility with Fish v0.3.0 nodes without pointer.v1', async () => {
    const serverCert = generateEcdsaCert({
      subject: { cn: 'node-v030' },
      ipv4Addresses: ['127.0.0.1'],
    });
    const server = new MockFishServer({
      nodeId: 'node-v030',
      serverCert,
      expectedBearerToken: OWNER_TOKEN,
      legacyV030: true,
      initialSessions: [
        makeSessionSummary({
          sessionId: 'sess_v030',
          activeTabId: 'tab_01',
          tabs: [makeTabSummary({ tabId: 'tab_01' })],
        }),
      ],
    });
    servers.push(server);
    await server.start();

    const provider = new NodeCredentialProvider({ safeStorage: mockSafeStorage });
    const client = new FishClient({
      nodeId: 'node-v030',
      url: server.url,
      layer: 'layer1_static',
      tls: { mode: 'pinned_sha256', leafSha256: serverCert.sha256 },
      credentials: createBearerCredentials(provider, 'node-v030'),
    });
    clients.push(client);

    const welcome = await client.connect();
    expect(welcome.protocolMinor).toBe(1);
    expect(welcome.nodeInfo.fishVersion).toBe('0.3.0');
    expect(welcome.capabilities).toContain('tabs.v1');
    expect(welcome.capabilities).not.toContain('pointer.v1');
    expect(client.isConnected()).toBe(true);
  });
});
