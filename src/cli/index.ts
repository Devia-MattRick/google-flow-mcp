import { existsSync } from 'node:fs';
import { isPassphraseConfigured, loadConfig } from '../config/env.js';
import { SqliteSafetyStore } from '../adapters/storage/sqlite-safety-store.js';
import { SafetyEngine } from '../domain/safety/safety-engine.js';
import { FlowSessionRunner } from '../adapters/flow/flow-session.runner.js';
import { FlowProjectService } from '../adapters/flow/flow-project.service.js';
import { FlowLibraryService } from '../adapters/flow/flow-library.service.js';
import { loadSelectors } from '../adapters/cdp/selectors-loader.js';
import { computeToolCatalogDigest } from '../mcp/schemas.js';

async function main(): Promise<void> {
  const command = process.argv[2] ?? 'health';
  const config = loadConfig();
  const store = new SqliteSafetyStore(config.dbPath);
  const safety = new SafetyEngine(config, store);
  const runner = new FlowSessionRunner(config, safety);
  const projects = new FlowProjectService();
  const library = new FlowLibraryService(safety.pacer);

  try {
    let output: unknown;
    switch (command) {
      case 'health':
        output = await runner.checkHealth();
        break;
      case 'safety':
        output = safety.getSafetyStatus();
        break;
      case 'inspect':
        output = await runner.withSession((ctx) => projects.inspectCurrentProject(ctx));
        break;
      case 'projects':
        output = await runner.withSession((ctx) => projects.listProjects(ctx));
        break;
      case 'library':
        output = await runner.withSession((ctx) => library.listLibraryAssets(ctx));
        break;
      case 'verify-audit': {
        const verification = store.verifyAuditChain();
        output = {
          dbPath: config.dbPath,
          ...verification,
        };
        if (!verification.valid) {
          process.exitCode = 1;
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
        const ok = selectorsValid && auditChain.valid;
        output = {
          ok,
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
          circuitBreaker: safety.getCircuitBreakerState(),
          quota: safety.getQuotaSnapshot(),
        };
        if (!ok) {
          process.exitCode = 1;
        }
        break;
      }
      case 'ax-controls': {
        output = await runner.withSession(async (ctx) => {
          const nodes = await ctx.ax.getAXNodes();
          const roles = new Set(['button', 'menuitem', 'menuitemradio', 'dialog', 'menu', 'textbox', 'tab', 'radio', 'option']);
          return {
            url: ctx.cdp.getTarget().url,
            controls: nodes
              .filter((n) => roles.has(n.role))
              .map((n) => ({
                role: n.role,
                name: n.name,
                description: n.description || undefined,
                disabled: n.disabled || undefined,
                expanded: n.expanded ?? undefined,
                pressed: n.pressed ?? undefined,
                checked: n.checked ?? undefined,
              })),
          };
        });
        break;
      }
      default:
        console.error('Usage: pnpm run cli -- <health|safety|inspect|projects|library|verify-audit|doctor|ax-controls>');
        process.exitCode = 1;
        return;
    }
    console.log(JSON.stringify(output, null, 2));
  } finally {
    store.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
