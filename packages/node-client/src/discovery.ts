import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { z } from 'zod';
import {
  AllowedCidrSchema,
  HttpsOriginSchema,
  Sha256HexSchema,
  isIpInCidr,
  parseCidr,
  type ParsedCidr,
} from '@fish/protocol';
import {
  MtlsAuthConfigSchema,
  NodeAuthConfigSchema,
  readOwnerOnlyFileBuffer,
  type MtlsAuthConfig,
  type NodeAuthConfig,
  type NodeOriginLayer,
  type SecureFileReadOptions,
} from './credential-provider.js';
import {
  createFishTlsAgent,
  peerCertHasFishNodeOu,
  type NodeTlsConfig,
} from './fish-client.js';

export const DEFAULT_ALLOWED_NODE_CIDRS = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
] as const;

const NODE_ID_REGEX = /^[a-zA-Z0-9._-]{1,64}$/;
const LOOPBACK_IPV4_CIDR = parseCidr('127.0.0.0/8')!;
const LOOPBACK_IPV6_CIDR = parseCidr('::1/128')!;

export const NodeIdSchema = z
  .string()
  .regex(NODE_ID_REGEX, 'nodeId must be 1..64 alphanumeric, dot, underscore, or hyphen characters');

const SafePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((val) => !val.includes('\0'), 'Path must not contain NUL bytes');

const HttpsUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((val) => {
    if (val.trim() !== val || /[\u0000-\u001F\u007F]/.test(val)) {
      return false;
    }
    try {
      const parsed = new URL(val);
      return (
        parsed.protocol === 'https:' &&
        parsed.hostname.length > 0 &&
        parsed.username === '' &&
        parsed.password === ''
      );
    } catch {
      return false;
    }
  }, 'Expected a valid https:// URL without embedded credentials');

export const StaticNodeTlsConfigSchema = z
  .discriminatedUnion('mode', [
    z
      .object({
        mode: z.literal('pinned_sha256'),
        leafSha256: Sha256HexSchema,
      })
      .strict(),
    z
      .object({
        mode: z.literal('fish_server_ca'),
        caCertPath: SafePathSchema.optional(),
        caPem: z.string().min(1).optional(),
        requireFishNodeOu: z.boolean().optional(),
      })
      .strict(),
  ])
  .superRefine((v, ctx) => {
    if (v.mode === 'fish_server_ca' && !v.caCertPath && !v.caPem) {
      ctx.addIssue({
        code: 'custom',
        path: ['caCertPath'],
        message: 'fish_server_ca requires caCertPath or caPem',
      });
    }
  });

export type StaticNodeTlsConfig = z.infer<typeof StaticNodeTlsConfigSchema>;

export const StaticNodeEntrySchema = z
  .object({
    nodeId: NodeIdSchema,
    name: z.string().min(1).max(120),
    url: HttpsOriginSchema,
    tls: StaticNodeTlsConfigSchema,
    auth: NodeAuthConfigSchema,
    enabled: z.boolean().default(true),
  })
  .strict();

export type StaticNodeEntry = z.infer<typeof StaticNodeEntrySchema>;

export const Layer3DiscoveryConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    registryUrl: HttpsUrlSchema.optional(),
    registryTls: StaticNodeTlsConfigSchema.optional(),
    fishServerCaCertPath: SafePathSchema.optional(),
    clientMtls: MtlsAuthConfigSchema.optional(),
    pollIntervalMs: z.number().int().min(5_000).max(300_000).default(30_000),
  })
  .strict();

export type Layer3DiscoveryConfig = z.infer<typeof Layer3DiscoveryConfigSchema>;

/**
 * Schema for `~/.fishtank/nodes.json` (Layer 1 static node registry + discovery policy).
 * Strictly rejects unknown keys to surface config typos fail-closed.
 */
export const StaticNodesFileSchema = z
  .object({
    version: z.literal(1).default(1),
    nodes: z.array(StaticNodeEntrySchema).default([]),
    allowedNodeCidrs: z.array(AllowedCidrSchema).optional(),
    discovery: Layer3DiscoveryConfigSchema.optional(),
  })
  .strict();

export type StaticNodesFile = z.infer<typeof StaticNodesFileSchema>;

/**
 * Strict loopback HTTPS origin check (`https://127.0.0.1:<port>`) for Layer 2 local auto-detect.
 */
export const LoopbackOwnerUrlSchema = z
  .string()
  .min(1)
  .refine((val) => {
    if (val.trim() !== val || /[\u0000-\u001F\u007F]/.test(val)) {
      return false;
    }
    try {
      const parsed = new URL(val);
      const portNum = parsed.port ? Number(parsed.port) : 443;
      return (
        parsed.protocol === 'https:' &&
        parsed.hostname === '127.0.0.1' &&
        parsed.origin === val &&
        parsed.username === '' &&
        parsed.password === '' &&
        Number.isInteger(portNum) &&
        portNum >= 1 &&
        portNum <= 65535
      );
    } catch {
      return false;
    }
  }, 'Layer 2 ownerUrl must be a canonical https://127.0.0.1:<port> loopback origin');

/**
 * Schema for `~/.fish/runtime.json` written by a co-located Fish daemon (Layer 2).
 */
export const LocalRuntimeFileSchema = z.object({
  nodeId: NodeIdSchema,
  nodeName: z.string().min(1).max(120).optional(),
  ownerUrl: LoopbackOwnerUrlSchema,
  certSha256: Sha256HexSchema,
  pid: z.number().int().positive(),
});

export type LocalRuntimeFile = z.infer<typeof LocalRuntimeFileSchema>;

/**
 * Wire DTO for a single Layer 3 Beehive / ephemeral registry node announcement.
 * Intentionally non-strict for forward compatibility with future registry fields.
 */
export const BeehiveNodeAnnouncementSchema = z.object({
  nodeId: NodeIdSchema,
  nodeName: z.string().min(1).max(120).optional(),
  name: z.string().min(1).max(120).optional(),
  host: z.string().min(1).max(255).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  url: z.string().min(1).max(2048).optional(),
  ownerUrl: z.string().min(1).max(2048).optional(),
  certSha256: Sha256HexSchema.optional(),
  caIssued: z.boolean().optional(),
  sourceIp: z.string().min(1).max(255).optional(),
  announcedAt: z.string().datetime().optional(),
  lastSeenAt: z.string().datetime().optional(),
});

export type BeehiveNodeAnnouncement = z.infer<typeof BeehiveNodeAnnouncementSchema>;

export type DiscoveredNodeTrustMode =
  | 'configured'
  | 'local_pinned'
  | 'auto_mtls'
  | 'pending_approval';

export interface DiscoveredNode {
  readonly nodeId: string;
  readonly name: string;
  readonly url: string;
  readonly layer: NodeOriginLayer;
  readonly trustMode: DiscoveredNodeTrustMode;
  readonly tls?: NodeTlsConfig;
  readonly auth: NodeAuthConfig;
  readonly certSha256?: string;
  readonly announcedHost?: string;
  readonly discoveredAt?: string;
}

export type Layer3RejectionReason =
  | 'invalid_announcement'
  | 'shadowed_by_higher_layer'
  | 'duplicate_layer3_node_id'
  | 'invalid_url'
  | 'non_ip_host_rejected'
  | 'host_url_mismatch'
  | 'source_ip_mismatch'
  | 'loopback_rejected'
  | 'outside_allowed_cidrs'
  | 'ca_verification_failed';

export interface RejectedLayer3Announcement {
  readonly nodeId?: string;
  readonly host?: string;
  readonly reason: Layer3RejectionReason;
  readonly detail: string;
}

export interface DiscoveryResult {
  readonly nodes: readonly DiscoveredNode[];
  readonly rejectedLayer3: readonly RejectedLayer3Announcement[];
  readonly warnings: readonly string[];
}

export interface Layer3TlsVerifyContext {
  readonly nodeId: string;
  readonly host: string;
  readonly url: string;
  readonly fishServerCaPem: string;
}

export interface Layer3EvaluationOptions {
  readonly existingNodeIds: ReadonlySet<string>;
  readonly allowedNodeCidrs?: readonly string[];
  readonly fishServerCaPem?: string;
  readonly clientMtls?: MtlsAuthConfig;
  /**
   * Optional verifier invoked when `fishServerCaPem` and `clientMtls` are both configured
   * to confirm the peer's leaf certificate chains to Fish Server CA with matching IP/DNS SAN
   * and `OU=fish-node`. If omitted, `auto_mtls` is selected only when the announcement
   * explicitly indicates `caIssued: true` (and `FishClient` still enforces CA + SAN + `OU=fish-node`
   * during the actual TLS 1.3 handshake).
   */
  readonly verifyCaTrust?: (ctx: Layer3TlsVerifyContext) => Promise<boolean> | boolean;
}

export interface DiscoverNodesOptions {
  readonly staticNodesPath?: string;
  readonly localRuntimePath?: string;
  readonly localOwnerTokenPath?: string;
  readonly enableLocalAutoDetect?: boolean;
  readonly enableLayer3?: boolean;
  readonly allowedNodeCidrs?: readonly string[];
  readonly layer3Announcements?: readonly unknown[];
  readonly layer3FeedRaw?: unknown;
  readonly fetchLayer3Feed?: () => Promise<unknown>;
  readonly fishServerCaPem?: string;
  readonly clientMtls?: MtlsAuthConfig;
  readonly verifyLayer3CaTrust?: (ctx: Layer3TlsVerifyContext) => Promise<boolean> | boolean;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly fileReadOptions?: SecureFileReadOptions;
}

export function getDefaultStaticNodesPath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.fishtank', 'nodes.json');
}

export function getDefaultLocalRuntimePath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.fish', 'runtime.json');
}

export function getDefaultLocalOwnerTokenPath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.fish', 'owner-token');
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function stripIpv6Brackets(host: string): string {
  if (host.startsWith('[') && host.endsWith(']')) {
    return host.slice(1, -1);
  }
  return host;
}

function formatHostForUrl(ip: string): string {
  return ip.includes(':') ? `[${ip}]` : ip;
}

function canonicalizeIpForEquality(rawIp: string): string | null {
  const unbracketed = stripIpv6Brackets(rawIp.trim());
  if (net.isIP(unbracketed) === 0) {
    return null;
  }
  // Handle IPv4-mapped IPv6 comparison via lowercased canonical form
  const lower = unbracketed.toLowerCase();
  const mappedIpv4Match = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(lower);
  if (mappedIpv4Match && mappedIpv4Match[1] && net.isIPv4(mappedIpv4Match[1])) {
    return mappedIpv4Match[1];
  }
  return lower;
}

/**
 * Returns true if `ip` is any IPv4 loopback (`127.0.0.0/8`), IPv6 loopback (`::1/128`),
 * or IPv4-mapped IPv6 loopback (`::ffff:127.x.y.z` / `::ffff:7fxx:xxxx`).
 */
export function isLoopbackIpAddress(rawIp: string): boolean {
  const unbracketed = stripIpv6Brackets(rawIp.trim());
  if (unbracketed.length === 0) {
    return false;
  }
  return (
    isIpInCidr(unbracketed, LOOPBACK_IPV4_CIDR) || isIpInCidr(unbracketed, LOOPBACK_IPV6_CIDR)
  );
}

/**
 * Strictly parses and validates `allowedNodeCidrs` using `@fish/protocol`'s `parseCidr`.
 * Explicitly rejects `0.0.0.0/0`, `::/0`, and any non-canonical CIDR.
 */
export function parseAllowedNodeCidrs(cidrs: readonly string[]): ParsedCidr[] {
  const parsed: ParsedCidr[] = [];
  for (const raw of cidrs) {
    const entry = parseCidr(raw);
    if (!entry) {
      throw new Error(
        `Invalid allowedNodeCidr "${raw}": expected canonical IPv4/IPv6 CIDR (0.0.0.0/0 and ::/0 are forbidden)`,
      );
    }
    parsed.push(entry);
  }
  return parsed;
}

/**
 * Extracts raw announcement items from a Beehive/registry feed payload
 * (accepts `{ nodes: [...] }`, `{ items: [...] }`, or a top-level array `[...]`).
 */
export function extractBeehiveFeedItems(raw: unknown): unknown[] {
  if (Array.isArray(raw)) {
    return raw;
  }
  if (raw !== null && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.nodes)) {
      return obj.nodes;
    }
    if (Array.isArray(obj.items)) {
      return obj.items;
    }
  }
  throw new Error('Invalid Beehive discovery feed format: expected array or { nodes | items }');
}

/**
 * Verifies that a DER-encoded X.509 leaf certificate:
 * 1. Chains to (is signed by) the provided Fish Server CA PEM,
 * 2. Matches `host` via strict `tls.checkServerIdentity` IP/DNS SAN verification, and
 * 3. Contains an exact `OU=fish-node` subject attribute.
 */
export function verifyFishServerCaLeafCert(
  leafCertDer: Buffer,
  host: string,
  fishServerCaPem: string,
): boolean {
  try {
    const leaf = new crypto.X509Certificate(leafCertDer);
    const ca = new crypto.X509Certificate(fishServerCaPem);

    const now = Date.now();
    if (now < Date.parse(leaf.validFrom) || now > Date.parse(leaf.validTo)) {
      return false;
    }
    if (!leaf.verify(ca.publicKey)) {
      return false;
    }

    const lines = leaf.subject.split(/\r?\n/);
    if (!lines.some((line) => line.trim() === 'OU=fish-node')) {
      return false;
    }

    const sanOk =
      net.isIP(host) !== 0
        ? leaf.checkIP(host) !== undefined
        : leaf.checkHost(host, { subject: 'never' }) !== undefined;
    return sanOk;
  } catch {
    return false;
  }
}

/**
 * Connects over mandatory TLS 1.3 to a Layer 3 node to verify whether its presented server cert
 * chains to `fishServerCaPem`, matches the host IP/DNS SAN, and carries `OU=fish-node`.
 */
export function probeLayer3ServerCaTrust(
  urlStr: string,
  fishServerCaPem: string,
  timeoutMs = 5_000,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      resolve(false);
      return;
    }
    const host = stripIpv6Brackets(parsed.hostname);
    const port = parsed.port ? Number(parsed.port) : 443;
    const servername = net.isIP(host) === 0 ? host : undefined;

    let settled = false;
    const finish = (ok: boolean): void => {
      if (!settled) {
        settled = true;
        resolve(ok);
      }
    };

    const socket = tls.connect({
      host,
      port,
      ...(servername ? { servername } : {}),
      minVersion: 'TLSv1.3',
      rejectUnauthorized: true,
      ca: [fishServerCaPem],
      checkServerIdentity(hostname: string, cert: tls.PeerCertificate): Error | undefined {
        const err = tls.checkServerIdentity(hostname, cert);
        if (err) {
          return err;
        }
        if (!peerCertHasFishNodeOu(cert)) {
          return new Error('Missing OU=fish-node');
        }
        return undefined;
      },
    });

    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      finish(false);
    });

    socket.once('secureConnect', () => {
      const ok = socket.authorized && socket.getProtocol() === 'TLSv1.3';
      socket.end();
      finish(ok);
    });

    socket.once('error', () => {
      socket.destroy();
      finish(false);
    });
  });
}

/**
 * Resolves Layer 1 static nodes from `~/.fishtank/nodes.json`.
 */
export function loadStaticNodesFile(
  filePath: string = getDefaultStaticNodesPath(),
  fileReadOptions?: SecureFileReadOptions,
): StaticNodesFile | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  const buf = readOwnerOnlyFileBuffer(filePath, {
    maxBytes: 1024 * 1024,
    ...fileReadOptions,
  });
  let text: string;
  try {
    text = buf.toString('utf8');
  } finally {
    buf.fill(0);
  }
  const parsedJson: unknown = JSON.parse(text);
  return StaticNodesFileSchema.parse(parsedJson);
}

function resolveStaticTlsConfig(tlsCfg: StaticNodeTlsConfig): NodeTlsConfig {
  if (tlsCfg.mode === 'pinned_sha256') {
    return {
      mode: 'pinned_sha256',
      leafSha256: tlsCfg.leafSha256,
    };
  }
  const caPem =
    tlsCfg.caPem ??
    fs.readFileSync(tlsCfg.caCertPath!, { encoding: 'utf8' });
  return {
    mode: 'fish_server_ca',
    caPem,
    ...(tlsCfg.requireFishNodeOu !== undefined
      ? { requireFishNodeOu: tlsCfg.requireFishNodeOu }
      : {}),
  };
}

/**
 * Resolves Layer 2 local auto-detected Fish daemon from `~/.fish/runtime.json` + `~/.fish/owner-token`.
 */
export function detectLocalFishNode(options: {
  runtimePath?: string;
  ownerTokenPath?: string;
  isPidAlive?: (pid: number) => boolean;
  fileReadOptions?: SecureFileReadOptions;
} = {}): DiscoveredNode | null {
  const runtimePath = options.runtimePath ?? getDefaultLocalRuntimePath();
  if (!fs.existsSync(runtimePath)) {
    return null;
  }

  const buf = readOwnerOnlyFileBuffer(runtimePath, {
    maxBytes: 64 * 1024,
    ...options.fileReadOptions,
  });
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(buf.toString('utf8'));
  } finally {
    buf.fill(0);
  }

  const parsed = LocalRuntimeFileSchema.safeParse(rawJson);
  if (!parsed.success) {
    return null;
  }

  const isAlive = options.isPidAlive ?? defaultIsPidAlive;
  if (!isAlive(parsed.data.pid)) {
    return null;
  }

  const ownerTokenPath = options.ownerTokenPath ?? getDefaultLocalOwnerTokenPath();
  const hasOwnerTokenFile = fs.existsSync(ownerTokenPath);

  return {
    nodeId: parsed.data.nodeId,
    name: parsed.data.nodeName ?? `Local Fish (${parsed.data.nodeId})`,
    url: parsed.data.ownerUrl,
    layer: 'layer2_local',
    trustMode: 'local_pinned',
    tls: {
      mode: 'pinned_sha256',
      leafSha256: parsed.data.certSha256,
    },
    auth: hasOwnerTokenFile
      ? { mode: 'token_file', tokenFilePath: ownerTokenPath }
      : { mode: 'none' },
    certSha256: parsed.data.certSha256,
  };
}

/**
 * Evaluates raw Layer 3 announcements (from Beehive / ephemeral registry feed) under strict
 * fail-closed security guards:
 * - Anti-shadowing against Layer 1 & Layer 2 `nodeId`s
 * - Anti-loopback pivot (`127.0.0.0/8`, `::1/128`, `::ffff:127.x`)
 * - Strict IP-literal validation & `allowedNodeCidrs` containment (rejects `0.0.0.0/0` & `::/0`)
 * - Zero Bearer token attachment (ONLY `auto_mtls` with Fish Server CA + mTLS OR `pending_approval`)
 */
export async function evaluateLayer3Announcements(
  rawAnnouncements: readonly unknown[],
  options: Layer3EvaluationOptions,
): Promise<{
  readonly accepted: readonly DiscoveredNode[];
  readonly rejected: readonly RejectedLayer3Announcement[];
}> {
  const allowedCidrs = parseAllowedNodeCidrs(
    options.allowedNodeCidrs ?? DEFAULT_ALLOWED_NODE_CIDRS,
  );

  const accepted: DiscoveredNode[] = [];
  const rejected: RejectedLayer3Announcement[] = [];
  const seenLayer3Ids = new Set<string>();

  const hasAutoMtlsConfig = Boolean(
    options.fishServerCaPem &&
      options.fishServerCaPem.trim().length > 0 &&
      options.clientMtls,
  );

  for (const rawItem of rawAnnouncements) {
    const parsed = BeehiveNodeAnnouncementSchema.safeParse(rawItem);
    if (!parsed.success) {
      rejected.push({
        reason: 'invalid_announcement',
        detail: parsed.error.issues.map((i) => i.message).join('; '),
      });
      continue;
    }

    const ann = parsed.data;

    // 1. Anti-shadowing: Layer 3 can NEVER override a Layer 1 or Layer 2 nodeId.
    if (options.existingNodeIds.has(ann.nodeId)) {
      rejected.push({
        nodeId: ann.nodeId,
        host: ann.host,
        reason: 'shadowed_by_higher_layer',
        detail: `Node "${ann.nodeId}" already exists in Layer 1 or Layer 2`,
      });
      continue;
    }

    if (seenLayer3Ids.has(ann.nodeId)) {
      rejected.push({
        nodeId: ann.nodeId,
        host: ann.host,
        reason: 'duplicate_layer3_node_id',
        detail: `Duplicate Layer 3 announcement for "${ann.nodeId}"`,
      });
      continue;
    }

    // 2. Extract and strictly validate URL + IP literal host.
    const rawUrl = ann.ownerUrl ?? ann.url;
    let resolvedHost: string;
    let resolvedPort: number;

    if (rawUrl) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        rejected.push({
          nodeId: ann.nodeId,
          host: ann.host,
          reason: 'invalid_url',
          detail: `Malformed announcement URL "${rawUrl}"`,
        });
        continue;
      }

      if (
        parsedUrl.protocol !== 'https:' ||
        parsedUrl.username !== '' ||
        parsedUrl.password !== '' ||
        (parsedUrl.pathname !== '/' && parsedUrl.pathname !== '') ||
        parsedUrl.search !== '' ||
        parsedUrl.hash !== ''
      ) {
        rejected.push({
          nodeId: ann.nodeId,
          host: ann.host,
          reason: 'invalid_url',
          detail: 'Layer 3 announcement URL must be a bare https://<ip>[:port] origin',
        });
        continue;
      }

      const urlHost = stripIpv6Brackets(parsedUrl.hostname);
      const urlPort = parsedUrl.port ? Number(parsedUrl.port) : 443;

      if (ann.host) {
        const canonHost = canonicalizeIpForEquality(ann.host);
        const canonUrlHost = canonicalizeIpForEquality(urlHost);
        if (!canonHost || !canonUrlHost || canonHost !== canonUrlHost) {
          rejected.push({
            nodeId: ann.nodeId,
            host: ann.host,
            reason: 'host_url_mismatch',
            detail: `Announcement host "${ann.host}" does not match URL host "${urlHost}"`,
          });
          continue;
        }
      }

      if (ann.port !== undefined && ann.port !== urlPort) {
        rejected.push({
          nodeId: ann.nodeId,
          host: urlHost,
          reason: 'host_url_mismatch',
          detail: `Announcement port ${ann.port} does not match URL port ${urlPort}`,
        });
        continue;
      }

      resolvedHost = urlHost;
      resolvedPort = urlPort;
    } else if (ann.host) {
      resolvedHost = stripIpv6Brackets(ann.host.trim());
      resolvedPort = ann.port ?? 17421;
    } else {
      rejected.push({
        nodeId: ann.nodeId,
        reason: 'invalid_announcement',
        detail: 'Announcement must include host or ownerUrl/url',
      });
      continue;
    }

    // Must be a literal IP address (rejects unverified hostnames / DNS rebinding).
    if (net.isIP(resolvedHost) === 0) {
      rejected.push({
        nodeId: ann.nodeId,
        host: resolvedHost,
        reason: 'non_ip_host_rejected',
        detail: `Layer 3 host "${resolvedHost}" must be an IP literal`,
      });
      continue;
    }

    // Optional Beehive sourceIP === announced.host enforcement.
    if (ann.sourceIp !== undefined) {
      const canonSource = canonicalizeIpForEquality(ann.sourceIp);
      const canonResolved = canonicalizeIpForEquality(resolvedHost);
      if (!canonSource || !canonResolved || canonSource !== canonResolved) {
        rejected.push({
          nodeId: ann.nodeId,
          host: resolvedHost,
          reason: 'source_ip_mismatch',
          detail: `Announcement sourceIp "${ann.sourceIp}" does not match host "${resolvedHost}"`,
        });
        continue;
      }
    }

    // 3. Anti-loopback pivot: strictly reject 127.0.0.0/8, ::1/128, ::ffff:127.x.
    if (isLoopbackIpAddress(resolvedHost)) {
      rejected.push({
        nodeId: ann.nodeId,
        host: resolvedHost,
        reason: 'loopback_rejected',
        detail: `Refusing loopback address "${resolvedHost}" in Layer 3 discovery`,
      });
      continue;
    }

    // 4. Strict allowedNodeCidrs containment.
    const inAllowedCidr = allowedCidrs.some((cidr) => isIpInCidr(resolvedHost, cidr));
    if (!inAllowedCidr) {
      rejected.push({
        nodeId: ann.nodeId,
        host: resolvedHost,
        reason: 'outside_allowed_cidrs',
        detail: `Host "${resolvedHost}" is outside configured allowedNodeCidrs`,
      });
      continue;
    }

    const canonicalUrl = `https://${formatHostForUrl(resolvedHost)}:${resolvedPort}`;
    const displayName = ann.nodeName ?? ann.name ?? ann.nodeId;
    const discoveredAt = ann.lastSeenAt ?? ann.announcedAt ?? new Date().toISOString();

    // 5. Trust mode resolution — NEVER attaches Bearer tokens to Layer 3!
    let useAutoMtls = false;
    if (hasAutoMtlsConfig && options.fishServerCaPem && options.clientMtls) {
      if (options.verifyCaTrust) {
        const verified = await options.verifyCaTrust({
          nodeId: ann.nodeId,
          host: resolvedHost,
          url: canonicalUrl,
          fishServerCaPem: options.fishServerCaPem,
        });
        useAutoMtls = verified;
      } else {
        // Without a live verifier, only opt into auto_mtls when announcement indicates CA-issued;
        // FishClient still enforces CA chain + SAN + OU=fish-node at TLS handshake time.
        useAutoMtls = ann.caIssued === true;
      }
    }

    seenLayer3Ids.add(ann.nodeId);

    if (useAutoMtls && options.fishServerCaPem && options.clientMtls) {
      accepted.push({
        nodeId: ann.nodeId,
        name: displayName,
        url: canonicalUrl,
        layer: 'layer3_discovered',
        trustMode: 'auto_mtls',
        tls: {
          mode: 'fish_server_ca',
          caPem: options.fishServerCaPem,
          requireFishNodeOu: true,
        },
        auth: {
          mode: 'mtls',
          certPath: options.clientMtls.certPath,
          keyPath: options.clientMtls.keyPath,
          ...(options.clientMtls.encryptedPassphraseBase64
            ? { encryptedPassphraseBase64: options.clientMtls.encryptedPassphraseBase64 }
            : {}),
        },
        certSha256: ann.certSha256,
        announcedHost: resolvedHost,
        discoveredAt,
      });
    } else {
      // Self-signed TOFU or missing CA/mTLS -> pending explicit one-click owner approval.
      accepted.push({
        nodeId: ann.nodeId,
        name: displayName,
        url: canonicalUrl,
        layer: 'layer3_discovered',
        trustMode: 'pending_approval',
        auth: { mode: 'none' },
        certSha256: ann.certSha256,
        announcedHost: resolvedHost,
        discoveredAt,
      });
    }
  }

  return { accepted, rejected };
}

export interface FetchBeehiveFeedOptions {
  readonly tls?: NodeTlsConfig;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

/**
 * Fetches a Layer 3 Beehive / ephemeral node registry feed over mandatory HTTPS TLS 1.3.
 */
export function fetchBeehiveFeed(
  registryUrl: string,
  options: FetchBeehiveFeedOptions = {},
): Promise<unknown> {
  const validUrl = HttpsUrlSchema.parse(registryUrl);
  const parsedUrl = new URL(validUrl);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;

  const agent = options.tls
    ? createFishTlsAgent(options.tls)
    : new https.Agent({
        keepAlive: false,
        minVersion: 'TLSv1.3',
        rejectUnauthorized: true,
      });

  return new Promise<unknown>((resolve, reject) => {
    const req = https.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'GET',
        headers: {
          accept: 'application/json',
          ...options.headers,
        },
        agent,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;

        res.on('data', (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > maxBytes) {
            req.destroy(new Error(`Beehive feed response exceeded ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          agent.destroy();
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            reject(new Error(`Beehive discovery feed returned HTTP ${status}`));
            return;
          }
          try {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve(JSON.parse(text));
          } catch (err) {
            reject(new Error(`Beehive discovery feed returned invalid JSON: ${(err as Error).message}`));
          }
        });
      },
    );

    req.on('timeout', () => {
      agent.destroy();
      req.destroy(new Error(`Beehive discovery feed timed out after ${timeoutMs}ms`));
    });

    req.on('error', (err) => {
      agent.destroy();
      reject(err);
    });

    req.end();
  });
}

/**
 * Runs 3-Layer Fail-Closed Hybrid Node Discovery:
 * 1. Layer 1: Static Nodes (`~/.fishtank/nodes.json`, highest precedence)
 * 2. Layer 2: Local Auto-Detect (`~/.fish/runtime.json` + `~/.fish/owner-token`, second precedence)
 * 3. Layer 3: Opt-In Ephemeral Registry / Beehive Feed (lowest precedence, fail-closed)
 */
export async function discoverNodes(
  options: DiscoverNodesOptions = {},
): Promise<DiscoveryResult> {
  const nodes: DiscoveredNode[] = [];
  const rejectedLayer3: RejectedLayer3Announcement[] = [];
  const warnings: string[] = [];
  const higherLayerNodeIds = new Set<string>();

  // --- Layer 1: Static Nodes ---
  let staticConfig: StaticNodesFile | null = null;
  try {
    staticConfig = loadStaticNodesFile(options.staticNodesPath, options.fileReadOptions);
  } catch (err) {
    warnings.push(`Layer 1 static nodes load failed: ${(err as Error).message}`);
  }

  if (staticConfig) {
    for (const entry of staticConfig.nodes) {
      if (!entry.enabled) {
        continue;
      }
      if (higherLayerNodeIds.has(entry.nodeId)) {
        warnings.push(`Duplicate Layer 1 static nodeId "${entry.nodeId}" ignored`);
        continue;
      }
      try {
        const tls = resolveStaticTlsConfig(entry.tls);
        higherLayerNodeIds.add(entry.nodeId);
        nodes.push({
          nodeId: entry.nodeId,
          name: entry.name,
          url: entry.url,
          layer: 'layer1_static',
          trustMode: 'configured',
          tls,
          auth: entry.auth,
          ...(tls.mode === 'pinned_sha256' ? { certSha256: tls.leafSha256 } : {}),
        });
      } catch (err) {
        warnings.push(
          `Skipped Layer 1 static node "${entry.nodeId}": ${(err as Error).message}`,
        );
      }
    }
  }

  // --- Layer 2: Local Auto-Detect ---
  if (options.enableLocalAutoDetect ?? true) {
    try {
      const localNode = detectLocalFishNode({
        runtimePath: options.localRuntimePath,
        ownerTokenPath: options.localOwnerTokenPath,
        isPidAlive: options.isPidAlive,
        fileReadOptions: options.fileReadOptions,
      });

      if (localNode) {
        if (higherLayerNodeIds.has(localNode.nodeId)) {
          // Layer 1 takes strict precedence over Layer 2.
          warnings.push(
            `Layer 2 local node "${localNode.nodeId}" shadowed by Layer 1 static node`,
          );
        } else {
          higherLayerNodeIds.add(localNode.nodeId);
          nodes.push(localNode);
        }
      }
    } catch (err) {
      warnings.push(`Layer 2 local auto-detect skipped: ${(err as Error).message}`);
    }
  }

  // --- Layer 3: Opt-In Ephemeral Registry / Beehive Feed ---
  const layer3Enabled =
    options.enableLayer3 ?? staticConfig?.discovery?.enabled ?? false;

  if (layer3Enabled) {
    const allowedCidrs =
      options.allowedNodeCidrs ??
      staticConfig?.allowedNodeCidrs ??
      DEFAULT_ALLOWED_NODE_CIDRS;

    let fishServerCaPem = options.fishServerCaPem;
    if (!fishServerCaPem && staticConfig?.discovery?.fishServerCaCertPath) {
      try {
        fishServerCaPem = fs.readFileSync(staticConfig.discovery.fishServerCaCertPath, 'utf8');
      } catch (err) {
        warnings.push(
          `Failed to load Fish Server CA cert for Layer 3 auto-mTLS: ${(err as Error).message}`,
        );
      }
    }

    const clientMtls = options.clientMtls ?? staticConfig?.discovery?.clientMtls;

    let rawItems: unknown[] = [];
    if (options.layer3Announcements !== undefined) {
      rawItems = [...options.layer3Announcements];
    } else if (options.layer3FeedRaw !== undefined) {
      rawItems = extractBeehiveFeedItems(options.layer3FeedRaw);
    } else if (options.fetchLayer3Feed) {
      const feedRaw = await options.fetchLayer3Feed();
      rawItems = extractBeehiveFeedItems(feedRaw);
    } else if (staticConfig?.discovery?.registryUrl) {
      const registryTls = staticConfig.discovery.registryTls
        ? resolveStaticTlsConfig(staticConfig.discovery.registryTls)
        : undefined;
      const feedRaw = await fetchBeehiveFeed(staticConfig.discovery.registryUrl, {
        tls: registryTls,
      });
      rawItems = extractBeehiveFeedItems(feedRaw);
    }

    const evalResult = await evaluateLayer3Announcements(rawItems, {
      existingNodeIds: higherLayerNodeIds,
      allowedNodeCidrs: allowedCidrs,
      fishServerCaPem,
      clientMtls,
      verifyCaTrust: options.verifyLayer3CaTrust,
    });

    nodes.push(...evalResult.accepted);
    rejectedLayer3.push(...evalResult.rejected);
  }

  return {
    nodes,
    rejectedLayer3,
    warnings,
  };
}
