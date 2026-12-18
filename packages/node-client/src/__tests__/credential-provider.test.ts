import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CredentialProviderError,
  NodeCredentialProvider,
  type SafeStorageAdapter,
} from '../credential-provider.js';
import { generateEcdsaCert } from './test-certs.js';

const VALID_OWNER_TOKEN = `fown_${'a'.repeat(64)}`;

function createMockSafeStorage(available = true): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plainText: string) => {
      const buf = Buffer.from(plainText, 'utf8');
      for (let i = 0; i < buf.length; i += 1) {
        buf[i] = buf[i]! ^ 0x5a;
      }
      return buf;
    },
    decryptString: (encrypted: Buffer) => {
      const copy = Buffer.from(encrypted);
      for (let i = 0; i < copy.length; i += 1) {
        copy[i] = copy[i]! ^ 0x5a;
      }
      return copy.toString('utf8');
    },
  };
}

describe('NodeCredentialProvider', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishtank-cred-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('encrypts, resolves, and zeroizes safeStorage Bearer tokens', () => {
    const provider = new NodeCredentialProvider({ safeStorage: createMockSafeStorage(true) });
    const encryptedB64 = provider.encryptBearerToken(VALID_OWNER_TOKEN);

    // Must not store plaintext token
    expect(Buffer.from(encryptedB64, 'base64').toString('utf8')).not.toContain('fown_');

    const resolved = provider.resolveCredentials(
      'node-static-1',
      { mode: 'safeStorage', encryptedTokenBase64: encryptedB64 },
      { layer: 'layer1_static' },
    );

    expect(resolved.mode).toBe('bearer');
    expect(resolved.getAuthorizationHeader()).toBe(`Bearer ${VALID_OWNER_TOKEN}`);
    const tokenBuf = resolved.getBearerTokenBuffer();
    expect(tokenBuf).not.toBeNull();
    expect(tokenBuf!.toString('utf8')).toBe(VALID_OWNER_TOKEN);

    provider.zeroize();

    expect(provider.isZeroized()).toBe(true);
    expect(resolved.isZeroized()).toBe(true);
    expect(resolved.getAuthorizationHeader()).toBeUndefined();
    expect(resolved.getBearerTokenBuffer()).toBeNull();
    // Underlying buffer bytes are overwritten with zeroes
    expect(tokenBuf!.every((b) => b === 0)).toBe(true);
  });

  it('refuses safeStorage operations when encryption is unavailable (no plaintext fallback)', () => {
    const provider = new NodeCredentialProvider({ safeStorage: createMockSafeStorage(false) });
    expect(() => provider.encryptBearerToken(VALID_OWNER_TOKEN)).toThrowError(
      CredentialProviderError,
    );
    try {
      provider.encryptBearerToken(VALID_OWNER_TOKEN);
    } catch (err) {
      expect((err as CredentialProviderError).code).toBe('safe_storage_unavailable');
    }
  });

  it('reads owner-only token_file for Layer 2 local auto-detect and validates token format', () => {
    const dir = makeTempDir();
    const tokenPath = path.join(dir, 'owner-token');
    fs.writeFileSync(tokenPath, `${VALID_OWNER_TOKEN}\n`, { mode: 0o600 });

    const provider = new NodeCredentialProvider();
    const resolved = provider.resolveCredentials(
      'local-node',
      { mode: 'token_file', tokenFilePath: tokenPath },
      { layer: 'layer2_local' },
    );

    expect(resolved.mode).toBe('bearer');
    expect(resolved.getAuthorizationHeader()).toBe(`Bearer ${VALID_OWNER_TOKEN}`);
    const buf = resolved.getBearerTokenBuffer()!;
    provider.zeroizeNode('local-node');
    expect(buf.every((b) => b === 0)).toBe(true);

    // Invalid token format fails closed
    const badPath = path.join(dir, 'bad-token');
    fs.writeFileSync(badPath, `ftk_${'b'.repeat(64)}\n`, { mode: 0o600 });
    expect(() =>
      provider.resolveCredentials(
        'local-node-bad',
        { mode: 'token_file', tokenFilePath: badPath },
        { layer: 'layer2_local' },
      ),
    ).toThrowError(CredentialProviderError);
  });

  it('rejects symlinked credential files', () => {
    const dir = makeTempDir();
    const targetPath = path.join(dir, 'real-token');
    const linkPath = path.join(dir, 'sym-token');
    fs.writeFileSync(targetPath, `${VALID_OWNER_TOKEN}\n`, { mode: 0o600 });

    let symlinkCreated = false;
    try {
      fs.symlinkSync(targetPath, linkPath);
      symlinkCreated = true;
    } catch {
      // On Windows without Developer Mode / admin privileges, symlink creation can throw EPERM.
      symlinkCreated = false;
    }

    if (symlinkCreated) {
      const provider = new NodeCredentialProvider();
      try {
        provider.resolveCredentials(
          'local-sym',
          { mode: 'token_file', tokenFilePath: linkPath },
          { layer: 'layer2_local' },
        );
        expect.unreachable('Expected symlink_rejected');
      } catch (err) {
        expect(err).toBeInstanceOf(CredentialProviderError);
        expect((err as CredentialProviderError).code).toBe('symlink_rejected');
      }
    }
  });

  it('resolves mTLS cert, key, and encrypted passphrase and zeroizes all buffers', () => {
    const dir = makeTempDir();
    const passphrase = 'ephemeral-test-passphrase';
    const clientCert = generateEcdsaCert({
      subject: { cn: 'owner-client', ou: 'owner-clients' },
      passphrase,
    });
    const certPath = path.join(dir, 'client.crt');
    const keyPath = path.join(dir, 'client.key');
    fs.writeFileSync(certPath, clientCert.certPem, { mode: 0o644 });
    fs.writeFileSync(keyPath, clientCert.keyPem, { mode: 0o600 });

    const provider = new NodeCredentialProvider({ safeStorage: createMockSafeStorage(true) });
    const encPass = provider.encryptMtlsPassphrase(passphrase);

    const resolved = provider.resolveCredentials(
      'layer3-mtls-node',
      {
        mode: 'mtls',
        certPath,
        keyPath,
        encryptedPassphraseBase64: encPass,
      },
      { layer: 'layer3_discovered' },
    );

    expect(resolved.mode).toBe('mtls');
    expect(resolved.getAuthorizationHeader()).toBeUndefined();
    expect(resolved.mtls).toBeDefined();
    expect(resolved.mtls!.cert.toString('utf8')).toContain('BEGIN CERTIFICATE');
    expect(resolved.mtls!.key.toString('utf8')).toContain('BEGIN ENCRYPTED PRIVATE KEY');
    expect(resolved.mtls!.passphrase!.toString('utf8')).toBe(passphrase);

    const { cert, key, passphrase: passBuf } = resolved.mtls!;
    provider.zeroize();

    expect(cert.every((b) => b === 0)).toBe(true);
    expect(key.every((b) => b === 0)).toBe(true);
    expect(passBuf!.every((b) => b === 0)).toBe(true);
  });

  it('STRICTLY forbids Bearer tokens (safeStorage or token_file) on Layer 3 discovered nodes', () => {
    const dir = makeTempDir();
    const tokenPath = path.join(dir, 'owner-token');
    fs.writeFileSync(tokenPath, `${VALID_OWNER_TOKEN}\n`, { mode: 0o600 });

    const provider = new NodeCredentialProvider({ safeStorage: createMockSafeStorage(true) });
    const encToken = provider.encryptBearerToken(VALID_OWNER_TOKEN);

    for (const auth of [
      { mode: 'safeStorage' as const, encryptedTokenBase64: encToken },
      { mode: 'token_file' as const, tokenFilePath: tokenPath },
    ]) {
      let caught: unknown;
      try {
        provider.resolveCredentials('ephemeral-vm-01', auth, { layer: 'layer3_discovered' });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CredentialProviderError);
      expect((caught as CredentialProviderError).code).toBe('bearer_forbidden_on_layer3');
    }
  });
});
