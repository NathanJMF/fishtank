import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { OWNER_TOKEN_REGEX } from '@fish/protocol';

export type NodeOriginLayer = 'layer1_static' | 'layer2_local' | 'layer3_discovered';

export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

const Base64NonEmptySchema = z
  .string()
  .min(1)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/, 'Expected valid base64');

const SafeFilePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((val) => !val.includes('\0'), 'File path must not contain NUL bytes');

export const SafeStorageAuthConfigSchema = z
  .object({
    mode: z.literal('safeStorage'),
    encryptedTokenBase64: Base64NonEmptySchema,
  })
  .strict();

export const TokenFileAuthConfigSchema = z
  .object({
    mode: z.literal('token_file'),
    tokenFilePath: SafeFilePathSchema,
  })
  .strict();

export const MtlsAuthConfigSchema = z
  .object({
    mode: z.literal('mtls'),
    certPath: SafeFilePathSchema,
    keyPath: SafeFilePathSchema,
    encryptedPassphraseBase64: Base64NonEmptySchema.optional(),
  })
  .strict();

export const NoneAuthConfigSchema = z
  .object({
    mode: z.literal('none'),
  })
  .strict();

export const NodeAuthConfigSchema = z.discriminatedUnion('mode', [
  SafeStorageAuthConfigSchema,
  TokenFileAuthConfigSchema,
  MtlsAuthConfigSchema,
  NoneAuthConfigSchema,
]);

export type SafeStorageAuthConfig = z.infer<typeof SafeStorageAuthConfigSchema>;
export type TokenFileAuthConfig = z.infer<typeof TokenFileAuthConfigSchema>;
export type MtlsAuthConfig = z.infer<typeof MtlsAuthConfigSchema>;
export type NoneAuthConfig = z.infer<typeof NoneAuthConfigSchema>;
export type NodeAuthConfig = z.infer<typeof NodeAuthConfigSchema>;

export type CredentialProviderErrorCode =
  | 'bearer_forbidden_on_layer3'
  | 'safe_storage_unavailable'
  | 'invalid_token_format'
  | 'insecure_file_permissions'
  | 'symlink_rejected'
  | 'not_regular_file'
  | 'file_read_failed'
  | 'file_too_large'
  | 'provider_zeroized'
  | 'auth_not_configured'
  | 'decryption_failed';

export class CredentialProviderError extends Error {
  readonly code: CredentialProviderErrorCode;

  constructor(code: CredentialProviderErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CredentialProviderError';
    this.code = code;
  }
}

export interface SecureFileReadOptions {
  maxBytes?: number;
  enforceOwnerOnlyPosix?: boolean;
  platform?: NodeJS.Platform;
  getuid?: () => number;
}

const DEFAULT_MAX_SECRET_FILE_BYTES = 128 * 1024;

/**
 * Reads a sensitive local file with symlink/junction rejection and POSIX 0600 + uid enforcement.
 * Returns a fresh unpooled `Buffer` (via `Buffer.alloc`) so callers can safely `zeroize()` it
 * without touching Node's shared `Buffer.poolSize` slab.
 */
export function readOwnerOnlyFileBuffer(
  filePath: string,
  options: SecureFileReadOptions = {},
): Buffer {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_SECRET_FILE_BYTES;
  const enforcePosix = options.enforceOwnerOnlyPosix ?? true;
  const platform = options.platform ?? process.platform;
  const getuid = options.getuid ?? (typeof process.getuid === 'function' ? () => process.getuid!() : undefined);

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (err) {
    throw new CredentialProviderError(
      'file_read_failed',
      `Failed to stat credential file: ${(err as Error).message}`,
      { cause: err },
    );
  }

  if (lstat.isSymbolicLink()) {
    throw new CredentialProviderError(
      'symlink_rejected',
      'Refusing to read symbolic link as credential file',
    );
  }

  if (!lstat.isFile()) {
    throw new CredentialProviderError(
      'not_regular_file',
      'Credential path must be a regular file',
    );
  }

  if (lstat.size > maxBytes) {
    throw new CredentialProviderError(
      'file_too_large',
      `Credential file exceeds maximum allowed size (${maxBytes} bytes)`,
    );
  }

  if (platform === 'win32') {
    try {
      const parentReal = fs.realpathSync(path.dirname(filePath));
      const leafReal = fs.realpathSync(filePath);
      const expected = path.join(parentReal, path.basename(filePath));
      if (leafReal.toLowerCase() !== expected.toLowerCase()) {
        throw new CredentialProviderError(
          'symlink_rejected',
          'Refusing to read reparse-point or symlinked credential file',
        );
      }
    } catch (err) {
      if (err instanceof CredentialProviderError) {
        throw err;
      }
      throw new CredentialProviderError(
        'file_read_failed',
        `Failed to resolve credential file realpath: ${(err as Error).message}`,
        { cause: err },
      );
    }
  } else if (enforcePosix) {
    if ((lstat.mode & 0o077) !== 0) {
      throw new CredentialProviderError(
        'insecure_file_permissions',
        `Credential file must be owner-only (0600 or stricter), found mode 0${(lstat.mode & 0o777).toString(8)}`,
      );
    }
    if (getuid && lstat.uid !== getuid()) {
      throw new CredentialProviderError(
        'insecure_file_permissions',
        'Credential file is not owned by the current user',
      );
    }
  }

  const openFlags =
    fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);

  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, openFlags);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw new CredentialProviderError(
        'not_regular_file',
        'Opened credential descriptor is not a regular file',
      );
    }
    if (fstat.size > maxBytes) {
      throw new CredentialProviderError(
        'file_too_large',
        `Credential file exceeds maximum allowed size (${maxBytes} bytes)`,
      );
    }
    if (platform !== 'win32' && enforcePosix) {
      if ((fstat.mode & 0o077) !== 0) {
        throw new CredentialProviderError(
          'insecure_file_permissions',
          `Credential file must be owner-only (0600 or stricter), found mode 0${(fstat.mode & 0o777).toString(8)}`,
        );
      }
      if (getuid && fstat.uid !== getuid()) {
        throw new CredentialProviderError(
          'insecure_file_permissions',
          'Credential file is not owned by the current user',
        );
      }
    }

    // Allocate an unpooled exact-length Buffer so zeroize() never touches Node's shared slab.
    const out = Buffer.allocUnsafeSlow(fstat.size);
    let offset = 0;
    while (offset < fstat.size) {
      const read = fs.readSync(fd, out, offset, fstat.size - offset, offset);
      if (read === 0) {
        break;
      }
      offset += read;
    }
    return offset === fstat.size ? out : out.subarray(0, offset);
  } catch (err) {
    if (err instanceof CredentialProviderError) {
      throw err;
    }
    const errno = (err as NodeJS.ErrnoException).code;
    if (errno === 'ELOOP') {
      throw new CredentialProviderError(
        'symlink_rejected',
        'Refusing to open symbolic link as credential file',
        { cause: err },
      );
    }
    throw new CredentialProviderError(
      'file_read_failed',
      `Failed to read credential file: ${(err as Error).message}`,
      { cause: err },
    );
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error after read
      }
    }
  }
}

function toUnpooledBuffer(value: string): Buffer {
  const byteLen = Buffer.byteLength(value, 'utf8');
  const buf = Buffer.allocUnsafeSlow(byteLen);
  buf.write(value, 0, byteLen, 'utf8');
  return buf;
}

export interface ResolvedMtlsMaterial {
  readonly cert: Buffer;
  readonly key: Buffer;
  readonly passphrase?: Buffer;
}

export interface ResolvedNodeCredentials {
  readonly nodeId: string;
  readonly mode: 'bearer' | 'mtls';
  readonly layer: NodeOriginLayer;
  readonly mtls?: ResolvedMtlsMaterial;
  getBearerTokenBuffer(): Buffer | null;
  getAuthorizationHeader(): string | undefined;
  isZeroized(): boolean;
  zeroize(): void;
}

export interface NodeCredentialProviderOptions {
  safeStorage?: SafeStorageAdapter;
  fileReadOptions?: SecureFileReadOptions;
}

/**
 * Main-process credential broker for `@fishtank/node-client`.
 *
 * Supports all three v0.2.0 auth modes:
 * - `safeStorage`: Electron `safeStorage`-encrypted Owner Bearer tokens (`fown_<64-hex>`)
 * - `token_file`: owner-only (`0600` + symlink-checked) local `~/.fish/owner-token`
 * - `mtls`: dedicated Owner Client CA cert + key + optional `safeStorage`-encrypted passphrase
 *
 * Security invariants:
 * - Explicitly forbids Bearer tokens on Layer 3 auto-discovered nodes.
 * - Allocates sensitive material in unpooled Buffers and overwrites them in RAM on `zeroize()`.
 */
export class NodeCredentialProvider {
  private readonly safeStorage?: SafeStorageAdapter;
  private readonly fileReadOptions?: SecureFileReadOptions;
  private readonly heldBuffersByNode = new Map<string, Set<Buffer>>();
  private readonly heldCredentialsByNode = new Map<string, Set<ResolvedNodeCredentials>>();
  private zeroized = false;

  constructor(options: NodeCredentialProviderOptions = {}) {
    this.safeStorage = options.safeStorage;
    this.fileReadOptions = options.fileReadOptions;
  }

  isZeroized(): boolean {
    return this.zeroized;
  }

  /**
   * Encrypts an Owner Bearer token (`fown_<64-hex>`) using the injected `safeStorage` adapter.
   * Returns a base64 ciphertext string safe to persist in `~/.fishtank/nodes.json`.
   */
  encryptBearerToken(plainToken: string): string {
    this.assertNotZeroized();
    const trimmed = plainToken.trim();
    if (!OWNER_TOKEN_REGEX.test(trimmed)) {
      throw new CredentialProviderError(
        'invalid_token_format',
        'Owner Bearer token must match fown_<64 lowercase hex chars>',
      );
    }
    const adapter = this.requireSafeStorage();
    const encrypted = adapter.encryptString(trimmed);
    return encrypted.toString('base64');
  }

  /**
   * Encrypts an mTLS client key passphrase using the injected `safeStorage` adapter.
   */
  encryptMtlsPassphrase(passphrase: string): string {
    this.assertNotZeroized();
    if (passphrase.length === 0) {
      throw new CredentialProviderError(
        'invalid_token_format',
        'mTLS key passphrase must not be empty',
      );
    }
    const adapter = this.requireSafeStorage();
    const encrypted = adapter.encryptString(passphrase);
    return encrypted.toString('base64');
  }

  /**
   * Resolves credentials for a target Fish node, enforcing Layer 3 zero-Bearer isolation.
   */
  resolveCredentials(
    nodeId: string,
    auth: NodeAuthConfig,
    options: { layer: NodeOriginLayer },
  ): ResolvedNodeCredentials {
    this.assertNotZeroized();
    const parsedAuth = NodeAuthConfigSchema.parse(auth);

    // Explicit guard: NEVER send Bearer tokens to Layer 3 auto-discovered nodes.
    if (
      options.layer === 'layer3_discovered' &&
      (parsedAuth.mode === 'safeStorage' || parsedAuth.mode === 'token_file')
    ) {
      throw new CredentialProviderError(
        'bearer_forbidden_on_layer3',
        `Bearer authentication (${parsedAuth.mode}) is strictly forbidden for Layer 3 auto-discovered node "${nodeId}"`,
      );
    }

    if (parsedAuth.mode === 'none') {
      throw new CredentialProviderError(
        'auth_not_configured',
        `Node "${nodeId}" has no configured authentication material`,
      );
    }

    if (parsedAuth.mode === 'safeStorage') {
      const adapter = this.requireSafeStorage();
      const encryptedBuf = Buffer.from(parsedAuth.encryptedTokenBase64, 'base64');
      let decrypted: string;
      try {
        decrypted = adapter.decryptString(encryptedBuf).trim();
      } catch (err) {
        throw new CredentialProviderError(
          'decryption_failed',
          `Failed to decrypt safeStorage token for node "${nodeId}": ${(err as Error).message}`,
          { cause: err },
        );
      } finally {
        encryptedBuf.fill(0);
      }

      if (!OWNER_TOKEN_REGEX.test(decrypted)) {
        throw new CredentialProviderError(
          'invalid_token_format',
          `Decrypted token for node "${nodeId}" does not match fown_<64-hex>`,
        );
      }

      const tokenBuf = toUnpooledBuffer(decrypted);
      return this.registerResolved(nodeId, this.createBearerHandle(nodeId, options.layer, tokenBuf), [
        tokenBuf,
      ]);
    }

    if (parsedAuth.mode === 'token_file') {
      const rawBuf = readOwnerOnlyFileBuffer(parsedAuth.tokenFilePath, this.fileReadOptions);
      let trimmed: string;
      try {
        trimmed = rawBuf.toString('utf8').trim();
      } finally {
        rawBuf.fill(0);
      }

      if (!OWNER_TOKEN_REGEX.test(trimmed)) {
        throw new CredentialProviderError(
          'invalid_token_format',
          `Owner token file for node "${nodeId}" does not contain a valid fown_<64-hex> token`,
        );
      }

      const tokenBuf = toUnpooledBuffer(trimmed);
      return this.registerResolved(nodeId, this.createBearerHandle(nodeId, options.layer, tokenBuf), [
        tokenBuf,
      ]);
    }

    // parsedAuth.mode === 'mtls'
    const certBuf = readOwnerOnlyFileBuffer(parsedAuth.certPath, {
      ...this.fileReadOptions,
      // Client cert is public; key file must remain strictly owner-only.
      enforceOwnerOnlyPosix: false,
    });
    let keyBuf: Buffer;
    try {
      keyBuf = readOwnerOnlyFileBuffer(parsedAuth.keyPath, this.fileReadOptions);
    } catch (err) {
      certBuf.fill(0);
      throw err;
    }

    let passphraseBuf: Buffer | undefined;
    if (parsedAuth.encryptedPassphraseBase64) {
      const adapter = this.requireSafeStorage();
      const encryptedPassBuf = Buffer.from(parsedAuth.encryptedPassphraseBase64, 'base64');
      try {
        const plainPass = adapter.decryptString(encryptedPassBuf);
        passphraseBuf = toUnpooledBuffer(plainPass);
      } catch (err) {
        certBuf.fill(0);
        keyBuf.fill(0);
        throw new CredentialProviderError(
          'decryption_failed',
          `Failed to decrypt mTLS key passphrase for node "${nodeId}": ${(err as Error).message}`,
          { cause: err },
        );
      } finally {
        encryptedPassBuf.fill(0);
      }
    }

    const buffers: Buffer[] = [certBuf, keyBuf];
    if (passphraseBuf) {
      buffers.push(passphraseBuf);
    }

    const mtlsMaterial: ResolvedMtlsMaterial = passphraseBuf
      ? { cert: certBuf, key: keyBuf, passphrase: passphraseBuf }
      : { cert: certBuf, key: keyBuf };

    const handle = this.createMtlsHandle(nodeId, options.layer, mtlsMaterial, buffers);
    return this.registerResolved(nodeId, handle, buffers);
  }

  /**
   * Zeroizes and releases all credential buffers held for a single node.
   */
  zeroizeNode(nodeId: string): void {
    const handles = this.heldCredentialsByNode.get(nodeId);
    if (handles) {
      for (const handle of handles) {
        handle.zeroize();
      }
      this.heldCredentialsByNode.delete(nodeId);
    }
    const buffers = this.heldBuffersByNode.get(nodeId);
    if (buffers) {
      for (const buf of buffers) {
        buf.fill(0);
      }
      this.heldBuffersByNode.delete(nodeId);
    }
  }

  /**
   * Overwrites all held credential buffers in RAM and marks this provider as zeroized.
   */
  zeroize(): void {
    for (const nodeId of [...this.heldCredentialsByNode.keys()]) {
      this.zeroizeNode(nodeId);
    }
    for (const buffers of this.heldBuffersByNode.values()) {
      for (const buf of buffers) {
        buf.fill(0);
      }
    }
    this.heldBuffersByNode.clear();
    this.heldCredentialsByNode.clear();
    this.zeroized = true;
  }

  private assertNotZeroized(): void {
    if (this.zeroized) {
      throw new CredentialProviderError(
        'provider_zeroized',
        'Credential provider has been zeroized and cannot resolve credentials',
      );
    }
  }

  private requireSafeStorage(): SafeStorageAdapter {
    if (!this.safeStorage || !this.safeStorage.isEncryptionAvailable()) {
      throw new CredentialProviderError(
        'safe_storage_unavailable',
        'Electron safeStorage encryption is unavailable; refusing plaintext fallback',
      );
    }
    return this.safeStorage;
  }

  private registerResolved(
    nodeId: string,
    handle: ResolvedNodeCredentials,
    buffers: Buffer[],
  ): ResolvedNodeCredentials {
    let bufSet = this.heldBuffersByNode.get(nodeId);
    if (!bufSet) {
      bufSet = new Set();
      this.heldBuffersByNode.set(nodeId, bufSet);
    }
    for (const buf of buffers) {
      bufSet.add(buf);
    }

    let handleSet = this.heldCredentialsByNode.get(nodeId);
    if (!handleSet) {
      handleSet = new Set();
      this.heldCredentialsByNode.set(nodeId, handleSet);
    }
    handleSet.add(handle);

    return handle;
  }

  private createBearerHandle(
    nodeId: string,
    layer: NodeOriginLayer,
    tokenBuf: Buffer,
  ): ResolvedNodeCredentials {
    let cleared = false;
    return {
      nodeId,
      mode: 'bearer',
      layer,
      getBearerTokenBuffer(): Buffer | null {
        if (cleared || layer === 'layer3_discovered') {
          return null;
        }
        return tokenBuf;
      },
      getAuthorizationHeader(): string | undefined {
        if (cleared || layer === 'layer3_discovered') {
          return undefined;
        }
        return `Bearer ${tokenBuf.toString('utf8')}`;
      },
      isZeroized(): boolean {
        return cleared;
      },
      zeroize(): void {
        if (!cleared) {
          tokenBuf.fill(0);
          cleared = true;
        }
      },
    };
  }

  private createMtlsHandle(
    nodeId: string,
    layer: NodeOriginLayer,
    mtls: ResolvedMtlsMaterial,
    buffers: Buffer[],
  ): ResolvedNodeCredentials {
    let cleared = false;
    return {
      nodeId,
      mode: 'mtls',
      layer,
      mtls,
      getBearerTokenBuffer(): Buffer | null {
        return null;
      },
      getAuthorizationHeader(): string | undefined {
        return undefined;
      },
      isZeroized(): boolean {
        return cleared;
      },
      zeroize(): void {
        if (!cleared) {
          for (const buf of buffers) {
            buf.fill(0);
          }
          cleared = true;
        }
      },
    };
  }
}
