import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  AdblockPolicyUpdate,
  AdblockStats,
  ConsumerPairStatus,
  LanTlsPin,
  OwnerSessionCreateRequest,
  RemoteKeyEvent,
  RemoteMouseEvent,
  RemoteNavigateEvent,
  RemoteViewportEvent,
  SessionSummary,
  TlsPinDecision,
} from '@fish/protocol';
import type { GlobalViewSnapshot, HubActiveTakeover } from '@fishtank/node-client';
import {
  FRAME_PORT_IPC_CHANNEL,
  FRAME_PORT_WINDOW_MARKER,
  type AddNodeInput,
  type AgentPointerClearedEvent,
  type AgentPointerEvent,
  type ApproveDiscoveredNodeInput,
  type DashboardConfigSummary,
  type DashboardFocusSessionEvent,
  type DashboardPreferences,
  type DashboardViewStateInput,
  type FishtankDashboardBridgeApi,
  type TakeoverCursorEvent,
  type TakeoverFileChooserOpenedEvent,
  type TakeoverRevokedEvent,
  type TakeoverSelectOpenedEvent,
  type Unsubscribe,
} from './types.js';

const INVOKE_CHANNELS = {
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

const EVENT_CHANNELS = {
  STATE_CHANGE: 'dashboard:state-change',
  TAKEOVER_CURSOR: 'dashboard:takeover-cursor',
  AGENT_POINTER: 'dashboard:agent-pointer',
  AGENT_POINTER_CLEARED: 'dashboard:agent-pointer-cleared',
  SELECT_OPENED: 'dashboard:select-opened',
  FILE_CHOOSER_OPENED: 'dashboard:file-chooser-opened',
  TAKEOVER_REVOKED: 'dashboard:takeover-revoked',
  FOCUS_SESSION: 'dashboard:focus-session',
  FULLSCREEN_CHANGE: 'dashboard:fullscreen-change',
} as const;

function subscribe<T>(channel: string, callback: (payload: T) => void): Unsubscribe {
  const listener = (_event: IpcRendererEvent, payload: T): void => {
    callback(payload);
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

/**
 * Direct-Port `MessageChannelMain` handoff:
 * Receives the transferred `MessagePort` from Main ONCE and forwards it directly
 * into the Renderer Main World via `window.postMessage(..., [port])`, completely
 * bypassing `contextBridge` per-frame serialization.
 */
ipcRenderer.on(FRAME_PORT_IPC_CHANNEL, (event: IpcRendererEvent) => {
  const port = event.ports?.[0];
  if (!port) {
    return;
  }
  const targetOrigin =
    window.location.protocol === 'file:' || window.location.origin === 'null'
      ? '*'
      : window.location.origin;

  window.postMessage(
    {
      type: FRAME_PORT_IPC_CHANNEL,
      marker: FRAME_PORT_WINDOW_MARKER,
    },
    targetOrigin,
    [port],
  );
});

const dashboardBridge: FishtankDashboardBridgeApi = {
  async getSnapshot(): Promise<GlobalViewSnapshot> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.DASHBOARD_GET_SNAPSHOT)) as GlobalViewSnapshot;
  },

  async refreshNodes(): Promise<{ snapshot: GlobalViewSnapshot; warnings: string[] }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.DASHBOARD_REFRESH_NODES)) as {
      snapshot: GlobalViewSnapshot;
      warnings: string[];
    };
  },

  async getPreferences(): Promise<DashboardPreferences> {
    return (await ipcRenderer.invoke(
      INVOKE_CHANNELS.DASHBOARD_GET_PREFERENCES,
    )) as DashboardPreferences;
  },

  async setPreferences(patch: Partial<DashboardPreferences>): Promise<DashboardPreferences> {
    return (await ipcRenderer.invoke(
      INVOKE_CHANNELS.DASHBOARD_SET_PREFERENCES,
      patch,
    )) as DashboardPreferences;
  },

  async getConfigSummary(): Promise<DashboardConfigSummary> {
    return (await ipcRenderer.invoke(
      INVOKE_CHANNELS.DASHBOARD_GET_CONFIG_SUMMARY,
    )) as DashboardConfigSummary;
  },

  async addNode(input: AddNodeInput): Promise<GlobalViewSnapshot> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.NODE_ADD, input)) as GlobalViewSnapshot;
  },

  async removeNode(nodeId: string): Promise<GlobalViewSnapshot> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.NODE_REMOVE, {
      nodeId,
    })) as GlobalViewSnapshot;
  },

  async approveDiscoveredNode(input: ApproveDiscoveredNodeInput): Promise<GlobalViewSnapshot> {
    return (await ipcRenderer.invoke(
      INVOKE_CHANNELS.NODE_APPROVE_DISCOVERED,
      input,
    )) as GlobalViewSnapshot;
  },

  async reconnectNode(nodeId: string): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.NODE_RECONNECT, { nodeId })) as {
      ok: boolean;
    };
  },

  async keeperAutoPair(nodeId: string): Promise<ConsumerPairStatus> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.NODE_KEEPER_AUTO_PAIR, {
      nodeId,
    })) as ConsumerPairStatus;
  },

  async keeperClear(nodeId: string): Promise<ConsumerPairStatus> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.NODE_KEEPER_CLEAR, {
      nodeId,
    })) as ConsumerPairStatus;
  },

  async updateAdblockPolicy(nodeId: string, update: AdblockPolicyUpdate): Promise<AdblockStats> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.NODE_ADBLOCK_POLICY, {
      nodeId,
      update,
    })) as AdblockStats;
  },

  async openSession(
    nodeId: string,
    req?: Partial<OwnerSessionCreateRequest>,
  ): Promise<SessionSummary> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.SESSION_OPEN, {
      nodeId,
      ...(req ? { request: req } : {}),
    })) as SessionSummary;
  },

  async closeSession(nodeId: string, sessionId: string): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.SESSION_CLOSE, {
      nodeId,
      sessionId,
    })) as { ok: boolean };
  },

  async pauseSession(nodeId: string, sessionId: string, reason?: string): Promise<SessionSummary> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.SESSION_PAUSE, {
      nodeId,
      sessionId,
      ...(reason !== undefined ? { reason } : {}),
    })) as SessionSummary;
  },

  async resumeSession(nodeId: string, sessionId: string): Promise<SessionSummary> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.SESSION_RESUME, {
      nodeId,
      sessionId,
    })) as SessionSummary;
  },

  async decideTls(
    nodeId: string,
    decision: TlsPinDecision,
  ): Promise<{ approved: boolean; pin?: LanTlsPin | null }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.TLS_DECIDE, {
      nodeId,
      decision,
    })) as { approved: boolean; pin?: LanTlsPin | null };
  },

  async revokeTlsPin(nodeId: string, origin: string): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.TLS_REVOKE_PIN, {
      nodeId,
      origin,
    })) as { ok: boolean };
  },

  async acquireTakeover(
    nodeId: string,
    sessionId: string,
    opts?: { force?: boolean },
  ): Promise<HubActiveTakeover> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.TAKEOVER_ACQUIRE, {
      nodeId,
      sessionId,
      ...(opts?.force !== undefined ? { force: opts.force } : {}),
    })) as HubActiveTakeover;
  },

  async releaseTakeover(opts?: {
    humanNote?: string;
    keepViewport?: boolean;
    pause?: boolean;
  }): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.TAKEOVER_RELEASE, opts ?? {})) as {
      ok: boolean;
    };
  },

  async sendInputMouse(
    nodeId: string,
    sessionId: string,
    event: Omit<RemoteMouseEvent, 'kind'>,
  ): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.TAKEOVER_INPUT_MOUSE, {
      nodeId,
      sessionId,
      event,
    })) as { ok: boolean };
  },

  async sendInputKey(
    nodeId: string,
    sessionId: string,
    event: Omit<RemoteKeyEvent, 'kind'>,
  ): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.TAKEOVER_INPUT_KEY, {
      nodeId,
      sessionId,
      event,
    })) as { ok: boolean };
  },

  async sendInputInsertText(
    nodeId: string,
    sessionId: string,
    text: string,
  ): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.TAKEOVER_INPUT_INSERT_TEXT, {
      nodeId,
      sessionId,
      text,
    })) as { ok: boolean };
  },

  async sendInputNavigate(
    nodeId: string,
    sessionId: string,
    nav: Omit<RemoteNavigateEvent, 'kind'>,
  ): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.TAKEOVER_INPUT_NAVIGATE, {
      nodeId,
      sessionId,
      nav,
    })) as { ok: boolean };
  },

  async sendInputViewport(
    nodeId: string,
    sessionId: string,
    viewport: Omit<RemoteViewportEvent, 'kind'>,
  ): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.TAKEOVER_INPUT_VIEWPORT, {
      nodeId,
      sessionId,
      viewport,
    })) as { ok: boolean };
  },

  async selectChoose(
    nodeId: string,
    sessionId: string,
    values: string[],
  ): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.TAKEOVER_SELECT_CHOOSE, {
      nodeId,
      sessionId,
      values,
    })) as { ok: boolean };
  },

  async tabNew(
    nodeId: string,
    sessionId: string,
    opts?: { url?: string; activate?: boolean },
  ): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.TAKEOVER_TAB_NEW, {
      nodeId,
      sessionId,
      ...(opts?.url !== undefined ? { url: opts.url } : {}),
      ...(opts?.activate !== undefined ? { activate: opts.activate } : {}),
    })) as { ok: boolean };
  },

  async tabSwitch(nodeId: string, sessionId: string, tabId: string): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.TAKEOVER_TAB_SWITCH, {
      nodeId,
      sessionId,
      tabId,
    })) as { ok: boolean };
  },

  async tabClose(nodeId: string, sessionId: string, tabId: string): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.TAKEOVER_TAB_CLOSE, {
      nodeId,
      sessionId,
      tabId,
    })) as { ok: boolean };
  },

  async handleDialog(
    nodeId: string,
    sessionId: string,
    accept: boolean,
    promptText?: string,
  ): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.DIALOG_HANDLE, {
      nodeId,
      sessionId,
      accept,
      ...(promptText !== undefined ? { promptText } : {}),
    })) as { ok: boolean };
  },

  async respondAuth401(
    nodeId: string,
    sessionId: string,
    username: string,
    password: string,
  ): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.AUTH401_RESPOND, {
      nodeId,
      sessionId,
      username,
      password,
    })) as { ok: boolean };
  },

  async cancelAuth401(nodeId: string, sessionId: string): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.AUTH401_CANCEL, {
      nodeId,
      sessionId,
    })) as { ok: boolean };
  },

  async setViewState(view: DashboardViewStateInput): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.STREAM_SET_VIEW_STATE, view)) as {
      ok: boolean;
    };
  },

  async requestFramePort(): Promise<{ ok: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.FRAME_PORT_REQUEST)) as { ok: boolean };
  },

  async setFullscreen(fullscreen: boolean): Promise<{ fullscreen: boolean }> {
    return (await ipcRenderer.invoke(INVOKE_CHANNELS.WINDOW_SET_FULLSCREEN, {
      fullscreen,
    })) as { fullscreen: boolean };
  },

  onStateChange(callback: (snapshot: GlobalViewSnapshot) => void): Unsubscribe {
    return subscribe<GlobalViewSnapshot>(EVENT_CHANNELS.STATE_CHANGE, callback);
  },

  onTakeoverCursor(callback: (event: TakeoverCursorEvent) => void): Unsubscribe {
    return subscribe<TakeoverCursorEvent>(EVENT_CHANNELS.TAKEOVER_CURSOR, callback);
  },

  onAgentPointer(callback: (event: AgentPointerEvent) => void): Unsubscribe {
    return subscribe<AgentPointerEvent>(EVENT_CHANNELS.AGENT_POINTER, callback);
  },

  onAgentPointerCleared(callback: (event: AgentPointerClearedEvent) => void): Unsubscribe {
    return subscribe<AgentPointerClearedEvent>(EVENT_CHANNELS.AGENT_POINTER_CLEARED, callback);
  },

  onSelectOpened(callback: (event: TakeoverSelectOpenedEvent) => void): Unsubscribe {
    return subscribe<TakeoverSelectOpenedEvent>(EVENT_CHANNELS.SELECT_OPENED, callback);
  },

  onFileChooserOpened(callback: (event: TakeoverFileChooserOpenedEvent) => void): Unsubscribe {
    return subscribe<TakeoverFileChooserOpenedEvent>(EVENT_CHANNELS.FILE_CHOOSER_OPENED, callback);
  },

  onTakeoverRevoked(callback: (event: TakeoverRevokedEvent) => void): Unsubscribe {
    return subscribe<TakeoverRevokedEvent>(EVENT_CHANNELS.TAKEOVER_REVOKED, callback);
  },

  onFocusSession(callback: (event: DashboardFocusSessionEvent) => void): Unsubscribe {
    return subscribe<DashboardFocusSessionEvent>(EVENT_CHANNELS.FOCUS_SESSION, callback);
  },

  onFullscreenChange(callback: (fullscreen: boolean) => void): Unsubscribe {
    return subscribe<boolean>(EVENT_CHANNELS.FULLSCREEN_CHANGE, callback);
  },
};

contextBridge.exposeInMainWorld('fishtankDashboard', dashboardBridge);
