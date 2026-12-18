import { z } from 'zod';
import {
  AdblockPolicyUpdateSchema,
  AllowedNavigationUrlSchema,
  HttpsOriginSchema,
  OWNER_TOKEN_REGEX,
  OwnerSessionCreateRequestSchema,
  RemoteKeyEventSchema,
  RemoteMouseEventSchema,
  RemoteNavigateEventSchema,
  RemoteViewportEventSchema,
  SessionIdSchema,
  Sha256HexSchema,
  TabIdSchema,
  TlsPinDecisionSchema,
} from '@fish/protocol';
import {
  NodeIdSchema,
  type MultiNodeHub,
  type NodeAuthConfig,
  type NodeCredentialProvider,
  type StaticNodeEntry,
} from '@fishtank/node-client';
import { GridDensitySchema, type DashboardConfigStore } from './config.js';
import type { DashboardConfigSummary, DashboardPreferences } from './types.js';

export const DASHBOARD_IPC_CHANNELS = {
  DASHBOARD_GET_SNAPSHOT: 'dashboard:get-snapshot',
  DASHBOARD_REFRESH_NODES: 'dashboard:refresh-nodes',
  DASHBOARD_GET_PREFERENCES: 'dashboard:get-preferences',
  DASHBOARD_SET_PREFERENCES: 'dashboard:set-preferences',
  DASHBOARD_GET_CONFIG_SUMMARY: 'dashboard:get-config-summary',
  NODE_ADD: 'node:add',
  NODE_REMOVE: 'node:remove',
  NODE_APPROVE_DISCOVERED: 'node:approve-discovered',
  NODE_RECONNECT: 'node:reconnect',
  NODE_KEEPER_AUTO_PAIR: 'node:keeper-auto-pair',
  NODE_KEEPER_CLEAR: 'node:keeper-clear',
  NODE_ADBLOCK_POLICY: 'node:adblock-policy',
  SESSION_OPEN: 'session:open',
  SESSION_CLOSE: 'session:close',
  SESSION_PAUSE: 'session:pause',
  SESSION_RESUME: 'session:resume',
  TLS_DECIDE: 'tls:decide',
  TLS_REVOKE_PIN: 'tls:revoke-pin',
  TAKEOVER_ACQUIRE: 'takeover:acquire',
  TAKEOVER_RELEASE: 'takeover:release',
  TAKEOVER_INPUT_MOUSE: 'takeover:input-mouse',
  TAKEOVER_INPUT_KEY: 'takeover:input-key',
  TAKEOVER_INPUT_INSERT_TEXT: 'takeover:input-insert-text',
  TAKEOVER_INPUT_NAVIGATE: 'takeover:input-navigate',
  TAKEOVER_INPUT_VIEWPORT: 'takeover:input-viewport',
  TAKEOVER_SELECT_CHOOSE: 'takeover:select-choose',
  TAKEOVER_TAB_NEW: 'takeover:tab-new',
  TAKEOVER_TAB_SWITCH: 'takeover:tab-switch',
  TAKEOVER_TAB_CLOSE: 'takeover:tab-close',
  DIALOG_HANDLE: 'dialog:handle',
  AUTH401_RESPOND: 'auth401:respond',
  AUTH401_CANCEL: 'auth401:cancel',
  STREAM_SET_VIEW_STATE: 'stream:set-view-state',
  FRAME_PORT_REQUEST: 'frame-port:request',
  WINDOW_SET_FULLSCREEN: 'window:set-fullscreen',
} as const;

export type DashboardIpcChannelName =
  (typeof DASHBOARD_IPC_CHANNELS)[keyof typeof DASHBOARD_IPC_CHANNELS];

export interface WebFrameMainLike {
  readonly url: string;
}

export interface WebContentsLike {
  readonly id: number;
  readonly mainFrame: WebFrameMainLike | null;
  isDestroyed(): boolean;
}

export interface IpcMainInvokeEventLike {
  readonly sender: { readonly id: number };
  readonly senderFrame: WebFrameMainLike | null;
}

export interface IpcMainLike {
  handle(
    channel: string,
    listener: (event: IpcMainInvokeEventLike, ...args: unknown[]) => Promise<unknown> | unknown,
  ): void;
  removeHandler(channel: string): void;
}

export class UnauthorizedIpcSenderError extends Error {
  readonly code = 'unauthorized_ipc_sender' as const;

  constructor(message: string) {
    super(message);
    this.name = 'UnauthorizedIpcSenderError';
  }
}

export interface AuthorizedSenderOptions {
  readonly expectedOrigin?: string;
  readonly expectedFileUrlPrefix?: string;
}

function isAllowedRendererUrl(urlStr: string, opts?: AuthorizedSenderOptions): boolean {
  if (!urlStr || typeof urlStr !== 'string') {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }

  if (opts?.expectedOrigin) {
    return parsed.origin === opts.expectedOrigin;
  }

  if (opts?.expectedFileUrlPrefix) {
    return (
      parsed.protocol === 'file:' &&
      urlStr.toLowerCase().startsWith(opts.expectedFileUrlPrefix.toLowerCase())
    );
  }

  // Fallback: only file:// URLs or explicit localhost dev server origin are permitted.
  return parsed.protocol === 'file:';
}

/**
 * Fail-closed IPC sender guard executed at the top of EVERY `ipcMain.handle` handler.
 * Accepts ONLY invocations originating from:
 * 1. The exact `mainWindow.webContents.id`,
 * 2. The exact `mainWindow.webContents.mainFrame` (rejects all iframes/subframes), AND
 * 3. The expected renderer origin or packaged `file://` URL prefix.
 */
export function assertAuthorizedGridSender(
  event: IpcMainInvokeEventLike,
  expectedWebContents: WebContentsLike,
  options?: AuthorizedSenderOptions,
): void {
  if (
    !expectedWebContents ||
    expectedWebContents.isDestroyed() ||
    !event ||
    !event.sender ||
    event.sender.id !== expectedWebContents.id ||
    event.senderFrame === null ||
    expectedWebContents.mainFrame === null ||
    event.senderFrame !== expectedWebContents.mainFrame ||
    !isAllowedRendererUrl(event.senderFrame.url, options)
  ) {
    throw new UnauthorizedIpcSenderError(
      `Rejected IPC invocation from unauthorized sender (id=${String(event?.sender?.id)}, url=${String(event?.senderFrame?.url ?? '<none>')})`,
    );
  }
}

const SafePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((v) => !v.includes('\0'), 'Path must not contain NUL bytes');

const AddNodeTlsSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('pinned_sha256'),
      leafSha256: Sha256HexSchema,
    })
    .strict(),
  z
    .object({
      mode: z.literal('fish_server_ca'),
      caCertPath: SafePathSchema,
      requireFishNodeOu: z.boolean().optional(),
    })
    .strict(),
]);

const AddNodeAuthSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('bearer'),
      token: z.string().trim().regex(OWNER_TOKEN_REGEX, 'Expected fown_<64-hex> token'),
    })
    .strict(),
  z
    .object({
      mode: z.literal('token_file'),
      tokenFilePath: SafePathSchema,
    })
    .strict(),
  z
    .object({
      mode: z.literal('mtls'),
      certPath: SafePathSchema,
      keyPath: SafePathSchema,
      passphrase: z.string().min(1).optional(),
    })
    .strict(),
]);

const AddNodePayloadSchema = z
  .object({
    nodeId: NodeIdSchema,
    name: z.string().trim().min(1).max(120),
    url: HttpsOriginSchema,
    tls: AddNodeTlsSchema,
    auth: AddNodeAuthSchema,
  })
  .strict();

const ApproveDiscoveredNodePayloadSchema = z
  .object({
    nodeId: NodeIdSchema,
    name: z.string().trim().min(1).max(120).optional(),
    leafSha256: Sha256HexSchema,
    auth: z.discriminatedUnion('mode', [
      z
        .object({
          mode: z.literal('bearer'),
          token: z.string().trim().regex(OWNER_TOKEN_REGEX, 'Expected fown_<64-hex> token'),
        })
        .strict(),
      z
        .object({
          mode: z.literal('mtls'),
          certPath: SafePathSchema,
          keyPath: SafePathSchema,
          passphrase: z.string().min(1).optional(),
        })
        .strict(),
    ]),
  })
  .strict();

const SetPreferencesPayloadSchema = z
  .object({
    density: GridDensitySchema.optional(),
    pinnedTileKeys: z.array(z.string().min(1).max(200)).max(200).optional(),
  })
  .strict();

const NodeIdPayloadSchema = z.object({ nodeId: NodeIdSchema }).strict();

const NodeSessionPayloadSchema = z
  .object({
    nodeId: NodeIdSchema,
    sessionId: SessionIdSchema,
  })
  .strict();

const ViewStatePayloadSchema = z
  .object({
    activeTakeoverKey: z.string().min(1).max(200).nullable(),
    focusedWatchKey: z.string().min(1).max(200).nullable().optional().default(null),
    visibleTileKeys: z.array(z.string().min(1).max(200)).max(500),
    watchedTileKeys: z.array(z.string().min(1).max(200)).max(500),
  })
  .strict();

export interface RegisterDashboardIpcHandlersDeps {
  readonly ipcMain: IpcMainLike;
  readonly webContents: WebContentsLike;
  readonly senderOptions?: AuthorizedSenderOptions;
  readonly hub: MultiNodeHub;
  readonly configStore: DashboardConfigStore;
  readonly credentialProvider: NodeCredentialProvider;
  readonly isWindowVisible: () => boolean;
  readonly onRefreshNodes: () => Promise<{ warnings: string[] }>;
  readonly onRequestFramePort: () => boolean;
  readonly onSetFullscreen?: (fullscreen: boolean) => boolean;
}

function buildAuthConfigFromInput(
  auth: z.infer<typeof AddNodeAuthSchema>,
  credentialProvider: NodeCredentialProvider,
): NodeAuthConfig {
  if (auth.mode === 'bearer') {
    const encryptedTokenBase64 = credentialProvider.encryptBearerToken(auth.token);
    return {
      mode: 'safeStorage',
      encryptedTokenBase64,
    };
  }
  if (auth.mode === 'token_file') {
    return {
      mode: 'token_file',
      tokenFilePath: auth.tokenFilePath,
    };
  }
  return {
    mode: 'mtls',
    certPath: auth.certPath,
    keyPath: auth.keyPath,
    ...(auth.passphrase
      ? { encryptedPassphraseBase64: credentialProvider.encryptMtlsPassphrase(auth.passphrase) }
      : {}),
  };
}

/**
 * Registers all multi-host `@fishtank/dashboard` IPC handlers with mandatory
 * `assertAuthorizedGridSender` enforcement on every channel.
 *
 * Obsolete single-host `WebContentsView` channels (`TAKEOVER_MODAL_OVERLAY`,
 * `TAKEOVER_ACTIVITY_DRAWER`) are permanently retired.
 */
export function registerDashboardIpcHandlers(
  deps: RegisterDashboardIpcHandlersDeps,
): { dispose(): void } {
  const {
    ipcMain,
    webContents,
    senderOptions,
    hub,
    configStore,
    credentialProvider,
    isWindowVisible,
    onRefreshNodes,
    onRequestFramePort,
    onSetFullscreen,
  } = deps;

  const registered: DashboardIpcChannelName[] = [];

  const handle = (
    channel: DashboardIpcChannelName,
    handler: (event: IpcMainInvokeEventLike, payload: unknown) => Promise<unknown> | unknown,
  ): void => {
    registered.push(channel);
    ipcMain.handle(channel, async (event, payload) => {
      assertAuthorizedGridSender(event, webContents, senderOptions);
      return await handler(event, payload);
    });
  };

  const requireClient = (nodeId: string) => {
    const client = hub.getClient(nodeId);
    if (!client) {
      throw new Error(`Fish node "${nodeId}" is not connected`);
    }
    return client;
  };

  const requireActiveTakeoverFor = (nodeId: string, sessionId: string) => {
    const active = hub.getActiveTakeover();
    if (!active || active.nodeId !== nodeId || active.sessionId !== sessionId) {
      throw new Error(`No active takeover lease for ${nodeId}:${sessionId}`);
    }
    return active;
  };

  // --- Snapshot, Discovery & Preferences ---

  handle(DASHBOARD_IPC_CHANNELS.DASHBOARD_GET_SNAPSHOT, () => {
    return hub.getSnapshot();
  });

  handle(DASHBOARD_IPC_CHANNELS.DASHBOARD_REFRESH_NODES, async () => {
    const { warnings } = await onRefreshNodes();
    return {
      snapshot: hub.getSnapshot(),
      warnings,
    };
  });

  handle(DASHBOARD_IPC_CHANNELS.DASHBOARD_GET_PREFERENCES, (): DashboardPreferences => {
    return configStore.loadPreferences();
  });

  handle(DASHBOARD_IPC_CHANNELS.DASHBOARD_SET_PREFERENCES, (_event, raw): DashboardPreferences => {
    const patch = SetPreferencesPayloadSchema.parse(raw ?? {});
    return configStore.savePreferences(patch);
  });

  handle(DASHBOARD_IPC_CHANNELS.DASHBOARD_GET_CONFIG_SUMMARY, (): DashboardConfigSummary => {
    const nodesFile = configStore.loadNodesFile();
    return {
      allowedNodeCidrs: [...(nodesFile.allowedNodeCidrs ?? [])],
      discoveryEnabled: Boolean(nodesFile.discovery?.enabled),
      ...(nodesFile.discovery?.registryUrl ? { registryUrl: nodesFile.discovery.registryUrl } : {}),
      staticNodeIds: nodesFile.nodes.map((n) => n.nodeId),
      safeStorageAvailable: configStore.isSafeStorageAvailable(),
    };
  });

  // --- Node Management ---

  handle(DASHBOARD_IPC_CHANNELS.NODE_ADD, async (_event, raw) => {
    const parsed = AddNodePayloadSchema.parse(raw);
    const authConfig = buildAuthConfigFromInput(parsed.auth, credentialProvider);
    const entry: StaticNodeEntry = {
      nodeId: parsed.nodeId,
      name: parsed.name,
      url: parsed.url,
      tls: parsed.tls,
      auth: authConfig,
      enabled: true,
    };
    configStore.upsertStaticNode(entry);
    await onRefreshNodes();
    return hub.getSnapshot();
  });

  handle(DASHBOARD_IPC_CHANNELS.NODE_REMOVE, async (_event, raw) => {
    const { nodeId } = NodeIdPayloadSchema.parse(raw);
    configStore.removeStaticNode(nodeId);
    hub.removeNode(nodeId);
    credentialProvider.zeroizeNode(nodeId);
    return hub.getSnapshot();
  });

  handle(DASHBOARD_IPC_CHANNELS.NODE_APPROVE_DISCOVERED, async (_event, raw) => {
    const parsed = ApproveDiscoveredNodePayloadSchema.parse(raw);
    const snap = hub.getSnapshot();
    const pendingNode = snap.nodes.find(
      (n) => n.nodeId === parsed.nodeId && n.status === 'pending_approval',
    );
    if (!pendingNode) {
      throw new Error(`No pending-approval discovered node found for "${parsed.nodeId}"`);
    }

    const authConfig = buildAuthConfigFromInput(parsed.auth, credentialProvider);
    const entry: StaticNodeEntry = {
      nodeId: pendingNode.nodeId,
      name: parsed.name ?? pendingNode.name,
      url: pendingNode.url,
      tls: {
        mode: 'pinned_sha256',
        leafSha256: parsed.leafSha256,
      },
      auth: authConfig,
      enabled: true,
    };
    configStore.upsertStaticNode(entry);
    hub.removeNode(pendingNode.nodeId, false);
    await onRefreshNodes();
    return hub.getSnapshot();
  });

  handle(DASHBOARD_IPC_CHANNELS.NODE_RECONNECT, async (_event, raw) => {
    const { nodeId } = NodeIdPayloadSchema.parse(raw);
    const client = requireClient(nodeId);
    client.disconnect();
    await client.connect();
    return { ok: true };
  });

  handle(DASHBOARD_IPC_CHANNELS.NODE_KEEPER_AUTO_PAIR, async (_event, raw) => {
    const { nodeId } = NodeIdPayloadSchema.parse(raw);
    const client = requireClient(nodeId);
    const status = await client.keeperAutoPair();
    return status;
  });

  handle(DASHBOARD_IPC_CHANNELS.NODE_KEEPER_CLEAR, async (_event, raw) => {
    const { nodeId } = NodeIdPayloadSchema.parse(raw);
    const client = requireClient(nodeId);
    const status = await client.keeperClear();
    return status;
  });

  handle(DASHBOARD_IPC_CHANNELS.NODE_ADBLOCK_POLICY, async (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        update: AdblockPolicyUpdateSchema,
      })
      .strict()
      .parse(raw);
    const client = requireClient(parsed.nodeId);
    return await client.updateAdblockPolicy(parsed.update);
  });

  // --- Session Actions ---

  handle(DASHBOARD_IPC_CHANNELS.SESSION_OPEN, async (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        request: OwnerSessionCreateRequestSchema.partial().optional(),
      })
      .strict()
      .parse(raw);
    const client = requireClient(parsed.nodeId);
    return await client.createSession(parsed.request ?? {});
  });

  handle(DASHBOARD_IPC_CHANNELS.SESSION_CLOSE, async (_event, raw) => {
    const { nodeId, sessionId } = NodeSessionPayloadSchema.parse(raw);
    const client = requireClient(nodeId);
    await client.closeSession(sessionId);
    return { ok: true };
  });

  handle(DASHBOARD_IPC_CHANNELS.SESSION_PAUSE, async (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        sessionId: SessionIdSchema,
        reason: z.string().max(200).optional(),
      })
      .strict()
      .parse(raw);
    const client = requireClient(parsed.nodeId);
    return await client.pauseSession(parsed.sessionId, parsed.reason);
  });

  handle(DASHBOARD_IPC_CHANNELS.SESSION_RESUME, async (_event, raw) => {
    const { nodeId, sessionId } = NodeSessionPayloadSchema.parse(raw);
    const client = requireClient(nodeId);
    return await client.resumeSession(sessionId);
  });

  // --- TLS Actions ---

  handle(DASHBOARD_IPC_CHANNELS.TLS_DECIDE, async (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        decision: TlsPinDecisionSchema,
      })
      .strict()
      .parse(raw);
    const client = requireClient(parsed.nodeId);
    return await client.decideTls(parsed.decision);
  });

  handle(DASHBOARD_IPC_CHANNELS.TLS_REVOKE_PIN, async (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        origin: HttpsOriginSchema,
      })
      .strict()
      .parse(raw);
    const client = requireClient(parsed.nodeId);
    await client.revokeTlsPin(parsed.origin);
    return { ok: true };
  });

  // --- Takeover & Remote Input ---

  handle(DASHBOARD_IPC_CHANNELS.TAKEOVER_ACQUIRE, async (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        sessionId: SessionIdSchema,
        force: z.boolean().optional(),
      })
      .strict()
      .parse(raw);

    // Release any prior takeover on another session before switching.
    const existing = hub.getActiveTakeover();
    if (
      existing &&
      (existing.nodeId !== parsed.nodeId || existing.sessionId !== parsed.sessionId)
    ) {
      await hub.releaseActiveTakeover().catch(() => undefined);
    }

    return await hub.acquireTakeover(parsed.nodeId, parsed.sessionId, {
      ...(parsed.force !== undefined ? { force: parsed.force } : {}),
    });
  });

  handle(DASHBOARD_IPC_CHANNELS.TAKEOVER_RELEASE, async (_event, raw) => {
    const parsed = z
      .object({
        humanNote: z.string().max(1000).optional(),
        keepViewport: z.boolean().optional(),
        pause: z.boolean().optional(),
      })
      .strict()
      .parse(raw ?? {});

    await hub.releaseActiveTakeover({
      ...(parsed.humanNote !== undefined ? { humanNote: parsed.humanNote } : {}),
      ...(parsed.keepViewport !== undefined ? { keepViewport: parsed.keepViewport } : {}),
      ...(parsed.pause !== undefined ? { pause: parsed.pause } : {}),
    });

    return { ok: true };
  });

  handle(DASHBOARD_IPC_CHANNELS.TAKEOVER_INPUT_MOUSE, (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        sessionId: SessionIdSchema,
        event: RemoteMouseEventSchema.omit({ kind: true }),
      })
      .strict()
      .parse(raw);

    const active = requireActiveTakeoverFor(parsed.nodeId, parsed.sessionId);
    const client = requireClient(parsed.nodeId);
    const ok = client.sendInputMouse({
      sessionId: active.sessionId,
      leaseId: active.leaseId,
      controlEpoch: active.controlEpoch,
      ...parsed.event,
    });
    return { ok };
  });

  handle(DASHBOARD_IPC_CHANNELS.TAKEOVER_INPUT_KEY, (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        sessionId: SessionIdSchema,
        event: RemoteKeyEventSchema.omit({ kind: true }),
      })
      .strict()
      .parse(raw);

    const active = requireActiveTakeoverFor(parsed.nodeId, parsed.sessionId);
    const client = requireClient(parsed.nodeId);
    const ok = client.sendInputKey({
      sessionId: active.sessionId,
      leaseId: active.leaseId,
      controlEpoch: active.controlEpoch,
      ...parsed.event,
    });
    return { ok };
  });

  handle(DASHBOARD_IPC_CHANNELS.TAKEOVER_INPUT_INSERT_TEXT, (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        sessionId: SessionIdSchema,
        text: z.string().max(65_536),
      })
      .strict()
      .parse(raw);

    const active = requireActiveTakeoverFor(parsed.nodeId, parsed.sessionId);
    const client = requireClient(parsed.nodeId);
    const ok = client.sendInputInsertText({
      sessionId: active.sessionId,
      leaseId: active.leaseId,
      controlEpoch: active.controlEpoch,
      text: parsed.text,
    });
    return { ok };
  });

  handle(DASHBOARD_IPC_CHANNELS.TAKEOVER_INPUT_NAVIGATE, (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        sessionId: SessionIdSchema,
        nav: z.discriminatedUnion('action', [
          z.object({ action: z.literal('back') }).strict(),
          z.object({ action: z.literal('forward') }).strict(),
          z.object({ action: z.literal('reload') }).strict(),
          z
            .object({
              action: z.literal('goto'),
              url: z.string().min(1).max(8192),
            })
            .strict(),
        ]),
      })
      .strict()
      .parse(raw);

    // Validate through canonical RemoteNavigateEventSchema (includes AllowedNavigationUrlSchema).
    const validatedNav = RemoteNavigateEventSchema.parse({ kind: 'navigate', ...parsed.nav });
    const active = requireActiveTakeoverFor(parsed.nodeId, parsed.sessionId);
    const client = requireClient(parsed.nodeId);
    const ok = client.sendInputNavigate({
      sessionId: active.sessionId,
      leaseId: active.leaseId,
      controlEpoch: active.controlEpoch,
      action: validatedNav.action,
      ...(validatedNav.url !== undefined ? { url: validatedNav.url } : {}),
    });
    return { ok };
  });

  handle(DASHBOARD_IPC_CHANNELS.TAKEOVER_INPUT_VIEWPORT, (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        sessionId: SessionIdSchema,
        viewport: RemoteViewportEventSchema.omit({ kind: true }),
      })
      .strict()
      .parse(raw);

    const active = requireActiveTakeoverFor(parsed.nodeId, parsed.sessionId);
    const client = requireClient(parsed.nodeId);
    const ok = client.sendInputViewport({
      sessionId: active.sessionId,
      leaseId: active.leaseId,
      controlEpoch: active.controlEpoch,
      ...parsed.viewport,
    });
    return { ok };
  });

  handle(DASHBOARD_IPC_CHANNELS.TAKEOVER_SELECT_CHOOSE, (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        sessionId: SessionIdSchema,
        values: z.array(z.string().max(2048)).max(500),
      })
      .strict()
      .parse(raw);

    const active = requireActiveTakeoverFor(parsed.nodeId, parsed.sessionId);
    const client = requireClient(parsed.nodeId);
    const ok = client.sendSelectChoose({
      sessionId: active.sessionId,
      leaseId: active.leaseId,
      controlEpoch: active.controlEpoch,
      values: parsed.values,
    });
    return { ok };
  });

  handle(DASHBOARD_IPC_CHANNELS.TAKEOVER_TAB_NEW, (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        sessionId: SessionIdSchema,
        url: AllowedNavigationUrlSchema.optional(),
        activate: z.boolean().optional(),
      })
      .strict()
      .parse(raw);

    const active = requireActiveTakeoverFor(parsed.nodeId, parsed.sessionId);
    const client = requireClient(parsed.nodeId);
    const ok = client.sendTabNew(
      active.sessionId,
      active.leaseId,
      active.controlEpoch,
      parsed.url,
      parsed.activate,
    );
    return { ok };
  });

  handle(DASHBOARD_IPC_CHANNELS.TAKEOVER_TAB_SWITCH, (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        sessionId: SessionIdSchema,
        tabId: TabIdSchema,
      })
      .strict()
      .parse(raw);

    const active = requireActiveTakeoverFor(parsed.nodeId, parsed.sessionId);
    const client = requireClient(parsed.nodeId);
    const ok = client.sendTabSwitch(
      active.sessionId,
      active.leaseId,
      active.controlEpoch,
      parsed.tabId,
    );
    return { ok };
  });

  handle(DASHBOARD_IPC_CHANNELS.TAKEOVER_TAB_CLOSE, (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        sessionId: SessionIdSchema,
        tabId: TabIdSchema,
      })
      .strict()
      .parse(raw);

    const active = requireActiveTakeoverFor(parsed.nodeId, parsed.sessionId);
    const client = requireClient(parsed.nodeId);
    const ok = client.sendTabClose(
      active.sessionId,
      active.leaseId,
      active.controlEpoch,
      parsed.tabId,
    );
    return { ok };
  });

  // --- Dialog & HTTP 401 Auth ---

  handle(DASHBOARD_IPC_CHANNELS.DIALOG_HANDLE, (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        sessionId: SessionIdSchema,
        accept: z.boolean(),
        promptText: z.string().max(4096).optional(),
      })
      .strict()
      .parse(raw);
    const client = requireClient(parsed.nodeId);
    const ok = client.handleDialog(parsed.sessionId, parsed.accept, parsed.promptText);
    return { ok };
  });

  handle(DASHBOARD_IPC_CHANNELS.AUTH401_RESPOND, (_event, raw) => {
    const parsed = z
      .object({
        nodeId: NodeIdSchema,
        sessionId: SessionIdSchema,
        username: z.string().max(512),
        password: z.string().max(4096),
      })
      .strict()
      .parse(raw);
    const client = requireClient(parsed.nodeId);
    const ok = client.respondAuth401(parsed.sessionId, parsed.username, parsed.password);
    return { ok };
  });

  handle(DASHBOARD_IPC_CHANNELS.AUTH401_CANCEL, (_event, raw) => {
    const { nodeId, sessionId } = NodeSessionPayloadSchema.parse(raw);
    const client = requireClient(nodeId);
    const ok = client.cancelAuth401(sessionId);
    return { ok };
  });

  // --- Stream Subscriptions & Direct Frame Port ---

  handle(DASHBOARD_IPC_CHANNELS.STREAM_SET_VIEW_STATE, (_event, raw) => {
    const parsed = ViewStatePayloadSchema.parse(raw);
    hub.reconcileSubscriptions({
      dashboardWindowVisible: isWindowVisible(),
      activeTakeoverKey: parsed.activeTakeoverKey,
      focusedWatchKey: parsed.focusedWatchKey ?? null,
      visibleTileKeys: parsed.visibleTileKeys,
      watchedTileKeys: parsed.watchedTileKeys,
    });
    return { ok: true };
  });

  handle(DASHBOARD_IPC_CHANNELS.FRAME_PORT_REQUEST, () => {
    return { ok: onRequestFramePort() };
  });

  handle(DASHBOARD_IPC_CHANNELS.WINDOW_SET_FULLSCREEN, (_event, raw) => {
    const parsed = z
      .object({
        fullscreen: z.boolean(),
      })
      .strict()
      .parse(raw);
    const nextState = onSetFullscreen ? onSetFullscreen(parsed.fullscreen) : parsed.fullscreen;
    return { fullscreen: nextState };
  });

  return {
    dispose(): void {
      for (const ch of registered) {
        ipcMain.removeHandler(ch);
      }
      registered.length = 0;
    },
  };
}
