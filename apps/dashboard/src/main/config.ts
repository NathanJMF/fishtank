import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_ALLOWED_NODE_CIDRS,
  Layer3DiscoveryConfigSchema,
  StaticNodeEntrySchema,
  StaticNodesFileSchema,
  getDefaultStaticNodesPath,
  readOwnerOnlyFileBuffer,
  type Layer3DiscoveryConfig,
  type SafeStorageAdapter,
  type SecureFileReadOptions,
  type StaticNodeEntry,
  type StaticNodesFile,
} from '@fishtank/node-client';
import type { DashboardPreferences, GridDensity } from './types.js';

export const GridDensitySchema = z.enum(['2x2', '3x2', '3x3', '4x3']);

export const DashboardPreferencesFileSchema = z
  .object({
    version: z.literal(1).default(1),
    density: GridDensitySchema.default('3x2'),
    pinnedTileKeys: z.array(z.string().min(1).max(200)).max(200).default([]),
  })
  .strict();

export type DashboardPreferencesFile = z.infer<typeof DashboardPreferencesFileSchema>;

export interface LoadedDashboardConfig {
  readonly nodesPath: string;
  readonly preferencesPath: string;
  readonly nodesFile: StaticNodesFile;
  readonly preferences: DashboardPreferences;
}

export interface ConfigStoreOptions {
  readonly homeDir?: string;
  readonly nodesPath?: string;
  readonly preferencesPath?: string;
  readonly fileReadOptions?: SecureFileReadOptions;
  readonly platform?: NodeJS.Platform;
  readonly safeStorage?: SafeStorageAdapter;
}

export function getDefaultPreferencesPath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.fishtank', 'preferences.json');
}

function assertNotSymlinkIfExists(filePath: string, platform: NodeJS.Platform): void {
  if (!fs.existsSync(filePath)) {
    return;
  }
  const lstat = fs.lstatSync(filePath);
  if (lstat.isSymbolicLink()) {
    throw new Error(`Refusing to access symbolic link at ${filePath}`);
  }
  if (!lstat.isFile()) {
    throw new Error(`Expected regular file at ${filePath}`);
  }
  if (platform === 'win32') {
    const parentReal = fs.realpathSync(path.dirname(filePath));
    const leafReal = fs.realpathSync(filePath);
    const expected = path.join(parentReal, path.basename(filePath));
    if (leafReal.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(`Refusing to access reparse point at ${filePath}`);
    }
  }
}

export function buildWindowsIcaclsArgs(
  targetPath: string,
  isDirectory: boolean,
  principal: string = os.userInfo().username,
): string[] {
  const permission = isDirectory ? `${principal}:(OI)(CI)F` : `${principal}:F`;
  return [targetPath, '/inheritance:r', '/grant:r', permission];
}

function tightenOwnerOnlyPermissions(
  targetPath: string,
  platform: NodeJS.Platform,
  isDirectory = false,
): void {
  if (platform === 'win32') {
    try {
      execFileSync('icacls', buildWindowsIcaclsArgs(targetPath, isDirectory), {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      // Best-effort NTFS ACL hardening when icacls is restricted.
    }
  } else {
    try {
      fs.chmodSync(targetPath, isDirectory ? 0o700 : 0o600);
    } catch {
      // Best-effort POSIX owner-only permission tightening.
    }
  }
}

/**
 * Atomically writes an owner-only JSON configuration file (`0600` POSIX / `icacls` Windows),
 * rejecting symlinks/reparse points on both the parent directory and target file.
 */
export function writeOwnerOnlyJsonFile(
  filePath: string,
  data: unknown,
  platform: NodeJS.Platform = process.platform,
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const dirStat = fs.lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Refusing to write into non-directory or symlinked config directory ${dir}`);
  }
  tightenOwnerOnlyPermissions(dir, platform, true);

  assertNotSymlinkIfExists(filePath, platform);

  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
  tightenOwnerOnlyPermissions(tmpPath, platform, false);
  fs.renameSync(tmpPath, filePath);
  tightenOwnerOnlyPermissions(filePath, platform, false);
}

/**
 * Manages `~/.fishtank/nodes.json` (strictly compatible with `@fishtank/node-client`'s
 * `StaticNodesFileSchema`) and `~/.fishtank/preferences.json` (UI density & pinned tiles).
 */
export class DashboardConfigStore {
  readonly nodesPath: string;
  readonly preferencesPath: string;
  private readonly fileReadOptions?: SecureFileReadOptions;
  private readonly platform: NodeJS.Platform;
  private readonly safeStorage?: SafeStorageAdapter;

  constructor(options: ConfigStoreOptions = {}) {
    const home = options.homeDir ?? os.homedir();
    this.nodesPath = options.nodesPath ?? getDefaultStaticNodesPath(home);
    this.preferencesPath = options.preferencesPath ?? getDefaultPreferencesPath(home);
    this.fileReadOptions = options.fileReadOptions;
    this.platform = options.platform ?? process.platform;
    this.safeStorage = options.safeStorage;
  }

  isSafeStorageAvailable(): boolean {
    return Boolean(this.safeStorage?.isEncryptionAvailable());
  }

  load(): LoadedDashboardConfig {
    const nodesFile = this.loadNodesFile();
    const preferences = this.loadPreferences();
    return {
      nodesPath: this.nodesPath,
      preferencesPath: this.preferencesPath,
      nodesFile,
      preferences,
    };
  }

  loadNodesFile(): StaticNodesFile {
    if (!fs.existsSync(this.nodesPath)) {
      return {
        version: 1,
        nodes: [],
        allowedNodeCidrs: [...DEFAULT_ALLOWED_NODE_CIDRS],
      };
    }

    const buf = readOwnerOnlyFileBuffer(this.nodesPath, {
      maxBytes: 1024 * 1024,
      platform: this.platform,
      ...this.fileReadOptions,
    });
    let text: string;
    try {
      text = buf.toString('utf8');
    } finally {
      buf.fill(0);
    }

    const parsed = StaticNodesFileSchema.parse(JSON.parse(text));
    return {
      ...parsed,
      allowedNodeCidrs: parsed.allowedNodeCidrs ?? [...DEFAULT_ALLOWED_NODE_CIDRS],
    };
  }

  saveNodesFile(file: StaticNodesFile): StaticNodesFile {
    const validated = StaticNodesFileSchema.parse(file);
    writeOwnerOnlyJsonFile(this.nodesPath, validated, this.platform);
    return validated;
  }

  upsertStaticNode(entry: StaticNodeEntry): StaticNodesFile {
    const validatedEntry = StaticNodeEntrySchema.parse(entry);
    const current = this.loadNodesFile();
    const filtered = current.nodes.filter((n) => n.nodeId !== validatedEntry.nodeId);
    const next: StaticNodesFile = {
      ...current,
      nodes: [...filtered, validatedEntry],
    };
    return this.saveNodesFile(next);
  }

  removeStaticNode(nodeId: string): StaticNodesFile {
    const current = this.loadNodesFile();
    const next: StaticNodesFile = {
      ...current,
      nodes: current.nodes.filter((n) => n.nodeId !== nodeId),
    };
    return this.saveNodesFile(next);
  }

  updateDiscoveryConfig(discovery: Layer3DiscoveryConfig): StaticNodesFile {
    const validatedDiscovery = Layer3DiscoveryConfigSchema.parse(discovery);
    const current = this.loadNodesFile();
    return this.saveNodesFile({
      ...current,
      discovery: validatedDiscovery,
    });
  }

  loadPreferences(): DashboardPreferences {
    if (!fs.existsSync(this.preferencesPath)) {
      return {
        density: '3x2',
        pinnedTileKeys: [],
      };
    }

    const buf = readOwnerOnlyFileBuffer(this.preferencesPath, {
      maxBytes: 256 * 1024,
      platform: this.platform,
      ...this.fileReadOptions,
    });
    let text: string;
    try {
      text = buf.toString('utf8');
    } finally {
      buf.fill(0);
    }

    const parsed = DashboardPreferencesFileSchema.parse(JSON.parse(text));
    return {
      density: parsed.density,
      pinnedTileKeys: [...parsed.pinnedTileKeys],
    };
  }

  savePreferences(patch: Partial<DashboardPreferences>): DashboardPreferences {
    const current = this.loadPreferences();
    const merged: DashboardPreferencesFile = DashboardPreferencesFileSchema.parse({
      version: 1,
      density: (patch.density ?? current.density) as GridDensity,
      pinnedTileKeys: patch.pinnedTileKeys ?? current.pinnedTileKeys,
    });
    writeOwnerOnlyJsonFile(this.preferencesPath, merged, this.platform);
    return {
      density: merged.density,
      pinnedTileKeys: [...merged.pinnedTileKeys],
    };
  }
}
