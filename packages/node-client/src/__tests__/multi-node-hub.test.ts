import { afterEach, describe, expect, it } from 'vitest';
import type { StreamTier } from '@fish/protocol';
import { NodeCredentialProvider, type SafeStorageAdapter } from '../credential-provider.js';
import { FishClient, type FishClientFrameEvent } from '../fish-client.js';
import { MultiNodeHub, makeNodeSessionKey } from '../multi-node-hub.js';
import { MockFishServer, makeSessionSummary, makeTabSummary } from './mock-fish-server.js';
import { generateEcdsaCert } from './test-certs.js';

const OWNER_TOKEN = `fown_${'2'.repeat(64)}`;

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

function getSubscribeMessages(server: MockFishServer): Array<Record<string, StreamTier>> {
  return server.wsClientMessages
    .filter((m): m is Extract<typeof m, { type: 'stream.subscribe' }> => m.type === 'stream.subscribe')
    .map((m) => m.subscriptions);
}

describe('MultiNodeHub', () => {
  const servers: MockFishServer[] = [];
  const hubs: MultiNodeHub[] = [];

  afterEach(async () => {
    for (const h of hubs.splice(0)) {
      h.closeAll();
    }
    for (const s of servers.splice(0)) {
      await s.stop();
    }
  });

  async function startNode(
    nodeId: string,
    sessionIds: string[],
    provider: NodeCredentialProvider,
  ): Promise<{ server: MockFishServer; client: FishClient }> {
    const cert = generateEcdsaCert({
      subject: { cn: nodeId },
      ipv4Addresses: ['127.0.0.1'],
    });
    const server = new MockFishServer({
      nodeId,
      serverCert: cert,
      expectedBearerToken: OWNER_TOKEN,
      initialSessions: sessionIds.map((sessionId) => makeSessionSummary({ sessionId })),
    });
    servers.push(server);
    await server.start();

    const enc = provider.encryptBearerToken(OWNER_TOKEN);
    const creds = provider.resolveCredentials(
      nodeId,
      { mode: 'safeStorage', encryptedTokenBase64: enc },
      { layer: 'layer1_static' },
    );

    const client = new FishClient({
      nodeId,
      url: server.url,
      layer: 'layer1_static',
      tls: { mode: 'pinned_sha256', leafSha256: cert.sha256 },
      credentials: creds,
      reconnectBaseDelayMs: 60,
      reconnectMaxDelayMs: 120,
    });

    return { server, client };
  }

  it('reconciles declarative subscriptions across window hide, takeover, grid view, diffing, and reconnect', async () => {
    const provider = new NodeCredentialProvider({ safeStorage: mockSafeStorage });
    const nodeA = await startNode('node-a', ['sess_a1', 'sess_a2', 'sess_a3'], provider);
    const nodeB = await startNode('node-b', ['sess_b1', 'sess_b2'], provider);

    const hub = new MultiNodeHub();
    hubs.push(hub);

    hub.addNode({ name: 'Node A', client: nodeA.client });
    hub.addNode({ name: 'Node B', client: nodeB.client });

    await Promise.all([nodeA.client.connect(), nodeB.client.connect()]);

    await waitForCondition(
      () => getSubscribeMessages(nodeA.server).length >= 1 && getSubscribeMessages(nodeB.server).length >= 1,
    );

    // 1. Grid view: visible tiles => 'thumb', watched tiles => 'watch', offscreen => 'none'
    const gridView = {
      dashboardWindowVisible: true,
      activeTakeoverKey: null,
      visibleTileKeys: [
        makeNodeSessionKey('node-a', 'sess_a1'),
        makeNodeSessionKey('node-b', 'sess_b1'),
      ],
      watchedTileKeys: [makeNodeSessionKey('node-a', 'sess_a2')],
    };
    hub.reconcileSubscriptions(gridView);

    await waitForCondition(() => {
      const aSubs = getSubscribeMessages(nodeA.server);
      const bSubs = getSubscribeMessages(nodeB.server);
      const lastA = aSubs[aSubs.length - 1];
      const lastB = bSubs[bSubs.length - 1];
      return lastA?.sess_a1 === 'thumb' && lastA?.sess_a2 === 'watch' && lastB?.sess_b1 === 'thumb';
    });

    expect(getSubscribeMessages(nodeA.server).at(-1)).toEqual({
      sess_a1: 'thumb',
      sess_a2: 'watch',
      sess_a3: 'none',
    });
    expect(getSubscribeMessages(nodeB.server).at(-1)).toEqual({
      sess_b1: 'thumb',
      sess_b2: 'none',
    });

    // Diffing: calling reconcileSubscriptions with identical view sends NO redundant messages
    const countABefore = getSubscribeMessages(nodeA.server).length;
    const countBBefore = getSubscribeMessages(nodeB.server).length;
    const diffRes = hub.reconcileSubscriptions(gridView);
    expect(diffRes).toEqual({});
    expect(getSubscribeMessages(nodeA.server).length).toBe(countABefore);
    expect(getSubscribeMessages(nodeB.server).length).toBe(countBBefore);

    // 2. Entering Full-Screen Watch Mode (focusedWatchKey, NO takeover lease):
    //    ONLY focusedWatchKey gets full-res 'takeover' tier; ALL other tiles across ALL nodes get 'none',
    //    and ZERO takeover.acquire messages are sent!
    hub.reconcileSubscriptions({
      ...gridView,
      focusedWatchKey: makeNodeSessionKey('node-a', 'sess_a1'),
    });

    await waitForCondition(() => {
      const lastA = getSubscribeMessages(nodeA.server).at(-1);
      const lastB = getSubscribeMessages(nodeB.server).at(-1);
      return lastA?.sess_a1 === 'takeover' && lastA?.sess_a2 === 'none' && lastB?.sess_b1 === 'none';
    });

    expect(getSubscribeMessages(nodeA.server).at(-1)).toEqual({
      sess_a1: 'takeover',
      sess_a2: 'none',
      sess_a3: 'none',
    });
    expect(getSubscribeMessages(nodeB.server).at(-1)).toEqual({
      sess_b1: 'none',
      sess_b2: 'none',
    });
    expect(nodeA.server.wsClientMessages.some((m) => m.type === 'takeover.acquire')).toBe(false);
    expect(hub.getActiveTakeover()).toBeNull();

    // Returning from Watch Mode to Grid drops focused session back to 'thumb' and resumes other tiles.
    hub.reconcileSubscriptions({
      ...gridView,
      focusedWatchKey: null,
    });
    await waitForCondition(() => {
      const lastA = getSubscribeMessages(nodeA.server).at(-1);
      const lastB = getSubscribeMessages(nodeB.server).at(-1);
      return lastA?.sess_a1 === 'thumb' && lastA?.sess_a2 === 'watch' && lastB?.sess_b1 === 'thumb';
    });

    // 3. Entering takeover: ONLY activeTakeoverKey gets 'takeover'; ALL other tiles on ALL nodes get 'none'
    hub.reconcileSubscriptions({
      ...gridView,
      activeTakeoverKey: makeNodeSessionKey('node-a', 'sess_a1'),
    });

    await waitForCondition(() => {
      const lastA = getSubscribeMessages(nodeA.server).at(-1);
      const lastB = getSubscribeMessages(nodeB.server).at(-1);
      return lastA?.sess_a1 === 'takeover' && lastB?.sess_b1 === 'none';
    });

    expect(getSubscribeMessages(nodeA.server).at(-1)).toEqual({
      sess_a1: 'takeover',
      sess_a2: 'none',
      sess_a3: 'none',
    });
    expect(getSubscribeMessages(nodeB.server).at(-1)).toEqual({
      sess_b1: 'none',
      sess_b2: 'none',
    });

    // 3. Window hide: ALL tiles on ALL nodes immediately get 'none' (even if activeTakeoverKey was set)
    hub.reconcileSubscriptions({
      ...gridView,
      dashboardWindowVisible: false,
      activeTakeoverKey: makeNodeSessionKey('node-a', 'sess_a1'),
    });

    await waitForCondition(() => getSubscribeMessages(nodeA.server).at(-1)?.sess_a1 === 'none');
    expect(getSubscribeMessages(nodeA.server).at(-1)).toEqual({
      sess_a1: 'none',
      sess_a2: 'none',
      sess_a3: 'none',
    });
    expect(getSubscribeMessages(nodeB.server).at(-1)).toEqual({
      sess_b1: 'none',
      sess_b2: 'none',
    });

    // 4. Restore grid view and verify automatic subscription re-sync upon node reconnect
    hub.reconcileSubscriptions(gridView);
    await waitForCondition(() => getSubscribeMessages(nodeA.server).at(-1)?.sess_a1 === 'thumb');
    const subsBeforeDrop = getSubscribeMessages(nodeA.server).length;

    nodeA.server.dropAllWsConnections();
    await waitForCondition(() => getSubscribeMessages(nodeA.server).length > subsBeforeDrop, 5_000);

    expect(getSubscribeMessages(nodeA.server).at(-1)).toEqual({
      sess_a1: 'thumb',
      sess_a2: 'watch',
      sess_a3: 'none',
    });
  });

  it('aggregates Global View state, pending approval nodes, frames, and typed events', async () => {
    const provider = new NodeCredentialProvider({ safeStorage: mockSafeStorage });
    const nodeA = await startNode('node-agg', ['sess_1'], provider);

    const hub = new MultiNodeHub({ maxActivityEvents: 2 });
    hubs.push(hub);

    hub.addNode({ name: 'Worker Agg', client: nodeA.client });
    hub.addPendingApprovalNode({
      nodeId: 'ephemeral-vm-99',
      name: 'Ephemeral VM 99',
      url: 'https://10.10.0.99:17421',
      layer: 'layer3_discovered',
      certSha256: 'd'.repeat(64),
      announcedHost: '10.10.0.99',
    });

    const frames: FishClientFrameEvent[] = [];
    const needsHumanEvents: string[] = [];
    const tlsPendingIds: string[] = [];
    const cursors: string[] = [];
    const selectSessions: string[] = [];
    const fileChooserSessions: string[] = [];

    hub.on('frame', (f) => frames.push(f));
    hub.on('needsHuman', (p) => needsHumanEvents.push(`${p.nodeId}:${p.session.sessionId}`));
    hub.on('tlsPending', (p) => tlsPendingIds.push(p.approval.approvalId));
    hub.on('takeoverCursor', (p) => cursors.push(p.cursor.cursor));
    hub.on('selectOpened', (p) => selectSessions.push(p.select.sessionId));
    hub.on('fileChooserOpened', (p) => fileChooserSessions.push(p.fileChooser.sessionId));

    await nodeA.client.connect();

    // Push live events from server
    nodeA.server.broadcastJson({
      type: 'session.updated',
      session: makeSessionSummary({
        sessionId: 'sess_1',
        state: 'needs_human',
        needsHumanReason: 'captcha',
        needsHumanMessage: 'Verify challenge',
      }),
    });
    nodeA.server.broadcastJson({
      type: 'tls.pending',
      approval: {
        approvalId: 'tls_99',
        sessionId: 'sess_1',
        origin: 'https://192.168.10.5',
        url: 'https://192.168.10.5/',
        resolvedPrivateIp: '192.168.10.5',
        leafSha256: 'e'.repeat(64),
        subject: 'CN=device.example.local',
        issuer: 'CN=device.example.local',
        validFrom: '2026-01-01T00:00:00.000Z',
        validTo: '2027-01-01T00:00:00.000Z',
        errorCode: -202,
        errorDescription: 'ERR_CERT_AUTHORITY_INVALID',
        isSelfSigned: true,
        sanList: ['192.168.10.5'],
        requestedAt: '2026-12-18T00:00:00.000Z',
      },
    });
    nodeA.server.broadcastJson({
      type: 'takeover.cursor',
      sessionId: 'sess_1',
      cursor: 'pointer',
    });
    nodeA.server.broadcastJson({
      type: 'takeover.select_opened',
      sessionId: 'sess_1',
      rect: { x: 10, y: 20, width: 120, height: 30 },
      options: [{ value: 'a', label: 'A', disabled: false, selected: true }],
      selectedValues: ['a'],
      multiple: false,
    });
    nodeA.server.broadcastJson({
      type: 'takeover.file_chooser_opened',
      sessionId: 'sess_1',
      mode: 'selectSingle',
    });

    // Ring buffer capacity = 2; emit 3 events
    for (const id of ['evt_1', 'evt_2', 'evt_3']) {
      nodeA.server.broadcastJson({
        type: 'activity.event',
        event: {
          id,
          sessionId: 'sess_1',
          timestamp: '2026-12-18T00:00:00.000Z',
          kind: 'navigation',
          summary: `Event ${id}`,
        },
      });
    }

    nodeA.server.broadcastBinaryFrame({ sessionId: 'sess_1', seq: 1 });

    await waitForCondition(
      () =>
        frames.length === 1 &&
        needsHumanEvents.length === 1 &&
        tlsPendingIds.length === 1 &&
        cursors.length === 1 &&
        selectSessions.length === 1 &&
        fileChooserSessions.length === 1 &&
        hub.getSnapshot().activity.length === 2,
    );

    const snapshot = hub.getSnapshot();
    expect(snapshot.nodes).toHaveLength(2);
    expect(snapshot.nodes.find((n) => n.nodeId === 'node-agg')?.status).toBe('online');
    expect(snapshot.nodes.find((n) => n.nodeId === 'ephemeral-vm-99')?.status).toBe(
      'pending_approval',
    );
    expect(snapshot.activity.map((e) => e.id)).toEqual(['evt_2', 'evt_3']);
    expect(needsHumanEvents).toEqual(['node-agg:sess_1']);
    expect(tlsPendingIds).toEqual(['tls_99']);
    expect(cursors).toEqual(['pointer']);
    expect(selectSessions).toEqual(['sess_1']);
    expect(fileChooserSessions).toEqual(['sess_1']);

    // Verify atomic pause forwarding via hub.releaseActiveTakeover
    const lease = await hub.acquireTakeover('node-agg', 'sess_1');
    expect(hub.getActiveTakeover()?.leaseId).toBe(lease.leaseId);

    await hub.releaseActiveTakeover({
      humanNote: 'Hold for inspection',
      keepViewport: false,
      pause: true,
    });
    expect(hub.getActiveTakeover()).toBeNull();

    const releaseMsg = nodeA.server.wsClientMessages.find((m) => m.type === 'takeover.release');
    expect(releaseMsg).toEqual({
      type: 'takeover.release',
      sessionId: 'sess_1',
      leaseId: lease.leaseId,
      humanNote: 'Hold for inspection',
      keepViewport: false,
      pause: true,
    });
  });

  it('preserves session.tabs & activeTabId across snapshots, forwards hub WS tab ops, and coexists with v0.2.2 nodes', async () => {
    const provider = new NodeCredentialProvider({ safeStorage: mockSafeStorage });

    const certV3 = generateEcdsaCert({ subject: { cn: 'node-v030' }, ipv4Addresses: ['127.0.0.1'] });
    const tab1 = makeTabSummary({
      tabId: 'tab_a',
      index: 0,
      title: 'Primary Tab',
      url: 'https://primary.example.com/',
      active: true,
    });
    const tab2 = makeTabSummary({
      tabId: 'tab_b',
      index: 1,
      title: 'Background Tab',
      url: 'https://bg.example.com/',
      active: false,
    });
    const serverV3 = new MockFishServer({
      nodeId: 'node-v030',
      serverCert: certV3,
      expectedBearerToken: OWNER_TOKEN,
      initialSessions: [
        makeSessionSummary({
          sessionId: 'sess_multi',
          title: tab1.title,
          url: tab1.url,
          origin: tab1.origin,
          activeTabId: 'tab_a',
          tabs: [tab1, tab2],
        }),
      ],
    });

    const certV2 = generateEcdsaCert({ subject: { cn: 'node-v022' }, ipv4Addresses: ['127.0.0.1'] });
    const serverV2 = new MockFishServer({
      nodeId: 'node-v022',
      serverCert: certV2,
      expectedBearerToken: OWNER_TOKEN,
      legacyV022: true,
      initialSessions: [makeSessionSummary({ sessionId: 'sess_old' })],
    });

    servers.push(serverV3, serverV2);
    await Promise.all([serverV3.start(), serverV2.start()]);

    const makeClient = (nodeId: string, url: string, sha256: string) => {
      const enc = provider.encryptBearerToken(OWNER_TOKEN);
      const creds = provider.resolveCredentials(
        nodeId,
        { mode: 'safeStorage', encryptedTokenBase64: enc },
        { layer: 'layer1_static' },
      );
      return new FishClient({
        nodeId,
        url,
        layer: 'layer1_static',
        tls: { mode: 'pinned_sha256', leafSha256: sha256 },
        credentials: creds,
      });
    };

    const clientV3 = makeClient('node-v030', serverV3.url, certV3.sha256);
    const clientV2 = makeClient('node-v022', serverV2.url, certV2.sha256);

    const hub = new MultiNodeHub();
    hubs.push(hub);
    hub.addNode({ name: 'Node v0.3.0', client: clientV3 });
    hub.addNode({ name: 'Node v0.2.2', client: clientV2 });

    await Promise.all([clientV3.connect(), clientV2.connect()]);

    // Verify welcome snapshot preserves tabs + activeTabId on v0.3.0 and undefined on v0.2.2
    const snap = hub.getSnapshot();
    const v3Node = snap.nodes.find((n) => n.nodeId === 'node-v030')!;
    const v2Node = snap.nodes.find((n) => n.nodeId === 'node-v022')!;
    expect(v3Node.nodeInfo?.capabilities).toContain('tabs.v1');
    expect(v3Node.sessions[0]!.activeTabId).toBe('tab_a');
    expect(v3Node.sessions[0]!.tabs).toHaveLength(2);
    expect(v2Node.nodeInfo?.capabilities).not.toContain('tabs.v1');
    expect(v2Node.sessions[0]!.tabs).toBeUndefined();

    // Without active takeover lease, hub.sendTab* returns false
    expect(hub.sendTabNew('node-v030', 'sess_multi')).toBe(false);
    expect(hub.sendTabSwitch('node-v030', 'sess_multi', 'tab_b')).toBe(false);
    expect(hub.sendTabClose('node-v030', 'sess_multi', 'tab_b')).toBe(false);

    // Acquire takeover lease -> hub.sendTab* forwards to FishClient & updates GlobalViewSnapshot
    await hub.acquireTakeover('node-v030', 'sess_multi');

    expect(hub.sendTabSwitch('node-v030', 'sess_multi', 'tab_b')).toBe(true);
    await waitForCondition(
      () =>
        hub
          .getSnapshot()
          .nodes.find((n) => n.nodeId === 'node-v030')
          ?.sessions[0]?.activeTabId === 'tab_b',
    );

    expect(hub.sendTabNew('node-v030', 'sess_multi', 'https://third.example.com/', true)).toBe(
      true,
    );
    await waitForCondition(
      () =>
        (hub
          .getSnapshot()
          .nodes.find((n) => n.nodeId === 'node-v030')
          ?.sessions[0]?.tabs?.length ?? 0) === 3,
    );

    const thirdTabId = hub
      .getSnapshot()
      .nodes.find((n) => n.nodeId === 'node-v030')!
      .sessions[0]!.activeTabId!;

    expect(hub.sendTabClose('node-v030', 'sess_multi', thirdTabId)).toBe(true);
    await waitForCondition(
      () =>
        (hub
          .getSnapshot()
          .nodes.find((n) => n.nodeId === 'node-v030')
          ?.sessions[0]?.tabs?.length ?? 0) === 2,
    );
  });

  it('forwards agent.pointer events and clears/suppresses on privacy.mask, acquiring/human_control, pause, tab change, session close, and disconnect', async () => {
    const provider = new NodeCredentialProvider({ safeStorage: mockSafeStorage });
    const cert = generateEcdsaCert({
      subject: { cn: 'node-pointer-hub' },
      ipv4Addresses: ['127.0.0.1'],
    });
    const tab1 = makeTabSummary({ tabId: 'tab_01', index: 0, active: true });
    const tab2 = makeTabSummary({ tabId: 'tab_02', index: 1, active: false });
    const session = makeSessionSummary({
      sessionId: 'sess_live',
      state: 'working',
      activeTabId: 'tab_01',
      tabs: [tab1, tab2],
    });

    const server = new MockFishServer({
      nodeId: 'node-ptr',
      serverCert: cert,
      expectedBearerToken: OWNER_TOKEN,
      initialSessions: [session],
    });
    servers.push(server);
    await server.start();

    const enc = provider.encryptBearerToken(OWNER_TOKEN);
    const creds = provider.resolveCredentials(
      'node-ptr',
      { mode: 'safeStorage', encryptedTokenBase64: enc },
      { layer: 'layer1_static' },
    );
    const client = new FishClient({
      nodeId: 'node-ptr',
      url: server.url,
      layer: 'layer1_static',
      tls: { mode: 'pinned_sha256', leafSha256: cert.sha256 },
      credentials: creds,
      autoReconnect: false,
    });

    const hub = new MultiNodeHub();
    hubs.push(hub);

    const forwarded: Array<{ nodeId: string; sessionId: string; tabId: string; action: string }> = [];
    const cleared: Array<{ nodeId: string; sessionId?: string; reason: string }> = [];
    hub.on('agentPointer', ({ nodeId, pointer }) => {
      forwarded.push({
        nodeId,
        sessionId: pointer.sessionId,
        tabId: pointer.tabId,
        action: pointer.action,
      });
    });
    hub.on('agentPointerCleared', (evt) => {
      cleared.push({ nodeId: evt.nodeId, sessionId: evt.sessionId, reason: evt.reason });
    });

    hub.addNode({ name: 'Node Pointer', client });
    await client.connect();

    // 1. Valid pointer on active tab forwards cleanly.
    server.broadcastJson({
      type: 'agent.pointer',
      sessionId: 'sess_live',
      tabId: 'tab_01',
      x: 400,
      y: 250,
      viewportWidth: 1280,
      viewportHeight: 720,
      action: 'click',
      ts: 1734540001000,
    });
    await waitForCondition(() => forwarded.length === 1);
    expect(forwarded[0]).toEqual({
      nodeId: 'node-ptr',
      sessionId: 'sess_live',
      tabId: 'tab_01',
      action: 'click',
    });

    // 2. Pointer on non-active tab is suppressed.
    server.broadcastJson({
      type: 'agent.pointer',
      sessionId: 'sess_live',
      tabId: 'tab_02',
      x: 100,
      y: 100,
      viewportWidth: 1280,
      viewportHeight: 720,
      action: 'hover',
      ts: 1734540001100,
    });

    // 3. Active tab change emits tab_changed clear.
    server.broadcastJson({
      type: 'session.updated',
      session: {
        ...session,
        activeTabId: 'tab_02',
        tabs: [
          { ...tab1, active: false },
          { ...tab2, active: true },
        ],
      },
    });
    await waitForCondition(() => cleared.some((c) => c.reason === 'tab_changed'));
    expect(forwarded).toHaveLength(1);

    // 4. privacy.mask active clears and suppresses pointer until unmasked.
    server.broadcastJson({
      type: 'privacy.mask',
      sessionId: 'sess_live',
      active: true,
      reason: 'keeper_fill',
    });
    await waitForCondition(() => cleared.some((c) => c.reason === 'privacy_mask'));

    server.broadcastJson({
      type: 'agent.pointer',
      sessionId: 'sess_live',
      tabId: 'tab_02',
      x: 500,
      y: 300,
      viewportWidth: 1280,
      viewportHeight: 720,
      action: 'fill_secret',
      ts: 1734540001200,
    });

    server.broadcastJson({
      type: 'privacy.mask',
      sessionId: 'sess_live',
      active: false,
    });
    await waitForCondition(
      () => !hub.getSnapshot().nodes[0]?.privacyMaskedSessions['sess_live']?.active,
    );
    expect(forwarded).toHaveLength(1);

    // 5. takeover.state acquiring clears and suppresses pointer; returning to idle allows forwarding again.
    server.broadcastJson({
      type: 'takeover.state',
      sessionId: 'sess_live',
      status: 'acquiring',
      controlEpoch: 2,
    });
    await waitForCondition(() => cleared.some((c) => c.reason === 'takeover_acquiring'));

    server.broadcastJson({
      type: 'agent.pointer',
      sessionId: 'sess_live',
      tabId: 'tab_02',
      x: 520,
      y: 310,
      viewportWidth: 1280,
      viewportHeight: 720,
      action: 'move',
      ts: 1734540001300,
    });
    server.broadcastJson({
      type: 'takeover.state',
      sessionId: 'sess_live',
      status: 'idle',
      controlEpoch: 3,
    });

    // 6. Pause clears and suppresses; resuming back to working allows forwarding again.
    server.broadcastJson({
      type: 'session.updated',
      session: { ...session, activeTabId: 'tab_02', state: 'paused' },
    });
    await waitForCondition(() => cleared.some((c) => c.reason === 'session_paused'));
    expect(forwarded).toHaveLength(1);

    server.broadcastJson({
      type: 'session.updated',
      session: { ...session, activeTabId: 'tab_02', state: 'working' },
    });
    await waitForCondition(
      () => hub.getSnapshot().nodes[0]?.sessions[0]?.state === 'working',
    );

    server.broadcastJson({
      type: 'agent.pointer',
      sessionId: 'sess_live',
      tabId: 'tab_02',
      x: 640,
      y: 360,
      viewportWidth: 1280,
      viewportHeight: 720,
      action: 'fill',
      ts: 1734540001400,
    });
    await waitForCondition(() => forwarded.length === 2);
    expect(forwarded[1]).toEqual({
      nodeId: 'node-ptr',
      sessionId: 'sess_live',
      tabId: 'tab_02',
      action: 'fill',
    });

    // 7. Acquire takeover clears pointer (human_control), suppresses while held,
    //    and cleans up takeoverStates even when releaseTakeover rejects so pointers resume cleanly.
    await hub.acquireTakeover('node-ptr', 'sess_live');
    expect(cleared.some((c) => c.reason === 'human_control')).toBe(true);

    // Broadcast pointer while takeover is held -> must be suppressed.
    server.broadcastJson({
      type: 'agent.pointer',
      sessionId: 'sess_live',
      tabId: 'tab_02',
      x: 111,
      y: 222,
      viewportWidth: 1280,
      viewportHeight: 720,
      action: 'click',
      ts: 1734540001450,
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(forwarded).toHaveLength(2);

    // Simulate releaseTakeover rejection (no takeover.released push arrives) -> takeoverStates still clears!
    const origRelease = client.releaseTakeover.bind(client);
    client.releaseTakeover = async () => {
      throw new Error('simulated release timeout');
    };
    await expect(hub.releaseActiveTakeover()).rejects.toThrow('simulated release timeout');
    client.releaseTakeover = origRelease;

    // Pointers must resume forwarding immediately after failed release cleanup.
    server.broadcastJson({
      type: 'agent.pointer',
      sessionId: 'sess_live',
      tabId: 'tab_02',
      x: 333,
      y: 444,
      viewportWidth: 1280,
      viewportHeight: 720,
      action: 'hover',
      ts: 1734540001500,
    });
    await waitForCondition(() => forwarded.length === 3);
    expect(forwarded[2]).toEqual({
      nodeId: 'node-ptr',
      sessionId: 'sess_live',
      tabId: 'tab_02',
      action: 'hover',
    });

    // 8. Session close clears pointer.
    server.broadcastJson({ type: 'session.closed', sessionId: 'sess_live' });
    await waitForCondition(() => cleared.some((c) => c.reason === 'session_closed'));

    // 9. Node disconnect clears all pointers for that node.
    server.dropAllWsConnections();
    await waitForCondition(() => cleared.some((c) => c.reason === 'node_disconnected'));
  });
});
