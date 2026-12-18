import type { AgentPointerAction, AgentPointerBox, AgentPointerPayload } from '@fish/protocol';
import type { GlobalViewSnapshot } from '@fishtank/node-client';
import { makeTileKey } from './frame-bus.js';

export const AGENT_POINTER_FADE_MS = 3_000;
export const AGENT_POINTER_EXPIRE_MS = 3_600;
export const AGENT_POINTER_BOX_DURATION_MS = 600;
export const AGENT_POINTER_RIPPLE_DURATION_MS = 550;
export const AGENT_POINTER_DBLCLICK_RIPPLE_DELAY_MS = 110;

export function getAgentPointerRippleDurationMs(action: AgentPointerAction): number {
  return action === 'dblclick'
    ? AGENT_POINTER_RIPPLE_DURATION_MS + AGENT_POINTER_DBLCLICK_RIPPLE_DELAY_MS
    : AGENT_POINTER_RIPPLE_DURATION_MS;
}

export const AGENT_POINTER_RIPPLE_ACTIONS: ReadonlySet<AgentPointerAction> = new Set([
  'click',
  'dblclick',
  'fill',
  'fill_secret',
  'select',
]);

export interface AgentPointerRippleState {
  readonly id: number;
  readonly action: AgentPointerAction;
  readonly x: number;
  readonly y: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly receivedAt: number;
}

export interface AgentPointerHighlightBoxState {
  readonly id: number;
  readonly action: AgentPointerAction;
  readonly box: AgentPointerBox;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly receivedAt: number;
}

export interface AgentPointerStateEntry {
  readonly nodeId: string;
  readonly sessionId: string;
  readonly pointer: AgentPointerPayload;
  readonly eventId: number;
  readonly receivedAt: number;
  readonly ripple: AgentPointerRippleState | null;
  readonly highlightBox: AgentPointerHighlightBoxState | null;
}

export function formatAgentPointerActionLabel(action: AgentPointerAction): string | null {
  switch (action) {
    case 'click':
      return 'Click';
    case 'dblclick':
      return 'Double Click';
    case 'fill':
      return 'Fill';
    case 'fill_secret':
      return '🔒 Fill Secret';
    case 'type':
      return 'Type';
    case 'select':
      return 'Select';
    case 'scroll':
      return 'Scroll';
    case 'hover':
      return 'Hover';
    case 'move':
    default:
      return null;
  }
}

export function upsertAgentPointerEntry(
  prev: AgentPointerStateEntry | undefined,
  nodeId: string,
  pointer: AgentPointerPayload,
  eventId: number,
  now: number,
): AgentPointerStateEntry {
  const sameTab = prev !== undefined && prev.pointer.tabId === pointer.tabId;

  let ripple: AgentPointerRippleState | null = null;
  if (AGENT_POINTER_RIPPLE_ACTIONS.has(pointer.action)) {
    ripple = {
      id: eventId,
      action: pointer.action,
      x: pointer.x,
      y: pointer.y,
      viewportWidth: pointer.viewportWidth,
      viewportHeight: pointer.viewportHeight,
      receivedAt: now,
    };
  } else if (
    sameTab &&
    prev.ripple &&
    now - prev.ripple.receivedAt < getAgentPointerRippleDurationMs(prev.ripple.action)
  ) {
    ripple = prev.ripple;
  }

  let highlightBox: AgentPointerHighlightBoxState | null = null;
  if (pointer.box) {
    highlightBox = {
      id: eventId,
      action: pointer.action,
      box: pointer.box,
      viewportWidth: pointer.viewportWidth,
      viewportHeight: pointer.viewportHeight,
      receivedAt: now,
    };
  } else if (
    sameTab &&
    prev.highlightBox &&
    now - prev.highlightBox.receivedAt < AGENT_POINTER_BOX_DURATION_MS
  ) {
    highlightBox = prev.highlightBox;
  }

  return {
    nodeId,
    sessionId: pointer.sessionId,
    pointer,
    eventId,
    receivedAt: now,
    ripple,
    highlightBox,
  };
}

export function isSessionEligibleForAgentPointer(
  snapshot: GlobalViewSnapshot,
  nodeId: string,
  pointer: AgentPointerPayload,
  acquiringTakeoverKey: string | null,
  hydrated = true,
): boolean {
  const key = makeTileKey(nodeId, pointer.sessionId);
  if (acquiringTakeoverKey === key) {
    return false;
  }
  if (
    snapshot.activeTakeover &&
    snapshot.activeTakeover.nodeId === nodeId &&
    snapshot.activeTakeover.sessionId === pointer.sessionId
  ) {
    return false;
  }

  // Only fail open before initial snapshot hydration; once hydrated, unknown/removed nodes are ineligible.
  if (!hydrated && snapshot.nodes.length === 0) {
    return true;
  }

  const node = snapshot.nodes.find((n) => n.nodeId === nodeId);
  if (!node || node.status !== 'online') {
    return false;
  }
  if (node.privacyMaskedSessions[pointer.sessionId]?.active === true) {
    return false;
  }

  const session = node.sessions.find((s) => s.sessionId === pointer.sessionId);
  if (!session) {
    return false;
  }
  if (
    session.state === 'closed' ||
    session.state === 'keeper_fill' ||
    session.state === 'human_control' ||
    session.state === 'paused'
  ) {
    return false;
  }
  if (session.activeTabId !== undefined && session.activeTabId !== pointer.tabId) {
    return false;
  }

  return true;
}

export function pruneAgentPointersForSnapshot(
  current: Readonly<Record<string, AgentPointerStateEntry>>,
  snapshot: GlobalViewSnapshot,
  acquiringTakeoverKey: string | null,
  hydrated = true,
): Record<string, AgentPointerStateEntry> {
  const keys = Object.keys(current);
  if (keys.length === 0) {
    return current as Record<string, AgentPointerStateEntry>;
  }

  let changed = false;
  const next: Record<string, AgentPointerStateEntry> = {};

  for (const key of keys) {
    const entry = current[key];
    if (!entry) {
      continue;
    }
    if (
      isSessionEligibleForAgentPointer(
        snapshot,
        entry.nodeId,
        entry.pointer,
        acquiringTakeoverKey,
        hydrated,
      )
    ) {
      next[key] = entry;
    } else {
      changed = true;
    }
  }

  return changed ? next : (current as Record<string, AgentPointerStateEntry>);
}

export function clearAgentPointersForEvent(
  current: Readonly<Record<string, AgentPointerStateEntry>>,
  nodeId: string,
  sessionId?: string,
): Record<string, AgentPointerStateEntry> {
  const keys = Object.keys(current);
  if (keys.length === 0) {
    return current as Record<string, AgentPointerStateEntry>;
  }

  if (sessionId !== undefined) {
    const targetKey = makeTileKey(nodeId, sessionId);
    if (!(targetKey in current)) {
      return current as Record<string, AgentPointerStateEntry>;
    }
    const next = { ...current };
    delete next[targetKey];
    return next;
  }

  let changed = false;
  const next: Record<string, AgentPointerStateEntry> = {};
  for (const key of keys) {
    const entry = current[key];
    if (entry && entry.nodeId !== nodeId) {
      next[key] = entry;
    } else {
      changed = true;
    }
  }
  return changed ? next : (current as Record<string, AgentPointerStateEntry>);
}
