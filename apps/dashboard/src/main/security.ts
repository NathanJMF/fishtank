/**
 * Pre-ready Electron / Node startup security guards for `@fishtank/dashboard`.
 */

export const FORBIDDEN_PROCESS_FLAGS = [
  '--remote-debugging-port',
  '--remote-debugging-pipe',
  '--inspect',
  '--inspect-brk',
  '--inspect-port',
  '--inspect-publish-uid',
  '--remote-allow-origins',
  '--disable-web-security',
  '--ignore-certificate-errors',
] as const;

export class UnsafeProcessArgvError extends Error {
  readonly code = 'unsafe_process_argv' as const;
  readonly flag: string;

  constructor(flag: string) {
    super(`Refusing to start Fishtank Dashboard with forbidden security/debug flag: ${flag}`);
    this.name = 'UnsafeProcessArgvError';
    this.flag = flag;
  }
}

/**
 * Fail-closed pre-ready check rejecting dangerous Chromium & Node.js debugging/security-bypass
 * command-line arguments in `process.argv`.
 *
 * Matches exact flags (`--inspect`), `=value` assignments (`--remote-debugging-port=9222`),
 * and single-dash / case variants (`-inspect`, `--DISABLE-WEB-SECURITY`).
 */
export function assertSafeProcessArgv(argv: readonly string[]): void {
  for (let i = 1; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw || typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed.startsWith('-')) {
      continue;
    }
    const eqIndex = trimmed.indexOf('=');
    const flagPart = (eqIndex === -1 ? trimmed : trimmed.slice(0, eqIndex)).toLowerCase();
    const normalized = flagPart.startsWith('--') ? flagPart : `-${flagPart}`;

    for (const forbidden of FORBIDDEN_PROCESS_FLAGS) {
      if (normalized === forbidden) {
        throw new UnsafeProcessArgvError(raw);
      }
    }
  }
}
