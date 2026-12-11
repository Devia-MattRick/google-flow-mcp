# `HARNESS.md` — 7-Phase Engineering SOP for `google-flow-mcp`

This Standard Operating Procedure governs any extension of `google-flow-mcp` (new Google Flow UI controls, new MCP tools, Video/Edit capabilities, or CLI diagnostic upgrades). It adapts the deterministic 7-phase discipline of `CLI-Anything` to the **7-Layer Security & Air-Gap** requirements of `AGENTS.md`.

> [!CAUTION]
> **Inviolable Guardrails Across All 7 Phases**
> - Never bypass `SafetyEngine`, MRTR SEP-2322, Kill-Switch (`FLOW_LIVE_MUTATIONS_ENABLED`), `ProfileLease`, or `Detach-Only` CDP isolation.
> - Never run automated mutating E2E tests against the live Google Flow account (`https://flow.google.com/`). Automated verification MUST remain 100% Air-Gapped via `tests/test-safety-guard.ts`.

---

## Phase 1 — Analyze (Strict Read-Only)
1. Inspect the active Google Flow UI using the sanitized read-only CLI:
   ```powershell
   pnpm run cli -- health
   pnpm run cli -- inspect
   pnpm run cli -- ax-controls --role button,menuitem,menuitemradio,textbox --match "<keyword>"
   ```
2. Map exact ARIA `role`, bilingual labels (`es`/`en`), disabled/expanded states, and confirm whether any network side effects or rate-limit signals apply.
3. Confirm whether the new capability is **Read-Only** or **Mutating (HITL required)**.

## Phase 2 — Selectors & Strict Contracts
1. Update `config/selectors.json` with role + bilingual `names` / `namePrefixes` (never hardcode brittle CSS class hashes).
2. Define strict Zod input schemas (`.strict()`, `additionalProperties: false`) and explicit MCP `outputSchema` in `src/mcp/schemas.ts`.
3. Include `...mutationAuthFields` on every mutating tool input schema.

## Phase 3 — Implement Domain & Adapters
1. Implement pure CDP logic under `src/adapters/flow/` using `AxLocator`, `BiomimeticPacer`, and `PassiveNetworkObserver`.
2. Sanitize every untrusted string coming from Flow (`sanitizeUntrustedText`, `evaluateL1Risk`, `wrapContextProvenance`).
3. Validate file paths fail-closed (reject `..`, null bytes, symlinks) before any Preview or Live call.

## Phase 4 — Security Gate & MCP Registration
1. Register the tool in `src/mcp/server.ts` with proper `ToolAnnotations` (`READ_ONLY_ANNOTATIONS`, `MUTATING_ANNOTATIONS`, or `IDEMPOTENT_MUTATING_ANNOTATIONS`).
2. Wrap every mutating tool in `safety.runMutation(...)` with an accurate `actionSummary`, `dryRunResult`, and `traceparent` forwarding.
3. Update `TOOL_CATALOG_NAMES` in `src/mcp/schemas.ts` so `computeToolCatalogDigest()` (`flow://catalog/digest`) reflects the updated contract.
4. Keep `src/cli/index.ts` strictly read-only for diagnostics; never accept passphrases or MRTR tokens in CLI `argv`.

## Phase 5 — Plan Air-Gap Tests
Before writing tests, define coverage across all 4 Air-Gap layers:
1. **Unit tests**: Input validation, selector matching, sanitizer/L1 risk, MRTR/quota/dedup logic.
2. **State & integrity tests**: SQLite WAL persistence, nonce anti-replay, SHA-256 audit hash chain verification.
3. **Simulated CDP & Chaos tests**: Mocked `CdpClientTransport`, HTTP `429`/`403` Circuit Breaker trips, recursive chaos over all MCP tools.
4. **Subprocess CLI tests**: Real process execution (`tests/cli-subprocess.test.ts`) verifying `--help`, `--version`, valid JSON `stdout`, clean `stderr`, and semantic exit codes (`0/1/2/3/4`) against an isolated temp SQLite DB.

## Phase 6 — Write Tests & Verify Build
1. Ensure every test file imports `./test-safety-guard.js` as its **first statement**.
2. Run full verification:
   ```powershell
   pnpm run typecheck
   pnpm run test:all
   pnpm run build
   ```
3. Confirm zero outbound requests to `flow.google.com` or `127.0.0.1:9222` during automated tests.

## Phase 7 — Document & Certify
1. Update `.agents/skills/google-flow-operator/` (and mirror 1:1 to `.claude/skills/google-flow-operator/`), `README.md`, and `AGENTS.md`/`CLAUDE.md` keeping all paths machine-agnostic.
2. Run local read-only CLI checks (`pnpm run cli -- --help`, `pnpm run cli -- doctor`, `pnpm run cli -- verify-audit`).
3. Perform the post-execution architectural re-evaluation required by `AGENTS.md` §4 before closing the task.
