import React, { useEffect, useMemo, useState } from 'react';
import type { AgentPointerBox, AgentPointerPayload } from '@fish/protocol';
import {
  AGENT_POINTER_BOX_DURATION_MS,
  AGENT_POINTER_FADE_MS,
  formatAgentPointerActionLabel,
  getAgentPointerRippleDurationMs,
  type AgentPointerStateEntry,
} from '../agent-pointer-state.js';

export interface ContainedRect {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly width: number;
  readonly height: number;
}

export interface OverlayBoxRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface MappedAgentPointerGeometry {
  readonly contentRect: ContainedRect;
  readonly cursorX: number;
  readonly cursorY: number;
  readonly box: OverlayBoxRect | null;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  if (value <= 0) {
    return 0;
  }
  if (value >= 1) {
    return 1;
  }
  return value;
}

/**
 * Computes the exact rendered image rect inside an `object-fit: contain` container
 * of size `containerWidth x containerHeight` for content of aspect ratio `contentWidth x contentHeight`.
 */
export function computeContainedRect(
  containerWidth: number,
  containerHeight: number,
  contentWidth: number,
  contentHeight: number,
): ContainedRect {
  if (
    !Number.isFinite(containerWidth) ||
    !Number.isFinite(containerHeight) ||
    !Number.isFinite(contentWidth) ||
    !Number.isFinite(contentHeight) ||
    containerWidth <= 0 ||
    containerHeight <= 0 ||
    contentWidth <= 0 ||
    contentHeight <= 0
  ) {
    return { offsetX: 0, offsetY: 0, width: 0, height: 0 };
  }

  const scale = Math.min(containerWidth / contentWidth, containerHeight / contentHeight);
  const width = contentWidth * scale;
  const height = contentHeight * scale;
  const offsetX = (containerWidth - width) / 2;
  const offsetY = (containerHeight - height) / 2;

  return { offsetX, offsetY, width, height };
}

/**
 * Maps a single viewport point `(x, y)` in `[0, viewportWidth] x [0, viewportHeight]`
 * onto the exact pixel position inside `contentRect`.
 */
export function mapViewportPointToRect(
  x: number,
  y: number,
  viewportWidth: number,
  viewportHeight: number,
  contentRect: ContainedRect,
): { x: number; y: number } | null {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    viewportWidth <= 0 ||
    viewportHeight <= 0 ||
    contentRect.width <= 0 ||
    contentRect.height <= 0
  ) {
    return null;
  }

  const nx = clamp01(x / viewportWidth);
  const ny = clamp01(y / viewportHeight);
  return {
    x: contentRect.offsetX + nx * contentRect.width,
    y: contentRect.offsetY + ny * contentRect.height,
  };
}

/**
 * Maps a clipped element bounding box from remote viewport coordinates onto `contentRect`.
 */
export function mapViewportBoxToRect(
  box: AgentPointerBox,
  viewportWidth: number,
  viewportHeight: number,
  contentRect: ContainedRect,
): OverlayBoxRect | null {
  if (
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    viewportWidth <= 0 ||
    viewportHeight <= 0 ||
    contentRect.width <= 0 ||
    contentRect.height <= 0 ||
    !Number.isFinite(box.x) ||
    !Number.isFinite(box.y) ||
    !Number.isFinite(box.width) ||
    !Number.isFinite(box.height) ||
    box.width <= 0 ||
    box.height <= 0
  ) {
    return null;
  }

  const x1 = clamp01(box.x / viewportWidth);
  const y1 = clamp01(box.y / viewportHeight);
  const x2 = clamp01((box.x + box.width) / viewportWidth);
  const y2 = clamp01((box.y + box.height) / viewportHeight);

  const width = (x2 - x1) * contentRect.width;
  const height = (y2 - y1) * contentRect.height;
  if (width <= 0 || height <= 0) {
    return null;
  }

  return {
    left: contentRect.offsetX + x1 * contentRect.width,
    top: contentRect.offsetY + y1 * contentRect.height,
    width,
    height,
  };
}

/**
 * Maps an `AgentPointerPayload` into exact pixel coordinates inside a container
 * rendering an `object-contain` canvas/image of size `contentWidth x contentHeight`.
 */
export function mapAgentPointerToOverlay(
  pointer: AgentPointerPayload,
  containerWidth: number,
  containerHeight: number,
  contentWidth?: number,
  contentHeight?: number,
): MappedAgentPointerGeometry | null {
  if (
    !Number.isFinite(pointer.viewportWidth) ||
    !Number.isFinite(pointer.viewportHeight) ||
    pointer.viewportWidth <= 0 ||
    pointer.viewportHeight <= 0
  ) {
    return null;
  }

  const effectiveContentW =
    contentWidth !== undefined && Number.isFinite(contentWidth) && contentWidth > 0
      ? contentWidth
      : pointer.viewportWidth;
  const effectiveContentH =
    contentHeight !== undefined && Number.isFinite(contentHeight) && contentHeight > 0
      ? contentHeight
      : pointer.viewportHeight;

  const contentRect = computeContainedRect(
    containerWidth,
    containerHeight,
    effectiveContentW,
    effectiveContentH,
  );
  if (contentRect.width <= 0 || contentRect.height <= 0) {
    return null;
  }

  const point = mapViewportPointToRect(
    pointer.x,
    pointer.y,
    pointer.viewportWidth,
    pointer.viewportHeight,
    contentRect,
  );
  if (!point) {
    return null;
  }

  const box = pointer.box
    ? mapViewportBoxToRect(
        pointer.box,
        pointer.viewportWidth,
        pointer.viewportHeight,
        contentRect,
      )
    : null;

  return {
    contentRect,
    cursorX: point.x,
    cursorY: point.y,
    box,
  };
}

export interface AgentCursorOverlayProps {
  readonly entry: AgentPointerStateEntry | null | undefined;
  readonly variant: 'watch' | 'tile';
  readonly containerWidth: number;
  readonly containerHeight: number;
  readonly contentWidth?: number;
  readonly contentHeight?: number;
  readonly activeTabId?: string;
  readonly hidden?: boolean;
  readonly privacyMasked?: boolean;
  readonly humanControl?: boolean;
  readonly testIdPrefix?: string;
}

export const AgentCursorOverlay: React.FC<AgentCursorOverlayProps> = ({
  entry,
  variant,
  containerWidth,
  containerHeight,
  contentWidth,
  contentHeight,
  activeTabId,
  hidden = false,
  privacyMasked = false,
  humanControl = false,
  testIdPrefix = 'agent-cursor',
}) => {
  const [clockMs, setClockMs] = useState<number>(() => Date.now());

  const isSuppressed =
    !entry ||
    hidden ||
    privacyMasked ||
    humanControl ||
    (activeTabId !== undefined && activeTabId !== entry.pointer.tabId);

  // Schedule single-shot timers for all active visual deadlines (ripple end, box fade, idle fade)
  // up front so timers never chain-lag across main-thread stalls or fast-forwarded clocks.
  useEffect(() => {
    if (isSuppressed || !entry) {
      return;
    }

    const now = Date.now();
    // Always advance clockMs on mount / unsuppress / entry change so previously expired ripples/boxes never replay.
    setClockMs((prev) => (now > prev ? now : prev));

    const deadlines = new Set<number>();

    const fadeAt = entry.receivedAt + AGENT_POINTER_FADE_MS;
    if (fadeAt > now) {
      deadlines.add(fadeAt);
    }

    if (entry.ripple) {
      const rippleEnd =
        entry.ripple.receivedAt + getAgentPointerRippleDurationMs(entry.ripple.action);
      if (rippleEnd > now) {
        deadlines.add(rippleEnd);
      }
    }

    if (variant === 'watch' && entry.highlightBox) {
      const boxEnd = entry.highlightBox.receivedAt + AGENT_POINTER_BOX_DURATION_MS;
      if (boxEnd > now) {
        deadlines.add(boxEnd);
      }
    }

    if (deadlines.size === 0) {
      return;
    }

    const timers = [...deadlines].map((at) =>
      setTimeout(() => {
        setClockMs((prev) => Math.max(prev, Date.now(), at));
      }, Math.max(0, at - now)),
    );

    return () => {
      for (const timer of timers) {
        clearTimeout(timer);
      }
    };
  }, [isSuppressed, entry, variant]);

  const geometry = useMemo(() => {
    if (isSuppressed || !entry) {
      return null;
    }
    return mapAgentPointerToOverlay(
      entry.pointer,
      containerWidth,
      containerHeight,
      contentWidth,
      contentHeight,
    );
  }, [isSuppressed, entry, containerWidth, containerHeight, contentWidth, contentHeight]);

  if (isSuppressed || !entry || !geometry) {
    return null;
  }

  const effectiveNow = Math.max(clockMs, entry.receivedAt);
  const isFading = effectiveNow - entry.receivedAt >= AGENT_POINTER_FADE_MS;

  const showRipple =
    entry.ripple !== null &&
    effectiveNow - entry.ripple.receivedAt < getAgentPointerRippleDurationMs(entry.ripple.action);
  const mappedRipple =
    showRipple && entry.ripple
      ? mapViewportPointToRect(
          entry.ripple.x,
          entry.ripple.y,
          entry.ripple.viewportWidth,
          entry.ripple.viewportHeight,
          geometry.contentRect,
        )
      : null;

  const showBox =
    variant === 'watch' &&
    entry.highlightBox !== null &&
    effectiveNow - entry.highlightBox.receivedAt < AGENT_POINTER_BOX_DURATION_MS;
  const mappedBox =
    showBox && entry.highlightBox
      ? mapViewportBoxToRect(
          entry.highlightBox.box,
          entry.highlightBox.viewportWidth,
          entry.highlightBox.viewportHeight,
          geometry.contentRect,
        )
      : null;

  const actionLabel =
    variant === 'watch' ? formatAgentPointerActionLabel(entry.pointer.action) : null;
  const isSecretAction = entry.pointer.action === 'fill_secret';

  const rectRight = geometry.contentRect.offsetX + geometry.contentRect.width;
  const rectBottom = geometry.contentRect.offsetY + geometry.contentRect.height;
  const flipPillX = geometry.cursorX > rectRight - 130;
  const flipPillY = geometry.cursorY > rectBottom - 44;

  const svgSize = variant === 'watch' ? 24 : 18;

  return (
    <div
      className={`ft-agent-cursor-overlay is-${variant}${isFading ? ' is-fading' : ''}`}
      data-testid={testIdPrefix}
      data-action={entry.pointer.action}
      data-event-id={String(entry.eventId)}
      data-fading={isFading ? 'true' : 'false'}
      aria-hidden="true"
    >
      {mappedBox && entry.highlightBox && (
        <div
          key={`box-${entry.highlightBox.id}`}
          className={`ft-agent-cursor-box${entry.highlightBox.action === 'fill_secret' ? ' is-secret' : ''}`}
          data-testid={`${testIdPrefix}-box`}
          data-box-id={String(entry.highlightBox.id)}
          style={{
            left: `${mappedBox.left}px`,
            top: `${mappedBox.top}px`,
            width: `${mappedBox.width}px`,
            height: `${mappedBox.height}px`,
          }}
        />
      )}

      {mappedRipple && entry.ripple && (
        <div
          key={`ripple-${entry.ripple.id}`}
          className={`ft-agent-cursor-ripple is-${variant}${entry.ripple.action === 'dblclick' ? ' is-double' : ''}${entry.ripple.action === 'fill_secret' ? ' is-secret' : ''}`}
          data-testid={`${testIdPrefix}-ripple`}
          data-ripple-id={String(entry.ripple.id)}
          style={{
            transform: `translate3d(${mappedRipple.x}px, ${mappedRipple.y}px, 0)`,
          }}
        >
          <span className="ft-agent-cursor-ripple-ring" />
          {entry.ripple.action === 'dblclick' && (
            <span className="ft-agent-cursor-ripple-ring is-second" />
          )}
        </div>
      )}

      <div
        className="ft-agent-cursor-actor"
        data-testid={`${testIdPrefix}-actor`}
        style={{
          transform: `translate3d(${geometry.cursorX}px, ${geometry.cursorY}px, 0)`,
        }}
      >
        <svg
          className={`ft-agent-cursor-svg is-${variant}${isSecretAction ? ' is-secret' : ''}`}
          width={svgSize}
          height={svgSize}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M2 2L9.2 21L12.3 13.8L19.6 10.9L2 2Z"
            fill="#f8fafc"
            stroke="#0b0d12"
            strokeWidth="2"
            strokeLinejoin="round"
          />
          <path
            d="M2 2L9.2 21L12.3 13.8L19.6 10.9L2 2Z"
            fill={isSecretAction ? 'rgba(192, 132, 252, 0.34)' : 'rgba(52, 211, 153, 0.24)'}
          />
        </svg>

        {actionLabel && (
          <span
            className={`ft-agent-cursor-pill${isSecretAction ? ' is-secret' : ''}${flipPillX ? ' flip-x' : ''}${flipPillY ? ' flip-y' : ''}`}
            data-testid={`${testIdPrefix}-pill`}
          >
            <span
              className={`ft-dot ${isSecretAction ? 'ft-dot-violet' : 'ft-dot-emerald'}`}
              aria-hidden="true"
            />
            {actionLabel}
          </span>
        )}
      </div>
    </div>
  );
};
