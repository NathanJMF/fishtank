import fs from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_ALLOWED_NODE_CIDRS,
  detectLocalFishNode,
  discoverNodes,
  evaluateLayer3Announcements,
  fetchBeehiveFeed,
  isLoopbackIpAddress,
  parseAllowedNodeCidrs,
  verifyFishServerCaLeafCert,
} from '../discovery.js';
import { generateEcdsaCert } from './test-certs.js';

const OWNER_TOKEN = `fown_${'3'.repeat(64)}`;

describe('3-Layer Fail-Closed Hybrid Node Discovery', () => {
  const tempDirs: string[] = [];
  const servers: https.Server[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishtank-disc-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('rejects wildcard CIDRs 0.0.0.0/0 and ::/0 in allowedNodeCidrs and detects all loopback forms', () => {
    expect(parseAllowedNodeCidrs(DEFAULT_ALLOWED_NODE_CIDRS)).toHaveLength(3);
    expect(() => parseAllowedNodeCidrs(['0.0.0.0/0'])).toThrow();
    expect(() => parseAllowedNodeCidrs(['::/0'])).toThrow();
    expect(() => parseAllowedNodeCidrs(['10.10.0.1/24'])).toThrow();

    expect(isLoopbackIpAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackIpAddress('127.255.0.1')).toBe(true);
    expect(isLoopbackIpAddress('::1')).toBe(true);
    expect(isLoopbackIpAddress('[::1]')).toBe(true);
    expect(isLoopbackIpAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackIpAddress('::ffff:127.10.20.30')).toBe(true);
    expect(isLoopbackIpAddress('10.10.0.5')).toBe(false);
    expect(isLoopbackIpAddress('192.168.10.20')).toBe(false);
  });

  it('enforces Layer 1 > Layer 2 > Layer 3 precedence and anti-shadowing', async () => {
    const dir = makeTempDir();
    const staticNodesPath = path.join(dir, 'nodes.json');
    const localRuntimePath = path.join(dir, 'runtime.json');
    const localTokenPath = path.join(dir, 'owner-token');

    fs.writeFileSync(localTokenPath, `${OWNER_TOKEN}\n`, { mode: 0o600 });

    // Layer 1 static defines static-primary AND local-shared
    fs.writeFileSync(
      staticNodesPath,
      JSON.stringify({
        version: 1,
        nodes: [
          {
            nodeId: 'static-primary',
            name: 'Static Primary Node',
            url: 'https://192.168.10.10:17421',
            tls: { mode: 'pinned_sha256', leafSha256: 'a'.repeat(64) },
            auth: {
              mode: 'safeStorage',
              encryptedTokenBase64: Buffer.from('cipher').toString('base64'),
            },
          },
          {
            nodeId: 'local-shared',
            name: 'Static Override For Local',
            url: 'https://127.0.0.1:17421',
            tls: { mode: 'pinned_sha256', leafSha256: 'b'.repeat(64) },
            auth: { mode: 'token_file', tokenFilePath: localTokenPath },
          },
        ],
      }),
      { mode: 0o600 },
    );

    // Layer 2 runtime.json tries to use nodeId 'local-shared' -> Layer 1 must win!
    fs.writeFileSync(
      localRuntimePath,
      JSON.stringify({
        nodeId: 'local-shared',
        ownerUrl: 'https://127.0.0.1:17421',
        certSha256: 'c'.repeat(64),
        pid: process.pid,
      }),
      { mode: 0o600 },
    );

    const res1 = await discoverNodes({
      staticNodesPath,
      localRuntimePath,
      localOwnerTokenPath: localTokenPath,
      enableLayer3: true,
      layer3Announcements: [
        // Attempt to shadow Layer 1 node
        { nodeId: 'static-primary', host: '10.10.0.99', port: 17421, certSha256: 'd'.repeat(64) },
        // Legitimate Layer 3 node
        { nodeId: 'ephemeral-worker-1', host: '10.10.0.50', port: 17421, certSha256: 'e'.repeat(64) },
      ],
    });

    expect(res1.nodes.map((n) => `${n.layer}:${n.nodeId}`)).toEqual([
      'layer1_static:static-primary',
      'layer1_static:local-shared',
      'layer3_discovered:ephemeral-worker-1',
    ]);
    expect(res1.nodes.find((n) => n.nodeId === 'local-shared')?.certSha256).toBe('b'.repeat(64));
    expect(res1.rejectedLayer3).toHaveLength(1);
    expect(res1.rejectedLayer3[0]!.reason).toBe('shadowed_by_higher_layer');

    // Now give Layer 2 a distinct nodeId and verify Layer 2 beats Layer 3 shadowing attempt
    fs.writeFileSync(
      localRuntimePath,
      JSON.stringify({
        nodeId: 'local-daemon',
        ownerUrl: 'https://127.0.0.1:17421',
        certSha256: 'c'.repeat(64),
        pid: process.pid,
      }),
      { mode: 0o600 },
    );

    const res2 = await discoverNodes({
      staticNodesPath,
      localRuntimePath,
      localOwnerTokenPath: localTokenPath,
      enableLayer3: true,
      layer3Announcements: [
        { nodeId: 'local-daemon', host: '10.10.0.77', port: 17421 },
      ],
    });

    const localDetected = res2.nodes.find((n) => n.nodeId === 'local-daemon');
    expect(localDetected?.layer).toBe('layer2_local');
    expect(localDetected?.auth.mode).toBe('token_file');
    expect(res2.rejectedLayer3.map((r) => r.reason)).toEqual(['shadowed_by_higher_layer']);
  });

  it('validates Layer 2 PID liveness, strict loopback ownerUrl, and 64-hex certSha256', () => {
    const dir = makeTempDir();
    const runtimePath = path.join(dir, 'runtime.json');
    const tokenPath = path.join(dir, 'owner-token');
    fs.writeFileSync(tokenPath, `${OWNER_TOKEN}\n`, { mode: 0o600 });

    // Non-loopback URL rejected
    fs.writeFileSync(
      runtimePath,
      JSON.stringify({
        nodeId: 'bad-local',
        ownerUrl: 'https://10.10.0.5:17421',
        certSha256: 'a'.repeat(64),
        pid: 12345,
      }),
      { mode: 0o600 },
    );
    expect(
      detectLocalFishNode({
        runtimePath,
        ownerTokenPath: tokenPath,
        isPidAlive: () => true,
      }),
    ).toBeNull();

    // Dead PID rejected
    fs.writeFileSync(
      runtimePath,
      JSON.stringify({
        nodeId: 'dead-local',
        ownerUrl: 'https://127.0.0.1:17421',
        certSha256: 'a'.repeat(64),
        pid: 999999,
      }),
      { mode: 0o600 },
    );
    expect(
      detectLocalFishNode({
        runtimePath,
        ownerTokenPath: tokenPath,
        isPidAlive: () => false,
      }),
    ).toBeNull();

    // Valid loopback + live PID accepted
    const valid = detectLocalFishNode({
      runtimePath,
      ownerTokenPath: tokenPath,
      isPidAlive: () => true,
    });
    expect(valid).not.toBeNull();
    expect(valid!.layer).toBe('layer2_local');
    expect(valid!.trustMode).toBe('local_pinned');
    expect(valid!.url).toBe('https://127.0.0.1:17421');
  });

  it('enforces Layer 3 loopback rejection, CIDR filtering, sourceIp match, zero Bearer leak, and auto_mtls vs pending_approval', async () => {
    const dir = makeTempDir();
    const fishServerCa = generateEcdsaCert({
      subject: { cn: 'Fish Server CA' },
      isCa: true,
    });
    const validLeaf = generateEcdsaCert({
      subject: { cn: 'vm-ca-01', ou: 'fish-node' },
      issuer: fishServerCa,
      ipv4Addresses: ['10.10.0.11'],
    });
    const wrongOuLeaf = generateEcdsaCert({
      subject: { cn: 'vm-bad-ou', ou: 'other-service' },
      issuer: fishServerCa,
      ipv4Addresses: ['10.10.0.12'],
    });
    const selfSignedLeaf = generateEcdsaCert({
      subject: { cn: 'vm-tofu-01', ou: 'fish-node' },
      ipv4Addresses: ['10.10.0.13'],
    });

    // Verify verifyFishServerCaLeafCert helper directly
    expect(verifyFishServerCaLeafCert(validLeaf.certDer, '10.10.0.11', fishServerCa.certPem)).toBe(true);
    expect(verifyFishServerCaLeafCert(validLeaf.certDer, '10.10.0.99', fishServerCa.certPem)).toBe(false);
    expect(verifyFishServerCaLeafCert(wrongOuLeaf.certDer, '10.10.0.12', fishServerCa.certPem)).toBe(false);
    expect(verifyFishServerCaLeafCert(selfSignedLeaf.certDer, '10.10.0.13', fishServerCa.certPem)).toBe(false);

    const clientCertPath = path.join(dir, 'client.crt');
    const clientKeyPath = path.join(dir, 'client.key');
    fs.writeFileSync(clientCertPath, validLeaf.certPem, { mode: 0o644 });
    fs.writeFileSync(clientKeyPath, validLeaf.keyPem, { mode: 0o600 });

    const certByHost: Record<string, Buffer> = {
      '10.10.0.11': validLeaf.certDer,
      '10.10.0.12': wrongOuLeaf.certDer,
      '10.10.0.13': selfSignedLeaf.certDer,
    };

    const result = await evaluateLayer3Announcements(
      [
        // Loopback pivot attempts (even when allowedNodeCidrs includes 127.0.0.0/8!)
        { nodeId: 'lb-v4', host: '127.0.0.1', port: 17421 },
        { nodeId: 'lb-v6', host: '::1', port: 17421 },
        { nodeId: 'lb-mapped', host: '::ffff:127.0.0.1', port: 17421 },
        // Outside allowed CIDRs (TEST-NET-1 192.0.2.x)
        { nodeId: 'outside-1', host: '192.0.2.40', port: 17421 },
        // Unverified hostname (DNS rebinding guard)
        { nodeId: 'dns-host', host: 'vm.example.local', port: 17421 },
        // sourceIp mismatch
        { nodeId: 'spoof-src', host: '10.10.0.20', sourceIp: '10.10.0.99', port: 17421 },
        // Valid CA-signed node with matching SAN + OU=fish-node -> auto_mtls
        { nodeId: 'vm-ca-01', host: '10.10.0.11', sourceIp: '10.10.0.11', port: 17421, caIssued: true },
        // CA-signed node missing OU=fish-node -> downgraded to pending_approval
        { nodeId: 'vm-bad-ou', host: '10.10.0.12', port: 17421, caIssued: true },
        // Self-signed TOFU node -> pending_approval
        {
          nodeId: 'vm-tofu-01',
          host: '10.10.0.13',
          port: 17421,
          certSha256: selfSignedLeaf.sha256,
          caIssued: false,
        },
      ],
      {
        existingNodeIds: new Set<string>(),
        // Even if loopback CIDR were configured, anti-loopback guard MUST still reject it!
        allowedNodeCidrs: ['127.0.0.0/8', '10.10.0.0/24', '192.168.10.0/24'],
        fishServerCaPem: fishServerCa.certPem,
        clientMtls: { mode: 'mtls', certPath: clientCertPath, keyPath: clientKeyPath },
        verifyCaTrust: ({ host, fishServerCaPem }) => {
          const der = certByHost[host];
          return der ? verifyFishServerCaLeafCert(der, host, fishServerCaPem) : false;
        },
      },
    );

    const reasonsById = Object.fromEntries(result.rejected.map((r) => [r.nodeId, r.reason]));
    expect(reasonsById['lb-v4']).toBe('loopback_rejected');
    expect(reasonsById['lb-v6']).toBe('loopback_rejected');
    expect(reasonsById['lb-mapped']).toBe('loopback_rejected');
    expect(reasonsById['outside-1']).toBe('outside_allowed_cidrs');
    expect(reasonsById['dns-host']).toBe('non_ip_host_rejected');
    expect(reasonsById['spoof-src']).toBe('source_ip_mismatch');

    expect(result.accepted).toHaveLength(3);

    const caNode = result.accepted.find((n) => n.nodeId === 'vm-ca-01')!;
    expect(caNode.trustMode).toBe('auto_mtls');
    expect(caNode.auth.mode).toBe('mtls');
    expect(caNode.tls?.mode).toBe('fish_server_ca');
    if (caNode.tls?.mode === 'fish_server_ca') {
      expect(caNode.tls.requireFishNodeOu).toBe(true);
    }

    const badOuNode = result.accepted.find((n) => n.nodeId === 'vm-bad-ou')!;
    expect(badOuNode.trustMode).toBe('pending_approval');
    expect(badOuNode.auth.mode).toBe('none');

    const tofuNode = result.accepted.find((n) => n.nodeId === 'vm-tofu-01')!;
    expect(tofuNode.trustMode).toBe('pending_approval');
    expect(tofuNode.auth.mode).toBe('none');
    expect(tofuNode.certSha256).toBe(selfSignedLeaf.sha256);

    // Zero Bearer tokens on ANY Layer 3 node
    for (const node of result.accepted) {
      expect(node.auth.mode).not.toBe('safeStorage');
      expect(node.auth.mode).not.toBe('token_file');
    }
  });

  it('fetches and parses a live mock HTTPS TLS 1.3 Beehive discovery feed', async () => {
    const beehiveCert = generateEcdsaCert({
      subject: { cn: 'beehive.example.local' },
      ipv4Addresses: ['127.0.0.1'],
    });

    const server = https.createServer(
      {
        cert: beehiveCert.certPem,
        key: beehiveCert.keyPem,
        minVersion: 'TLSv1.3',
      },
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            nodes: [
              {
                nodeId: 'beehive-vm-01',
                nodeName: 'Ephemeral Worker 01',
                ownerUrl: 'https://192.168.10.42:17421',
                host: '192.168.10.42',
                port: 17421,
                certSha256: 'f'.repeat(64),
              },
              {
                nodeId: 'beehive-loopback-attack',
                ownerUrl: 'https://127.0.0.1:17421',
                host: '127.0.0.1',
                port: 17421,
              },
            ],
          }),
        );
      },
    );
    servers.push(server);

    const port = await new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        resolve((server.address() as AddressInfo).port);
      });
    });

    const feedUrl = `https://127.0.0.1:${port}/api/v1/fish/nodes`;
    const rawFeed = await fetchBeehiveFeed(feedUrl, {
      tls: { mode: 'pinned_sha256', leafSha256: beehiveCert.sha256 },
    });

    const discovery = await discoverNodes({
      staticNodesPath: path.join(makeTempDir(), 'missing-nodes.json'),
      enableLocalAutoDetect: false,
      enableLayer3: true,
      layer3FeedRaw: rawFeed,
    });

    expect(discovery.nodes).toHaveLength(1);
    expect(discovery.nodes[0]!.nodeId).toBe('beehive-vm-01');
    expect(discovery.nodes[0]!.trustMode).toBe('pending_approval');
    expect(discovery.nodes[0]!.auth.mode).toBe('none');
    expect(discovery.rejectedLayer3).toHaveLength(1);
    expect(discovery.rejectedLayer3[0]!.reason).toBe('loopback_rejected');
  });
});
