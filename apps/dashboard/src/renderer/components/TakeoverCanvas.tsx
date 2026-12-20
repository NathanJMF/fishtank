import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  RemoteKeyEvent,
  RemoteMouseButton,
  RemoteMouseEvent,
  SessionSummary,
  TakeoverFileChooserOpenedPayload,
  TakeoverSelectOpenedPayload,
  Viewport,
} from '@fish/protocol';
import { makeTileKey, type DecodedFrameSize, type FrameBus } from '../frame-bus.js';
import type { AgentPointerStateEntry } from '../agent-pointer-state.js';
import { AgentCursorOverlay } from './AgentCursorOverlay.js';

export interface LetterboxMetrics {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly drawWidth: number;
  readonly drawHeight: number;
  readonly scale: number;
}

export interface TakeoverCanvasProps {
  nodeId: string;
  sessionId: string;
  mode?: 'watch' | 'takeover';
  privacyMasked?: boolean;
  viewport: Viewport;
  cursor: string;
  supportsTabs?: boolean;
  selectOpened: TakeoverSelectOpenedPayload | null;
  fileChooserOpened: TakeoverFileChooserOpenedPayload | null;
  agentPointer?: AgentPointerStateEntry | null;
  activeTabId?: string;
  sessionState?: SessionSummary['state'];
  showAgentCursor?: boolean;
  shellRef?: React.RefObject<HTMLDivElement | null>;
  releaseInputsRef?: React.MutableRefObject<(() => void) | null>;
  frameBus: FrameBus;
  onMouseInput: (event: Omit<RemoteMouseEvent, 'kind'>) => void;
  onKeyInput: (event: Omit<RemoteKeyEvent, 'kind'>) => void;
  onInsertText: (text: string) => void;
  onSelectChoose: (values: string[]) => void;
  onDismissSelect: () => void;
  onDismissFileChooser: () => void;
}

const MOD_ALT = 1;
const MOD_CTRL = 2;
const MOD_META = 4;
const MOD_SHIFT = 8;

const MOUSE_COALESCE_INTERVAL_MS = 16; // 60 Hz client-side coalescing
const ASPECT_DIVERGENCE_TOLERANCE = 0.01; // 1% relative aspect ratio tolerance

/**
 * Reconciles the declared binary header viewport against the actual decoded JPEG bitmap
 * dimensions. If the bitmap's aspect ratio diverges by more than 1% from the header viewport
 * (e.g., an older/clamped Windows Fish node sending a 1280x752 or 960x564 JPEG tagged 1280x800),
 * returns proportionally reconciled bounds that never exceed the header dimensions so `<canvas>`
 * renders without stretching and pointer clicks map 1:1 to visible pixels.
 */
export function reconcileEffectiveViewport(
  headerViewport: Viewport,
  decodedSize: DecodedFrameSize | null | undefined,
): Viewport {
  if (
    !decodedSize ||
    !Number.isFinite(headerViewport.width) ||
    !Number.isFinite(headerViewport.height) ||
    headerViewport.width <= 0 ||
    headerViewport.height <= 0 ||
    !Number.isFinite(decodedSize.width) ||
    !Number.isFinite(decodedSize.height) ||
    decodedSize.width <= 0 ||
    decodedSize.height <= 0
  ) {
    return headerViewport;
  }

  const headerW = headerViewport.width;
  const headerH = headerViewport.height;
  const decodedW = decodedSize.width;
  const decodedH = decodedSize.height;

  const headerAspect = headerW / headerH;
  const decodedAspect = decodedW / decodedH;
  const relDivergence = Math.abs(decodedAspect - headerAspect) / headerAspect;

  if (relDivergence <= ASPECT_DIVERGENCE_TOLERANCE) {
    return headerViewport;
  }

  if (decodedAspect > headerAspect) {
    return {
      width: headerW,
      height: Math.min(headerH, Math.max(1, Math.round(headerW * (decodedH / decodedW)))),
    };
  }

  return {
    width: Math.min(headerW, Math.max(1, Math.round(headerH * (decodedW / decodedH)))),
    height: headerH,
  };
}

/**
 * Computes letterboxed draw rect inside `containerW x containerH` preserving the exact
 * aspect ratio of the remote Fish viewport `viewportW x viewportH`.
 */
export function computeLetterboxMetrics(
  containerW: number,
  containerH: number,
  viewportW: number,
  viewportH: number,
): LetterboxMetrics {
  const safeContainerW = Math.max(1, containerW);
  const safeContainerH = Math.max(1, containerH);
  const safeViewportW = Math.max(1, viewportW);
  const safeViewportH = Math.max(1, viewportH);

  const scale = Math.min(safeContainerW / safeViewportW, safeContainerH / safeViewportH);
  const drawWidth = Math.max(1, safeViewportW * scale);
  const drawHeight = Math.max(1, safeViewportH * scale);
  const offsetX = (safeContainerW - drawWidth) / 2;
  const offsetY = (safeContainerH - drawHeight) / 2;

  return { offsetX, offsetY, drawWidth, drawHeight, scale };
}

/**
 * Maps DOM client coordinates `(clientX, clientY)` into clamped remote viewport coordinates
 * `[0, viewportW] x [0, viewportH]` accounting for letterboxing and HiDPI DPR.
 */
export function mapClientPointToRemoteViewport(
  clientX: number,
  clientY: number,
  containerRect: { left: number; top: number; width: number; height: number },
  viewport: Viewport,
): { x: number; y: number } {
  const metrics = computeLetterboxMetrics(
    containerRect.width,
    containerRect.height,
    viewport.width,
    viewport.height,
  );
  const localX = clientX - containerRect.left - metrics.offsetX;
  const localY = clientY - containerRect.top - metrics.offsetY;
  const rawX = localX / metrics.scale;
  const rawY = localY / metrics.scale;
  return {
    x: Math.max(0, Math.min(viewport.width, Math.round(rawX))),
    y: Math.max(0, Math.min(viewport.height, Math.round(rawY))),
  };
}

/**
 * Normalizes `WheelEvent.deltaMode` (PIXEL=0, LINE=1 * 40, PAGE=2 * 0.85 * viewportH).
 */
export function normalizeWheelDelta(
  deltaX: number,
  deltaY: number,
  deltaMode: number,
  viewportHeight: number,
): { deltaX: number; deltaY: number } {
  if (deltaMode === 1) {
    return { deltaX: deltaX * 40, deltaY: deltaY * 40 };
  }
  if (deltaMode === 2) {
    const pageScale = 0.85 * Math.max(1, viewportHeight);
    return { deltaX: deltaX * pageScale, deltaY: deltaY * pageScale };
  }
  return { deltaX, deltaY };
}

function getModifiersBitmask(e: {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}): number {
  let mask = 0;
  if (e.altKey) mask |= MOD_ALT;
  if (e.ctrlKey) mask |= MOD_CTRL;
  if (e.metaKey) mask |= MOD_META;
  if (e.shiftKey) mask |= MOD_SHIFT;
  return mask;
}

function mapDomMouseButton(button: number): RemoteMouseButton {
  switch (button) {
    case 0:
      return 'left';
    case 1:
      return 'middle';
    case 2:
      return 'right';
    case 3:
      return 'back';
    case 4:
      return 'forward';
    default:
      return 'none';
  }
}

function mapRemoteCursorToCss(remoteCursor: string): string {
  const normalized = remoteCursor.trim().toLowerCase();
  const supported = new Set([
    'default',
    'pointer',
    'text',
    'crosshair',
    'move',
    'grab',
    'grabbing',
    'not-allowed',
    'wait',
    'progress',
    'help',
    'zoom-in',
    'zoom-out',
    'ew-resize',
    'ns-resize',
    'nesw-resize',
    'nwse-resize',
    'col-resize',
    'row-resize',
    'none',
  ]);
  if (supported.has(normalized)) {
    return normalized;
  }
  if (normalized === 'hand') return 'pointer';
  if (normalized === 'ibeam') return 'text';
  return 'default';
}

interface HeldKeyRecord {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  location: number;
}

export const TakeoverCanvas: React.FC<TakeoverCanvasProps> = ({
  nodeId,
  sessionId,
  mode = 'takeover',
  privacyMasked = false,
  viewport,
  cursor,
  supportsTabs = false,
  selectOpened,
  fileChooserOpened,
  agentPointer = null,
  activeTabId,
  sessionState,
  showAgentCursor = true,
  shellRef: externalShellRef,
  releaseInputsRef,
  frameBus,
  onMouseInput,
  onKeyInput,
  onInsertText,
  onSelectChoose,
  onDismissSelect,
  onDismissFileChooser,
}) => {
  const isWatchMode = mode === 'watch';
  const localShellRef = useRef<HTMLDivElement | null>(null);
  const shellRef = externalShellRef ?? localShellRef;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [containerSize, setContainerSize] = useState<{ width: number; height: number }>({
    width: viewport.width,
    height: viewport.height,
  });
  const [frameViewport, setFrameViewport] = useState<Viewport>(() => ({
    width: viewport.width,
    height: viewport.height,
  }));
  const [decodedFrameSize, setDecodedFrameSize] = useState<DecodedFrameSize | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const [multiSelectedValues, setMultiSelectedValues] = useState<string[]>([]);

  const hasLiveFrameViewportRef = useRef<boolean>(false);
  const hasPaintedFrameRef = useRef<boolean>(false);
  const viewportPropRef = useRef<Viewport>({ width: viewport.width, height: viewport.height });
  viewportPropRef.current = { width: viewport.width, height: viewport.height };
  const prevPropViewportRef = useRef<{ width: number; height: number }>({
    width: viewport.width,
    height: viewport.height,
  });

  const heldKeysRef = useRef<Map<string, HeldKeyRecord>>(new Map());
  const suppressedKeysRef = useRef<Set<string>>(new Set());
  const heldButtonsRef = useRef<Set<RemoteMouseButton>>(new Set());
  const lastRemotePointRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const isComposingRef = useRef<boolean>(false);

  // 60 Hz coalescing buffers for continuous mouseMoved & mouseWheel events.
  const pendingMoveRef = useRef<Omit<RemoteMouseEvent, 'kind'> | null>(null);
  const pendingWheelRef = useRef<Omit<RemoteMouseEvent, 'kind'> | null>(null);
  const coalesceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onMouseInputRef = useRef(onMouseInput);
  const onKeyInputRef = useRef(onKeyInput);
  const onInsertTextRef = useRef(onInsertText);
  const onSelectChooseRef = useRef(onSelectChoose);
  const isWatchModeRef = useRef(isWatchMode);

  const tileKey = makeTileKey(nodeId, sessionId);

  // Depend strictly on primitive viewport dimensions (never cloned IPC object references) and
  // avoid clobbering live frame dimensions on routine stateChange updates or Hand Back to Watch.
  useEffect(() => {
    const prevProp = prevPropViewportRef.current;
    const propChanged = prevProp.width !== viewport.width || prevProp.height !== viewport.height;
    prevPropViewportRef.current = { width: viewport.width, height: viewport.height };

    if (!hasLiveFrameViewportRef.current || (propChanged && !isWatchMode)) {
      setFrameViewport((prev) =>
        prev.width === viewport.width && prev.height === viewport.height
          ? prev
          : { width: viewport.width, height: viewport.height },
      );
    }
  }, [viewport.width, viewport.height, isWatchMode]);

  useEffect(() => {
    if (selectOpened) {
      setMultiSelectedValues([...selectOpened.selectedValues]);
    }
  }, [selectOpened]);

  // Measure padding-box container size for exact letterboxing (excluding the 1px shell border).
  useEffect(() => {
    const el = shellRef.current;
    if (!el) {
      return;
    }

    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      const width = el.clientWidth > 0 ? el.clientWidth : rect.width;
      const height = el.clientHeight > 0 ? el.clientHeight : rect.height;
      if (width > 0 && height > 0) {
        setContainerSize((prev) =>
          prev.width === width && prev.height === height ? prev : { width, height },
        );
      }
    };

    updateSize();

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(updateSize);
      observer.observe(el);
      return () => observer.disconnect();
    }

    window.addEventListener('resize', updateSize);
    return () => window.removeEventListener('resize', updateSize);
  }, [shellRef]);

  // Bind imperative takeover/watch canvas to FrameBus (FrameBus exclusively owns canvas.width/height).
  useEffect(() => {
    hasLiveFrameViewportRef.current = false;
    setHasFrame(false);
    setDecodedFrameSize(null);
    const seed = viewportPropRef.current;
    setFrameViewport((prev) =>
      prev.width === seed.width && prev.height === seed.height
        ? prev
        : { width: seed.width, height: seed.height },
    );

    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }

    // Clear previous session's pixels on session switch without mutating canvas backing dimensions.
    if (hasPaintedFrameRef.current && canvas.width > 0 && canvas.height > 0) {
      const ctx = canvas.getContext('2d');
      ctx?.clearRect?.(0, 0, canvas.width, canvas.height);
    }
    hasPaintedFrameRef.current = false;

    return frameBus.subscribe(tileKey, {
      canvas,
      onFrameRendered: (frame, decodedSize) => {
        hasPaintedFrameRef.current = true;
        setHasFrame(true);
        if (decodedSize.width > 0 && decodedSize.height > 0) {
          setDecodedFrameSize((prev) =>
            prev && prev.width === decodedSize.width && prev.height === decodedSize.height
              ? prev
              : { width: decodedSize.width, height: decodedSize.height },
          );
        }
        if (frame.width > 0 && frame.height > 0) {
          hasLiveFrameViewportRef.current = true;
          setFrameViewport((prev) =>
            prev.width === frame.width && prev.height === frame.height
              ? prev
              : { width: frame.width, height: frame.height },
          );
        }
      },
    });
  }, [frameBus, tileKey]);

  // Clear cached frame immediately when entering privacy shield.
  useEffect(() => {
    if (privacyMasked) {
      hasLiveFrameViewportRef.current = false;
      setHasFrame(false);
      setDecodedFrameSize(null);
      frameBus.clearSession(tileKey);
    }
  }, [frameBus, privacyMasked, tileKey]);

  // Focus shell on mount / entering takeover mode so keyboard and paste work immediately.
  useEffect(() => {
    if (!isWatchMode) {
      shellRef.current?.focus();
    }
  }, [tileKey, isWatchMode, shellRef]);

  const flushContinuousEvents = useCallback(() => {
    if (coalesceTimerRef.current !== null) {
      clearTimeout(coalesceTimerRef.current);
      coalesceTimerRef.current = null;
    }
    if (isWatchModeRef.current) {
      pendingMoveRef.current = null;
      pendingWheelRef.current = null;
      return;
    }
    const move = pendingMoveRef.current;
    if (move) {
      pendingMoveRef.current = null;
      onMouseInputRef.current(move);
    }
    const wheel = pendingWheelRef.current;
    if (wheel) {
      pendingWheelRef.current = null;
      onMouseInputRef.current(wheel);
    }
  }, []);

  const scheduleContinuousFlush = useCallback(() => {
    if (isWatchModeRef.current || coalesceTimerRef.current !== null) {
      return;
    }
    coalesceTimerRef.current = setTimeout(() => {
      coalesceTimerRef.current = null;
      flushContinuousEvents();
    }, MOUSE_COALESCE_INTERVAL_MS);
  }, [flushContinuousEvents]);

  const releaseAllHeldInputs = useCallback(() => {
    flushContinuousEvents();

    if (isWatchModeRef.current) {
      heldButtonsRef.current.clear();
      heldKeysRef.current.clear();
      suppressedKeysRef.current.clear();
      isComposingRef.current = false;
      return;
    }

    const pt = lastRemotePointRef.current;
    for (const button of heldButtonsRef.current) {
      onMouseInputRef.current({
        action: 'mouseReleased',
        x: pt.x,
        y: pt.y,
        button,
        buttons: 0,
        clickCount: 1,
        modifiers: 0,
      });
    }
    heldButtonsRef.current.clear();

    for (const rec of heldKeysRef.current.values()) {
      onKeyInputRef.current({
        action: 'keyUp',
        key: rec.key,
        code: rec.code,
        windowsVirtualKeyCode: rec.windowsVirtualKeyCode,
        location: rec.location,
        isKeypad: rec.location === 3,
        modifiers: 0,
      });
    }
    heldKeysRef.current.clear();
    suppressedKeysRef.current.clear();
    isComposingRef.current = false;
  }, [flushContinuousEvents]);

  const releaseAllHeldInputsRef = useRef(releaseAllHeldInputs);
  releaseAllHeldInputsRef.current = releaseAllHeldInputs;

  // Expose synchronous held-input release on commit (like useImperativeHandle) so App can
  // flush mouseReleased/keyUp while the takeover lease is still active.
  useLayoutEffect(() => {
    if (!releaseInputsRef) {
      return;
    }
    releaseInputsRef.current = () => {
      releaseAllHeldInputsRef.current();
    };
    return () => {
      releaseInputsRef.current = null;
    };
  }, [releaseInputsRef]);

  // Release held buttons/keys ONLY on real unmount, session switch (tileKey), or mode switch
  // (e.g. In Control -> Watch) — never on routine App re-renders. Because React runs all
  // previous-render effect cleanups before any next-render effect setups, the ref-sync effect
  // below preserves the prior session's callbacks & mode for this cleanup.
  useEffect(() => {
    if (isWatchMode) {
      if (coalesceTimerRef.current !== null) {
        clearTimeout(coalesceTimerRef.current);
        coalesceTimerRef.current = null;
      }
      pendingMoveRef.current = null;
      pendingWheelRef.current = null;
      heldButtonsRef.current.clear();
      heldKeysRef.current.clear();
      suppressedKeysRef.current.clear();
      isComposingRef.current = false;
    }
    return () => {
      if (coalesceTimerRef.current !== null) {
        clearTimeout(coalesceTimerRef.current);
        coalesceTimerRef.current = null;
      }
      releaseAllHeldInputsRef.current();
    };
  }, [tileKey, isWatchMode]);

  // Sync callback and mode refs after commit cleanups so cleanup targets the prior session.
  useEffect(() => {
    onMouseInputRef.current = onMouseInput;
    onKeyInputRef.current = onKeyInput;
    onInsertTextRef.current = onInsertText;
    onSelectChooseRef.current = onSelectChoose;
    isWatchModeRef.current = isWatchMode;
  });

  const effectiveViewport = useMemo(
    () => reconcileEffectiveViewport(frameViewport, decodedFrameSize),
    [frameViewport, decodedFrameSize],
  );

  const letterbox = useMemo(
    () =>
      computeLetterboxMetrics(
        containerSize.width,
        containerSize.height,
        effectiveViewport.width,
        effectiveViewport.height,
      ),
    [
      containerSize.width,
      containerSize.height,
      effectiveViewport.width,
      effectiveViewport.height,
    ],
  );

  const mapPointer = useCallback(
    (clientX: number, clientY: number) => {
      const canvas = canvasRef.current;
      const canvasRect = canvas?.getBoundingClientRect();
      if (canvasRect && canvasRect.width > 0 && canvasRect.height > 0) {
        const pt = mapClientPointToRemoteViewport(
          clientX,
          clientY,
          canvasRect,
          effectiveViewport,
        );
        lastRemotePointRef.current = pt;
        return pt;
      }

      const el = shellRef.current;
      const shellRect = el?.getBoundingClientRect();
      const rect =
        shellRect && shellRect.width > 0 && shellRect.height > 0
          ? {
              left: shellRect.left + (el?.clientLeft ?? 0),
              top: shellRect.top + (el?.clientTop ?? 0),
              width: el && el.clientWidth > 0 ? el.clientWidth : shellRect.width,
              height: el && el.clientHeight > 0 ? el.clientHeight : shellRect.height,
            }
          : { left: 0, top: 0, width: containerSize.width, height: containerSize.height };
      const pt = mapClientPointToRemoteViewport(clientX, clientY, rect, effectiveViewport);
      lastRemotePointRef.current = pt;
      return pt;
    },
    [containerSize.width, containerSize.height, effectiveViewport, shellRef],
  );

  const mapPointerRef = useRef(mapPointer);
  mapPointerRef.current = mapPointer;
  const effectiveViewportRef = useRef(effectiveViewport);
  effectiveViewportRef.current = effectiveViewport;

  // Attach a non-passive wheel listener so e.preventDefault() works without Chromium warnings.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }

    const onNativeWheel = (e: WheelEvent) => {
      if (isWatchModeRef.current) {
        return;
      }
      e.preventDefault();
      const pt = mapPointerRef.current(e.clientX, e.clientY);
      const norm = normalizeWheelDelta(
        e.deltaX,
        e.deltaY,
        e.deltaMode,
        effectiveViewportRef.current.height,
      );
      const existing = pendingWheelRef.current;

      pendingWheelRef.current = {
        action: 'mouseWheel',
        x: pt.x,
        y: pt.y,
        deltaX: (existing?.deltaX ?? 0) + norm.deltaX,
        deltaY: (existing?.deltaY ?? 0) + norm.deltaY,
        modifiers: getModifiersBitmask(e),
      };
      scheduleContinuousFlush();
    };

    canvas.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => {
      canvas.removeEventListener('wheel', onNativeWheel);
    };
  }, [scheduleContinuousFlush]);

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (isWatchMode) {
      return;
    }
    e.preventDefault();
    shellRef.current?.focus();
    flushContinuousEvents();

    const pt = mapPointer(e.clientX, e.clientY);
    const button = mapDomMouseButton(e.button);
    if (button !== 'none') {
      heldButtonsRef.current.add(button);
    }

    onMouseInput({
      action: 'mousePressed',
      x: pt.x,
      y: pt.y,
      button,
      buttons: e.buttons,
      clickCount: Math.max(1, e.detail || 1),
      modifiers: getModifiersBitmask(e),
    });
  };

  const handleMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (isWatchMode) {
      return;
    }
    e.preventDefault();
    flushContinuousEvents();

    const pt = mapPointer(e.clientX, e.clientY);
    const button = mapDomMouseButton(e.button);
    heldButtonsRef.current.delete(button);

    onMouseInput({
      action: 'mouseReleased',
      x: pt.x,
      y: pt.y,
      button,
      buttons: e.buttons,
      clickCount: Math.max(1, e.detail || 1),
      modifiers: getModifiersBitmask(e),
    });
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (isWatchMode) {
      return;
    }
    const pt = mapPointer(e.clientX, e.clientY);
    pendingMoveRef.current = {
      action: 'mouseMoved',
      x: pt.x,
      y: pt.y,
      buttons: e.buttons,
      modifiers: getModifiersBitmask(e),
    };
    scheduleContinuousFlush();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isWatchMode) {
      return;
    }
    if (selectOpened && e.key === 'Escape') {
      e.preventDefault();
      onDismissSelect();
      return;
    }

    // Block headless-unsafe OS dialog shortcuts locally (Ctrl/Cmd + S / P / O) and local F11 fullscreen.
    const lowerKey = e.key.toLowerCase();
    const keyId = e.code || e.key;
    if (e.key === 'F11') {
      e.preventDefault();
      suppressedKeysRef.current.add(keyId);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (lowerKey === 's' || lowerKey === 'p' || lowerKey === 'o')) {
      e.preventDefault();
      suppressedKeysRef.current.add(keyId);
      return;
    }

    // Suppress multi-tab shortcuts from being forwarded to the remote page when tabs.v1 is enabled.
    if (
      supportsTabs &&
      (((e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        (lowerKey === 't' || lowerKey === 'w')) ||
        (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab'))
    ) {
      e.preventDefault();
      suppressedKeysRef.current.add(keyId);
      return;
    }

    // Allow native paste event to fire for Ctrl+V / Cmd+V so handlePaste intercepts cleanly.
    if ((e.ctrlKey || e.metaKey) && lowerKey === 'v') {
      return;
    }

    if (isComposingRef.current || e.nativeEvent.isComposing) {
      return;
    }

    e.preventDefault();

    const modifiers = getModifiersBitmask(e);
    const suppressText = e.ctrlKey || e.altKey || e.metaKey;
    const printableText = !suppressText && e.key.length === 1 ? e.key : undefined;
    const vk = e.keyCode || e.which || 0;

    heldKeysRef.current.set(keyId, {
      key: e.key,
      code: keyId,
      windowsVirtualKeyCode: vk,
      location: e.location,
    });

    onKeyInput({
      action: 'keyDown',
      key: e.key,
      code: keyId,
      ...(printableText !== undefined ? { text: printableText } : {}),
      windowsVirtualKeyCode: vk,
      location: e.location,
      isKeypad: e.location === 3,
      autoRepeat: e.repeat,
      modifiers,
    });
  };

  const handleKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isWatchMode) {
      return;
    }
    if (isComposingRef.current || e.nativeEvent.isComposing) {
      return;
    }

    const keyId = e.code || e.key;
    const lowerKey = e.key.toLowerCase();
    if (suppressedKeysRef.current.delete(keyId)) {
      e.preventDefault();
      return;
    }

    // Also suppress orphan keyUp for local F11 or tab shortcut keys whose keyDown was intercepted at window capture.
    if (
      !heldKeysRef.current.has(keyId) &&
      (e.key === 'F11' ||
        (supportsTabs && (lowerKey === 't' || lowerKey === 'w' || e.key === 'Tab')))
    ) {
      e.preventDefault();
      return;
    }

    e.preventDefault();
    const vk = e.keyCode || e.which || 0;
    heldKeysRef.current.delete(keyId);

    onKeyInput({
      action: 'keyUp',
      key: e.key,
      code: keyId,
      windowsVirtualKeyCode: vk,
      location: e.location,
      isKeypad: e.location === 3,
      modifiers: getModifiersBitmask(e),
    });
  };

  const handleCompositionStart = () => {
    if (isWatchMode) {
      return;
    }
    isComposingRef.current = true;
  };

  const handleCompositionEnd = (e: React.CompositionEvent<HTMLDivElement>) => {
    if (isWatchMode) {
      return;
    }
    isComposingRef.current = false;
    if (e.data && e.data.length > 0) {
      onInsertTextRef.current(e.data);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (isWatchMode) {
      return;
    }
    e.preventDefault();
    const text = e.clipboardData?.getData('text/plain');
    if (text && text.length > 0) {
      onInsertTextRef.current(text);
    }
  };

  // Compute exact letterboxed CSS coordinates for local HTML <select> popover.
  const selectPopoverStyle = useMemo<React.CSSProperties | undefined>(() => {
    if (!selectOpened) {
      return undefined;
    }
    const left = Math.max(8, Math.round(letterbox.offsetX + selectOpened.rect.x * letterbox.scale));
    const top = Math.max(
      8,
      Math.round(
        letterbox.offsetY +
          (selectOpened.rect.y + selectOpened.rect.height) * letterbox.scale +
          4,
      ),
    );
    const width = Math.max(180, Math.round(selectOpened.rect.width * letterbox.scale));
    return { left, top, width };
  }, [selectOpened, letterbox]);

  return (
    <div
      ref={shellRef}
      className={`ft-takeover-canvas-shell ${isWatchMode ? 'is-watch-mode' : 'is-takeover-mode'}`}
      tabIndex={isWatchMode ? -1 : 0}
      role={isWatchMode ? 'region' : 'application'}
      aria-readonly={isWatchMode ? 'true' : undefined}
      aria-label={
        isWatchMode
          ? `Read-only live watch canvas for ${sessionId}`
          : `Interactive remote takeover canvas for ${sessionId}`
      }
      data-testid="takeover-canvas-shell"
      data-mode={mode}
      style={{ cursor: isWatchMode ? 'default' : mapRemoteCursorToCss(cursor) }}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onCompositionStart={handleCompositionStart}
      onCompositionEnd={handleCompositionEnd}
      onPaste={handlePaste}
      onBlur={releaseAllHeldInputs}
      onContextMenu={(e) => e.preventDefault()}
    >
      <canvas
        ref={canvasRef}
        className="ft-takeover-canvas"
        data-testid="takeover-canvas"
        style={{
          left: `${letterbox.offsetX}px`,
          top: `${letterbox.offsetY}px`,
          width: `${letterbox.drawWidth}px`,
          height: `${letterbox.drawHeight}px`,
        }}
        onMouseDown={handleMouseDown}
        onMouseUp={handleMouseUp}
        onMouseMove={handleMouseMove}
      />

      <AgentCursorOverlay
        key={`${nodeId}:${sessionId}:${activeTabId ?? ''}`}
        entry={agentPointer}
        variant="watch"
        containerWidth={containerSize.width}
        containerHeight={containerSize.height}
        contentWidth={hasFrame ? effectiveViewport.width : undefined}
        contentHeight={hasFrame ? effectiveViewport.height : undefined}
        activeTabId={activeTabId}
        hidden={
          !isWatchMode ||
          !showAgentCursor ||
          sessionState === 'paused' ||
          sessionState === 'closed'
        }
        privacyMasked={privacyMasked || sessionState === 'keeper_fill'}
        humanControl={!isWatchMode || sessionState === 'human_control'}
        testIdPrefix="watch-agent-cursor"
      />

      {!hasFrame && !privacyMasked && (
        <div className="ft-pane-placeholder" data-testid="focused-awaiting-frame">
          <span>Awaiting live frame…</span>
        </div>
      )}

      {privacyMasked && (
        <div className="ft-privacy-veil" data-testid="focused-privacy-shield">
          <div className="ft-privacy-icon-ring" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
              <rect
                x="5"
                y="11"
                width="14"
                height="10"
                rx="2.5"
                stroke="currentColor"
                strokeWidth="1.6"
              />
              <path
                d="M8 11V7.5C8 5.29 9.79 3.5 12 3.5C14.21 3.5 16 5.29 16 7.5V11"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
          </div>
          <div className="ft-privacy-title">Private Sign-In · Keeper</div>
          <div className="ft-privacy-sub">Keeper is filling credentials securely</div>
        </div>
      )}

      {!isWatchMode && selectOpened && selectPopoverStyle && (
        <div
          className="ft-select-popover"
          style={selectPopoverStyle}
          data-testid="takeover-select-popover"
          onKeyDown={(e) => e.stopPropagation()}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)' }}>
              {selectOpened.multiple ? 'Select Options' : 'Select Option'}
            </span>
            <button
              type="button"
              className="ft-btn ft-btn-sm ft-btn-ghost"
              aria-label="Close select popover"
              onClick={onDismissSelect}
            >
              ✕
            </button>
          </div>

          <select
            aria-label="Remote select options"
            data-testid="takeover-select-control"
            multiple={selectOpened.multiple}
            size={Math.min(8, Math.max(3, selectOpened.options.length))}
            value={selectOpened.multiple ? multiSelectedValues : (multiSelectedValues[0] ?? '')}
            onChange={(e) => {
              const selected = Array.from(e.target.selectedOptions).map((opt) => opt.value);
              setMultiSelectedValues(selected);
              if (!selectOpened.multiple) {
                onSelectChooseRef.current(selected);
              }
            }}
          >
            {selectOpened.options.map((opt) => (
              <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                {opt.group ? `${opt.group} — ${opt.label}` : opt.label}
              </option>
            ))}
          </select>

          {selectOpened.multiple && (
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px' }}>
              <button type="button" className="ft-btn ft-btn-sm" onClick={onDismissSelect}>
                Cancel
              </button>
              <button
                type="button"
                className="ft-btn ft-btn-sm ft-btn-primary"
                data-testid="takeover-select-apply"
                onClick={() => onSelectChooseRef.current(multiSelectedValues)}
              >
                Apply
              </button>
            </div>
          )}
        </div>
      )}

      {!isWatchMode && fileChooserOpened && (
        <div
          className="ft-toast-banner"
          role="status"
          data-testid="takeover-file-chooser-banner"
        >
          <span>
            Headless file chooser intercepted ({fileChooserOpened.mode}). Use agent{' '}
            <code>browser_upload_file</code> for headless file uploads.
          </span>
          <button
            type="button"
            className="ft-btn ft-btn-sm ft-btn-ghost"
            onClick={onDismissFileChooser}
          >
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
};
