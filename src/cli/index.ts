import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isPassphraseConfigured, loadConfig, type AppConfig } from '../config/env.js';
import { SqliteSafetyStore } from '../adapters/storage/sqlite-safety-store.js';
import { SafetyEngine } from '../domain/safety/safety-engine.js';
import { FlowSessionRunner } from '../adapters/flow/flow-session.runner.js';
import { FlowProjectService } from '../adapters/flow/flow-project.service.js';
import { FlowLibraryService } from '../adapters/flow/flow-library.service.js';
import { loadSelectors } from '../adapters/cdp/selectors-loader.js';
import { computeToolCatalogDigest } from '../mcp/schemas.js';
import { evaluateL1Risk, sanitizeUntrustedText, wrapContextProvenance } from '../domain/safety/sanitizer.js';
import { FlowError } from '../domain/errors/index.js';

export const CLI_VERSION = '1.1.0';

export const CLI_EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  INVALID_USAGE: 2,
  CDP_UNREACHABLE: 3,
  SAFETY_OR_AUTH_BLOCK: 4,
} as const;

export type CliExitCode = (typeof CLI_EXIT_CODES)[keyof typeof CLI_EXIT_CODES];

const DEFAULT_AX_ROLES = [
  'button',
  'menuitem',
  'menuitemradio',
  'dialog',
  'menu',
  'textbox',
  'tab',
  'radio',
  'option',
] as const;

export interface ParsedCliInvocation {
  command: string;
  help: boolean;
  version: boolean;
  compact: boolean;
  limit?: number;
  offset?: number;
  includeUrls: boolean;
  roles?: string[];
  match?: string;
}

export interface CliRunDeps {
  config?: AppConfig;
  store?: SqliteSafetyStore;
  safety?: SafetyEngine;
  runner?: FlowSessionRunner;
}

export interface CliRunResult {
  exitCode: CliExitCode;
  stdout?: string;
  stderr?: string;
}

const COMMAND_DOCS: Record<string, { summary: string; flags: string[] }> = {
  health: {
    summary: 'Verify Chrome 9222 CDP reachability, Flow tab presence, auth state, Circuit Breaker, and quotas.',
    flags: ['--compact'],
  },
  safety: {
    summary: 'Inspect Kill-Switch, Circuit Breaker, hourly/daily quotas, Hash Chain status, and recent audit log.',
    flags: ['--compact'],
  },
  inspect: {
    summary: 'Inspect active Google Flow project title, URL, projectId, Agent mode, and visible settings.',
    flags: ['--compact'],
  },
  projects: {
    summary: 'List visible Google Flow projects on the current page (Context Provenance sanitized).',
    flags: ['--compact'],
  },
  library: {
    summary: 'List assets in the active Google Flow project library with optional pagination.',
    flags: ['--limit <1..100>', '--offset <0..N>', '--no-urls', '--compact'],
  },
  'verify-audit': {
    summary: 'Cryptographically verify the append-only SHA-256 Hash Chain of the SQLite audit_log.',
    flags: ['--compact'],
  },
  doctor: {
    summary: 'Run local diagnostics (selectors validity, audit chain, catalog digest, safety configuration).',
    flags: ['--compact'],
  },
  'ax-controls': {
    summary: 'Inspect interactive Accessibility Tree controls (L1-sanitized) to maintain config/selectors.json.',
    flags: ['--role <csv>', '--match <substring>', '--limit <1..500>', '--compact'],
  },
};

function parsePositiveInt(raw: string, flagName: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new CliUsageError(`Flag ${flagName} must be an integer between ${min} and ${max}. Received: '${raw}'.`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new CliUsageError(`Flag ${flagName} must be between ${min} and ${max}. Received: ${value}.`);
  }
  return value;
}

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export function buildHelpPayload(command?: string): Record<string, unknown> {
  if (command && COMMAND_DOCS[command]) {
    return {
      name: 'google-flow-cli',
      version: CLI_VERSION,
      mode: 'READ_ONLY_DIAGNOSTIC',
      command,
      ...COMMAND_DOCS[command],
      exitCodes: CLI_EXIT_CODES,
    };
  }
  return {
    name: 'google-flow-cli',
    version: CLI_VERSION,
    mode: 'READ_ONLY_DIAGNOSTIC',
    usage: 'pnpm run cli -- <command> [flags]',
    globalFlags: ['--help (-h)', '--version (-v)', '--compact'],
    commands: COMMAND_DOCS,
    exitCodes: CLI_EXIT_CODES,
    securityNote:
      'CLI is strictly read-only. All mutating operations must run through the MCP server under 7-layer MRTR HITL security.',
  };
}

export function parseCliArgs(argv: string[]): ParsedCliInvocation {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
        compact: { type: 'boolean', default: false },
        limit: { type: 'string' },
        offset: { type: 'string' },
        'no-urls': { type: 'boolean', default: false },
        role: { type: 'string' },
        match: { type: 'string' },
      },
    });
  } catch (err) {
    throw new CliUsageError(err instanceof Error ? err.message : 'Invalid CLI arguments.');
  }

  const values = parsed.values;
  const positionalCommand = parsed.positionals[0];
  const help = Boolean(values.help) || positionalCommand === 'help';
  const version = Boolean(values.version);
  const compact = Boolean(values.compact);

  if (parsed.positionals.length > 1 && positionalCommand !== 'help') {
    throw new CliUsageError(`Unexpected extra positional arguments: ${parsed.positionals.slice(1).join(' ')}`);
  }

  const command =
    positionalCommand === 'help'
      ? parsed.positionals[1] ?? 'help'
      : positionalCommand ?? (help ? 'help' : 'health');

  if (help || version) {
    return {
      command,
      help,
      version,
      compact,
      includeUrls: true,
    };
  }

  if (!COMMAND_DOCS[command]) {
    throw new CliUsageError(
      `Unknown command '${command}'. Valid commands: ${Object.keys(COMMAND_DOCS).join(', ')}.`,
    );
  }

  let limit: number | undefined;
  let offset: number | undefined;
  let roles: string[] | undefined;
  let match: string | undefined;
  const noUrls = Boolean(values['no-urls']);

  if (typeof values.limit === 'string') {
    if (command === 'library') {
      limit = parsePositiveInt(values.limit, '--limit', 1, 100);
    } else if (command === 'ax-controls') {
      limit = parsePositiveInt(values.limit, '--limit', 1, 500);
    } else {
      throw new CliUsageError(`Flag --limit is only supported for 'library' and 'ax-controls'.`);
    }
  }

  if (typeof values.offset === 'string') {
    if (command !== 'library') {
      throw new CliUsageError(`Flag --offset is only supported for 'library'.`);
    }
    offset = parsePositiveInt(values.offset, '--offset', 0, 100_000);
  }

  if (noUrls && command !== 'library') {
    throw new CliUsageError(`Flag --no-urls is only supported for 'library'.`);
  }

  if (typeof values.role === 'string') {
    if (command !== 'ax-controls') {
      throw new CliUsageError(`Flag --role is only supported for 'ax-controls'.`);
    }
    roles = values.role
      .split(',')
      .map((r) => r.trim().toLowerCase())
      .filter(Boolean);
    if (roles.length === 0) {
      throw new CliUsageError(`Flag --role requires at least one non-empty role name.`);
    }
  }

  if (typeof values.match === 'string') {
    if (command !== 'ax-controls') {
      throw new CliUsageError(`Flag --match is only supported for 'ax-controls'.`);
    }
    const trimmed = values.match.trim();
    if (!trimmed) {
      throw new CliUsageError(`Flag --match requires a non-empty substring.`);
    }
    match = trimmed;
  }

  return {
    command,
    help: false,
    version: false,
    compact,
    limit,
    offset,
    includeUrls: !noUrls,
    roles,
    match,
  };
}

function formatJson(payload: unknown, compact: boolean): string {
  return compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2);
}

export async function runCli(argv: string[], deps: CliRunDeps = {}): Promise<CliRunResult> {
  let invocation: ParsedCliInvocation;
  try {
    invocation = parseCliArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid CLI usage.';
    return {
      exitCode: CLI_EXIT_CODES.INVALID_USAGE,
      stderr: formatJson(
        {
          error: true,
          code: 'INVALID_USAGE',
          exitCode: CLI_EXIT_CODES.INVALID_USAGE,
          message,
          hint: 'Run "pnpm run cli -- --help" to list valid commands and flags.',
        },
        false,
      ),
    };
  }

  if (invocation.version) {
    return {
      exitCode: CLI_EXIT_CODES.OK,
      stdout: formatJson(
        {
          name: 'google-flow-cli',
          version: CLI_VERSION,
          catalogDigest: computeToolCatalogDigest(),
        },
        invocation.compact,
      ),
    };
  }

  if (invocation.help) {
    const targetCmd = invocation.command !== 'help' ? invocation.command : undefined;
    return {
      exitCode: CLI_EXIT_CODES.OK,
      stdout: formatJson(buildHelpPayload(targetCmd), invocation.compact),
    };
  }

  const config = deps.config ?? loadConfig();
  const ownsStore = !deps.store;
  const store = deps.store ?? new SqliteSafetyStore(config.dbPath);
  const safety = deps.safety ?? new SafetyEngine(config, store);
  const runner = deps.runner ?? new FlowSessionRunner(config, safety);
  const projects = new FlowProjectService();
  const library = new FlowLibraryService(safety.pacer);

  try {
    let output: unknown;
    let exitCode: CliExitCode = CLI_EXIT_CODES.OK;

    switch (invocation.command) {
      case 'health': {
        const health = await runner.checkHealth();
        output = health;
        const cb = health.circuitBreaker as { isOpen?: boolean } | undefined;
        if (health.cdpReachable === false) {
          exitCode = CLI_EXIT_CODES.CDP_UNREACHABLE;
        } else if (health.authRedirectDetected === true || cb?.isOpen === true) {
          exitCode = CLI_EXIT_CODES.SAFETY_OR_AUTH_BLOCK;
        }
        break;
      }
      case 'safety': {
        const status = safety.getSafetyStatus();
        output = status;
        const cb = status.circuitBreaker as { isOpen?: boolean } | undefined;
        const chain = status.auditChain as { valid?: boolean } | undefined;
        if (cb?.isOpen === true || chain?.valid === false) {
          exitCode = CLI_EXIT_CODES.SAFETY_OR_AUTH_BLOCK;
        }
        break;
      }
      case 'inspect':
        output = await runner.withSession((ctx) => projects.inspectCurrentProject(ctx));
        break;
      case 'projects':
        output = await runner.withSession((ctx) => projects.listProjects(ctx));
        break;
      case 'library':
        output = await runner.withSession((ctx) =>
          library.listLibraryAssets(ctx, {
            limit: invocation.limit ?? 20,
            offset: invocation.offset ?? 0,
            includeUrls: invocation.includeUrls,
          }),
        );
        break;
      case 'verify-audit': {
        const verification = store.verifyAuditChain();
        output = {
          dbPath: config.dbPath,
          ...verification,
        };
        if (!verification.valid) {
          exitCode = CLI_EXIT_CODES.SAFETY_OR_AUTH_BLOCK;
        }
        break;
      }
      case 'doctor': {
        const selectorsLoaded = existsSync(config.selectorsPath);
        let selectorsValid = false;
        let controlCount = 0;
        if (selectorsLoaded) {
          const sel = loadSelectors(config.selectorsPath);
          controlCount = Object.keys(sel.controls).length;
          selectorsValid = controlCount > 0;
        }
        const auditChain = store.verifyAuditChain();
        const catalogDigest = computeToolCatalogDigest();
        const circuitBreaker = safety.getCircuitBreakerState();
        const ok = selectorsValid && auditChain.valid && !circuitBreaker.isOpen;
        output = {
          ok,
          version: CLI_VERSION,
          cdpUrl: config.cdpUrl,
          liveMutationsEnabled: config.liveMutationsEnabled,
          passphraseConfigured: isPassphraseConfigured(config.actionConfirmationPassphrase),
          dedicatedMrtrSecretConfigured: Boolean(process.env.FLOW_MRTR_HMAC_SECRET?.trim()),
          selectors: {
            path: config.selectorsPath,
            valid: selectorsValid,
            controlCount,
          },
          auditChain,
          catalogDigest,
          circuitBreaker,
          quota: safety.getQuotaSnapshot(),
        };
        if (!ok) {
          exitCode = CLI_EXIT_CODES.SAFETY_OR_AUTH_BLOCK;
        }
        break;
      }
      case 'ax-controls': {
        const allowedRoles = new Set(invocation.roles ?? DEFAULT_AX_ROLES);
        const matchLower = invocation.match?.toLowerCase();
        const limit = invocation.limit ?? 100;

        output = await runner.withSession(async (ctx) => {
          const nodes = await ctx.ax.getAXNodes();
          let l1MaxRisk = 0;

          const matchedControls = nodes
            .filter((n) => allowedRoles.has(n.role.toLowerCase()))
            .map((n) => {
              const nameRisk = evaluateL1Risk(n.name);
              const descRisk = evaluateL1Risk(n.description);
              const nodeRisk = Math.max(nameRisk.score, descRisk.score);
              if (nodeRisk > l1MaxRisk) l1MaxRisk = nodeRisk;

              const safeName = sanitizeUntrustedText(n.name);
              const safeDescription = n.description ? sanitizeUntrustedText(n.description) : undefined;
              return {
                role: n.role,
                name: safeName,
                description: safeDescription,
                disabled: n.disabled || undefined,
                expanded: n.expanded ?? undefined,
                pressed: n.pressed ?? undefined,
                checked: n.checked ?? undefined,
              };
            })
            .filter((c) => {
              if (!matchLower) return true;
              return (
                c.name.toLowerCase().includes(matchLower) ||
                (c.description?.toLowerCase().includes(matchLower) ?? false)
              );
            });

          const sliced = matchedControls.slice(0, limit);
          const summaryLines = sliced.map((c) => `[${c.role}] ${c.name}${c.description ? ` (${c.description})` : ''}`);

          return {
            url: ctx.cdp.getTarget().url,
            totalMatched: matchedControls.length,
            returned: sliced.length,
            truncated: matchedControls.length > sliced.length,
            filters: {
              roles: [...allowedRoles],
              match: invocation.match ?? null,
              limit,
            },
            l1MaxRisk,
            controls: sliced,
            provenanceWrapped: wrapContextProvenance('cli_ax_controls', summaryLines.join('\n')),
          };
        });
        break;
      }
    }

    return {
      exitCode,
      stdout: formatJson(output, invocation.compact),
    };
  } catch (err) {
    if (err instanceof FlowError) {
      const exitCode: CliExitCode =
        err.code === 'CIRCUIT_BREAKER_OPEN' || err.code === 'CIRCUIT_OPEN'
          ? CLI_EXIT_CODES.SAFETY_OR_AUTH_BLOCK
          : err.code === 'CDP_SESSION_ERROR'
            ? CLI_EXIT_CODES.CDP_UNREACHABLE
            : CLI_EXIT_CODES.ERROR;
      return {
        exitCode,
        stderr: formatJson(
          {
            error: true,
            code: err.code,
            exitCode,
            message: err.message,
          },
          invocation.compact,
        ),
      };
    }

    const message = err instanceof Error ? err.message : 'Unexpected CLI operational error.';
    return {
      exitCode: CLI_EXIT_CODES.ERROR,
      stderr: formatJson(
        {
          error: true,
          code: 'INTERNAL_ERROR',
          exitCode: CLI_EXIT_CODES.ERROR,
          message,
        },
        invocation.compact,
      ),
    };
  } finally {
    if (ownsStore) {
      store.close();
    }
  }
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  const currentFile = resolve(fileURLToPath(import.meta.url));
  const entryFile = resolve(process.argv[1]);
  if (process.platform === 'win32') {
    return currentFile.toLowerCase() === entryFile.toLowerCase();
  }
  return currentFile === entryFile;
}

if (isDirectExecution()) {
  runCli(process.argv.slice(2))
    .then((result) => {
      if (result.stdout) console.log(result.stdout);
      if (result.stderr) console.error(result.stderr);
      process.exitCode = result.exitCode;
    })
    .catch((err) => {
      console.error(
        JSON.stringify({
          error: true,
          code: 'FATAL_CLI_ERROR',
          exitCode: CLI_EXIT_CODES.ERROR,
          message: err instanceof Error ? err.message : String(err),
        }),
      );
      process.exitCode = CLI_EXIT_CODES.ERROR;
    });
}
