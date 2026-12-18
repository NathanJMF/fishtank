import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  AdblockStatsSchema,
  BinaryFrameError,
  FishNodeConfigSchema,
  OWNER_PROTOCOL_MAJOR,
  OWNER_PROTOCOL_MINOR,
  OwnerWsClientMessageSchema,
  RemoteInputEventSchema,
  SessionSummarySchema,
  WsServerAgentPointerSchema,
  decodeBinaryFrame,
  encodeBinaryFrame,
  parseCidr,
  safeParseOwnerWsServerMessage,
} from '@fish/protocol';

const require = createRequire(import.meta.url);
const vectors = require('@fish/protocol/contract-vectors/v1.json') as {
  protocolVersion: string;
  ownerProtocolMajor: number;
  ownerProtocolMinor: number;
  binaryFrames: {
    valid: Array<{
      name: string;
      hex: string;
      expected: {
        version: number;
        flags: number;
        seq: number;
        timestampMs: number;
        viewportWidth: number;
        viewportHeight: number;
        sessionId: string;
        immediateCapture: boolean;
        takeoverTier: boolean;
        payloadHex: string;
      };
    }>;
    invalid: Array<{
      name: string;
      hex: string;
      expectedErrorCode: string;
    }>;
  };
  sessionSummaries: {
    valid: unknown[];
    forwardCompatExtraFields: Record<string, unknown>;
    invalid: unknown[];
  };
  remoteInputEvents: {
    valid: unknown[];
    invalid: unknown[];
  };
  wsClientMessages: {
    valid: unknown[];
    invalid: unknown[];
  };
  wsServerMessages: {
    valid: unknown[];
    forwardCompatUnknownType: Record<string, unknown>;
    forwardCompatExtraFields: Record<string, unknown>;
  };
  adblockStats: {
    valid: unknown[];
    invalid: unknown[];
  };
  fishNodeConfigs: {
    valid: unknown[];
    invalid: unknown[];
  };
  cidrParsing: {
    valid: string[];
    invalid: string[];
  };
  agentPointerEvents: {
    valid: unknown[];
    invalid: unknown[];
  };
};

function hexToExactArrayBuffer(hex: string): ArrayBuffer {
  const buf = Buffer.from(hex, 'hex');
  const ab = new ArrayBuffer(buf.byteLength);
  new Uint8Array(ab).set(buf);
  return ab;
}

describe('@fish/protocol contract vectors v1.json', () => {
  it('matches Owner protocol major/minor versions', () => {
    expect(vectors.ownerProtocolMajor).toBe(OWNER_PROTOCOL_MAJOR);
    expect(vectors.ownerProtocolMinor).toBe(OWNER_PROTOCOL_MINOR);
  });

  it('decodes and re-encodes all valid binary frame vectors with zero-copy ArrayBuffer view', () => {
    for (const vec of vectors.binaryFrames.valid) {
      const ab = hexToExactArrayBuffer(vec.hex);
      const decoded = decodeBinaryFrame(ab);

      expect(decoded.version, vec.name).toBe(vec.expected.version);
      expect(decoded.flags, vec.name).toBe(vec.expected.flags);
      expect(decoded.seq, vec.name).toBe(vec.expected.seq);
      expect(decoded.timestampMs, vec.name).toBe(vec.expected.timestampMs);
      expect(decoded.viewportWidth, vec.name).toBe(vec.expected.viewportWidth);
      expect(decoded.viewportHeight, vec.name).toBe(vec.expected.viewportHeight);
      expect(decoded.sessionId, vec.name).toBe(vec.expected.sessionId);
      expect(decoded.immediateCapture, vec.name).toBe(vec.expected.immediateCapture);
      expect(decoded.takeoverTier, vec.name).toBe(vec.expected.takeoverTier);
      expect(Buffer.from(decoded.jpegBytes).toString('hex'), vec.name).toBe(vec.expected.payloadHex);
      expect(decoded.jpegBytes.buffer, vec.name).toBe(ab);
      expect(decoded.jpegBytes.buffer.byteLength, vec.name).toBe(ab.byteLength);

      const reEncoded = encodeBinaryFrame({
        sessionId: decoded.sessionId,
        seq: decoded.seq,
        timestampMs: decoded.timestampMs,
        viewportWidth: decoded.viewportWidth,
        viewportHeight: decoded.viewportHeight,
        flags: decoded.flags,
        payload: decoded.jpegBytes,
      });
      expect(Buffer.from(reEncoded).toString('hex'), vec.name).toBe(vec.hex);
    }
  });

  it('rejects all invalid binary frame vectors with exact error codes', () => {
    for (const vec of vectors.binaryFrames.invalid) {
      const ab = hexToExactArrayBuffer(vec.hex);
      let caught: unknown;
      try {
        decodeBinaryFrame(ab);
      } catch (err) {
        caught = err;
      }
      expect(caught, vec.name).toBeInstanceOf(BinaryFrameError);
      expect((caught as BinaryFrameError).code, vec.name).toBe(vec.expectedErrorCode);
    }
  });

  it('validates sessionSummaries including forward-compatible extra fields', () => {
    for (const valid of vectors.sessionSummaries.valid) {
      expect(SessionSummarySchema.safeParse(valid).success).toBe(true);
    }
    const extraRes = SessionSummarySchema.safeParse(vectors.sessionSummaries.forwardCompatExtraFields);
    expect(extraRes.success).toBe(true);
    if (extraRes.success) {
      expect('futureMinorFieldV1_2' in extraRes.data).toBe(false);
    }
    for (const invalid of vectors.sessionSummaries.invalid) {
      expect(SessionSummarySchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('validates remoteInputEvents and wsClientMessages', () => {
    for (const valid of vectors.remoteInputEvents.valid) {
      expect(RemoteInputEventSchema.safeParse(valid).success).toBe(true);
    }
    for (const invalid of vectors.remoteInputEvents.invalid) {
      expect(RemoteInputEventSchema.safeParse(invalid).success).toBe(false);
    }
    for (const valid of vectors.wsClientMessages.valid) {
      expect(OwnerWsClientMessageSchema.safeParse(valid).success).toBe(true);
    }
    for (const invalid of vectors.wsClientMessages.invalid) {
      expect(OwnerWsClientMessageSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('validates wsServerMessages including forward-compatible unknown push types', () => {
    for (const valid of vectors.wsServerMessages.valid) {
      const res = safeParseOwnerWsServerMessage(valid);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.known).toBe(true);
      }
    }

    const unknownRes = safeParseOwnerWsServerMessage(vectors.wsServerMessages.forwardCompatUnknownType);
    expect(unknownRes.ok).toBe(true);
    if (unknownRes.ok) {
      expect(unknownRes.known).toBe(false);
      if (!unknownRes.known) {
        expect(unknownRes.type).toBe('future.telemetry.v1_2');
      }
    }

    const extraRes = safeParseOwnerWsServerMessage(vectors.wsServerMessages.forwardCompatExtraFields);
    expect(extraRes.ok).toBe(true);
    if (extraRes.ok && extraRes.known) {
      expect(extraRes.message.type).toBe('takeover.cursor');
    }
  });

  it('validates adblockStats, fishNodeConfigs, and cidrParsing vectors', () => {
    for (const valid of vectors.adblockStats.valid) {
      expect(AdblockStatsSchema.safeParse(valid).success).toBe(true);
    }
    for (const invalid of vectors.adblockStats.invalid) {
      expect(AdblockStatsSchema.safeParse(invalid).success).toBe(false);
    }
    for (const valid of vectors.fishNodeConfigs.valid) {
      expect(FishNodeConfigSchema.safeParse(valid).success).toBe(true);
    }
    for (const invalid of vectors.fishNodeConfigs.invalid) {
      expect(FishNodeConfigSchema.safeParse(invalid).success).toBe(false);
    }
    for (const valid of vectors.cidrParsing.valid) {
      expect(parseCidr(valid)).not.toBeNull();
    }
    for (const invalid of vectors.cidrParsing.invalid) {
      expect(parseCidr(invalid)).toBeNull();
    }
  });

  it('validates agentPointerEvents vectors (pointer.v1)', () => {
    expect(vectors.agentPointerEvents.valid.length).toBeGreaterThan(0);
    expect(vectors.agentPointerEvents.invalid.length).toBeGreaterThan(0);

    for (const valid of vectors.agentPointerEvents.valid) {
      expect(WsServerAgentPointerSchema.safeParse(valid).success).toBe(true);
      const parsed = safeParseOwnerWsServerMessage(valid);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.known).toBe(true);
        if (parsed.known) {
          expect(parsed.message.type).toBe('agent.pointer');
        }
      }
    }

    for (const invalid of vectors.agentPointerEvents.invalid) {
      expect(WsServerAgentPointerSchema.safeParse(invalid).success).toBe(false);
      const parsed = safeParseOwnerWsServerMessage(invalid);
      expect(parsed.ok).toBe(false);
    }
  });
});
