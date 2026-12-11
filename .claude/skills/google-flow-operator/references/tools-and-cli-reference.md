# Referencia Completa de Herramientas MCP, Resources, Prompts y CLI

Documento de referencia técnica para `google-flow-mcp` (v1.1.0). Complementa a [SKILL.md](../SKILL.md).

---

## 1. Herramientas MCP de Solo Lectura (5 Tools)

Todas usan anotaciones `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`. Ninguna requiere `confirm`, `mrtrState` ni `confirmationPassphrase`.

| Tool | Input Schema | Qué hace | Salida clave |
| :--- | :--- | :--- | :--- |
| `flow_health_check` | `{}` (estricto) | Verifica conectividad CDP a `FLOW_CDP_URL`, pestaña abierta de `https://flow.google.com/`, redirecciones a login, Circuit Breaker, cuotas y estado del Kill-Switch. | `cdpReachable`, `flowTabFound`, `flowTabTitle`, `flowTabUrl`, `authRedirectDetected`, `circuitBreaker`, `quota`, `liveMutationsEnabled`, `l1RiskScore` |
| `flow_safety_status` | `{}` (estricto) | Consulta estado local del motor de seguridad SQLite sin abrir sesión CDP. | `liveMutationsEnabled`, `passphraseConfigured`, `quota`, `upscaleQuota`, `circuitBreaker`, `auditChain`, `cooldownRangeMs`, `upscaleCooldownRangeMs`, `recentAudit` |
| `flow_project_inspect` | `{}` (estricto) | Inspecciona el proyecto activo en Flow: título, `projectId`, idioma, estado de Modo Agente, disponibilidad del botón Generar, puntos estimados y ajustes visibles (si el popover está abierto). | `projectId`, `title`, `url`, `language`, `agentModeActive`, `generateButtonEnabled`, `estimatedPointsText`, `settings`, `provenanceWrapped`, `l1RiskScore` |
| `flow_project_list` | `{}` (estricto) | Lista los proyectos visibles en los enlaces `/project/<id>` de la vista actual de Google Flow (sanitizados). | `projects[]` (`id`, `title`, `url`), `l1MaxRisk`, `provenanceWrapped` |
| `flow_library_list` | `{ limit?: 1..100 (20), offset?: >=0 (0), includeUrls?: bool (true) }` | Lista los assets de imagen visibles en la biblioteca del proyecto activo con paginación y etiquetas semánticas. | `assets[]` (`index`, `label`, `src`, `width`, `height`), `total`, `hasMore`, `l1MaxRisk`, `provenanceWrapped` |

---

## 2. Herramientas MCP Mutantes (7 Tools — HITL Obligatorio)

Todas incluyen los campos de autorización MRTR:
- `confirm?: boolean` (default `false` -> devuelve `mode: "PREVIEW"` con `mrtrState` válido 300s)
- `mrtrState?: string` (obligatorio cuando `confirm: true`; valida firma HMAC-SHA256, `toolName`, TTL, hash canónico `ahash` de los parámetros y nonce único en SQLite)
- `confirmationPassphrase?: string` (obligatorio cuando `confirm: true`; comparado con `FLOW_ACTION_CONFIRMATION_PASSPHRASE` usando `timingSafeEqual`)

Todas devuelven `mode`: `"PREVIEW"` | `"DRY_RUN_SIMULATED"` (si Kill-Switch está en `"false"`) | `"LIVE_EXECUTED"`.

| Tool | Parámetros específicos | Comportamiento Live | Guardrails extra |
| :--- | :--- | :--- | :--- |
| `flow_project_select_or_create` | `mode: "select" \| "create"`, `projectId?: string`, `projectName?: string` | Navega a `/project/<id>`, hace clic en un enlace por nombre o crea un proyecto nuevo (y lo renombra si se pasa `projectName`). | Valida `projectId` alfanumérico; espera determinista hasta 12s por nuevo ID. |
| `flow_project_rename` | `newTitle: string (1..120)` | Edita el título inline del proyecto activo vía CDP (`selectAll` + `Backspace` + `Input.insertText` + `Enter` + `Tab`) con 1 reintento de confirmación. | Idempotente (`idempotentHint: true`). |
| `flow_configure` | `mediaType?: "image" \| "video"`, `aspectRatio?: string`, `model?: string`, `resolution?: "1K" \| "4K"`, `reasoning?: "low" \| "medium" \| "high"`, `count?: 1\|2\|3\|4`, `agentMode?: boolean` | Abre/cierra el popover de ajustes sin dejarlo colgado, aplica cada control vía AX Tree y gestiona el toggle de Modo Agente en orden seguro (`agentMode: false` antes del popover; `agentMode: true` después). | Idempotente; pausa biomimética entre cada ajuste. |
| `flow_ingredient_attach` | `filePaths?: string[] (1..4)`, `assetIndex?: int >=0`, `assetQuery?: string`, `acceptRightsDialog?: bool (true)` | Adjunta imágenes locales vía `Page.setInterceptFileChooserDialog` + `DOM.setFileInputFiles` (con fallback a `input[type="file"]` y menú "Añadir contenido multimedia"), **y/o** adjunta un asset ya existente de la biblioteca del proyecto. Acepta automáticamente el diálogo de derechos si aparece. | Valida fail-closed antes del Preview: extensión `.png/.jpg/.jpeg/.webp`, magic bytes, ≤ 25 MB, sin symlinks ni `..`. |
| `flow_generate` | `prompt: string (3..8000)`, `waitForCompletion?: bool (true)`, `timeoutSeconds?: 15..240 (120)`, `downloadDir?: string`, `fileNamePrefix?: string` | Limpia overlays, inyecta el prompt en `.ProseMirror` vía `Input.insertText`, verifica habilitación del botón Generar, dispara y verifica el envío real (red/botón/ProseMirror), monitorea DOM y Circuit Breaker durante el polling, estabiliza lotes `x1..x4` (quiet window) y descarga previews `.webp` pasivamente. | Cuota horaria (`10/h`) y diaria (`40/d`), enfriamiento `10–30s`, deduplicación Sørensen-Dice (`85%`, o `96%` con marcadores de slide distintos). |
| `flow_asset_download` | `assetIndex?: int >=0`, `assetQuery?: string`, `resolution?: "original" \| "1K" \| "2K" \| "4K" ("original")`, `downloadDir?: string`, `fileNamePrefix?: string` | En `"original"`: descarga instantánea por `Network.getResponseBody` o `fetch` en contexto. En `"1K"/"2K"/"4K"`: abre menú de tarjeta ("Más opciones" -> "Descargar" -> resolución) y captura el archivo vía `Browser.setDownloadBehavior` + directorio de staging 2PC. | Valida `downloadDir` fail-closed. Para `1K/2K/4K`: cuota dedicada (`10/h`) + cooldown biomimético (`18–38s`) + aborto inmediato si abre el Circuit Breaker. |
| `flow_circuit_reset` | `reason: string (3..200)` | Restablece `circuit_breaker_state` a cerrado (`is_open = 0`) y registra el motivo en `audit_log`. | Única tool permitida cuando el Circuit Breaker está abierto (`allowWhenCircuitOpen: true`). |

---

## 3. MCP Resources (3 Pasivos, Solo Lectura)

| URI | Contenido | Uso recomendado |
| :--- | :--- | :--- |
| `flow://safety/status` | Snapshot completo de `SafetyEngine` + las 10 generaciones más recientes (`recentGenerations`). | Auditoría rápida de cuotas, Kill-Switch y estado de generación. |
| `flow://audit/chain-status` | Resultado criptográfico de `store.verifyAuditChain()` (`valid`, `checkedCount`, `brokenAtSeq`, `reason`). | Verificar integridad forense de la cadena SHA-256 en SQLite. |
| `flow://catalog/digest` | Manifiesto canónico de las 12 tools registradas y su `sha256` determinista. | Detección anti-Rug-Pull y deriva de contratos MCP. |

---

## 4. MCP Prompts Curados (2)

- `flow_safe_generation_workflow` (arg: `objective`): Secuencia guiada desde inspección read-only -> configuración preview -> generación preview -> espera de confirmación humana -> ejecución.
- `flow_incident_triage` (sin args): Checklist estructurado cuando se abre el Circuit Breaker o falla CDP.

---

## 5. CLI Diagnóstico Solo-Lectura (`src/cli/index.ts`)

Invocación: `pnpm run cli -- <comando> [flags]`
Flags globales: `--help` (`-h`), `--version` (`-v`), `--compact` (JSON en una sola línea, ideal para agentes).

| Comando | Flags específicos | Requiere Chrome 9222 | Propósito |
| :--- | :--- | :--- | :--- |
| `health` *(default)* | `--compact` | Sí | Salud de CDP, pestaña Flow, redirección auth, Circuit Breaker y cuotas. |
| `safety` | `--compact` | No (solo SQLite) | Estado de Kill-Switch, Circuit Breaker, cuotas, Hash Chain y auditoría reciente. |
| `doctor` | `--compact` | No (local) | Integridad local: `selectors.json`, `audit_log` SHA-256, `catalogDigest`, config `.env` y cuotas. |
| `verify-audit` | `--compact` | No (solo SQLite) | Verificación criptográfica completa de la cadena SHA-256 del `audit_log`. |
| `inspect` | `--compact` | Sí | Inspección del proyecto activo en Google Flow. |
| `projects` | `--compact` | Sí | Listado sanitizado de proyectos visibles. |
| `library` | `--limit <1..100>`, `--offset <0..N>`, `--no-urls`, `--compact` | Sí | Listado paginado de assets de la biblioteca activa. |
| `ax-controls` | `--role <csv>`, `--match <substr>`, `--limit <1..500>`, `--compact` | Sí | Inspección sanitizada del Accessibility Tree para mantener `config/selectors.json`. |

### Códigos de Salida Semánticos del CLI
- `0` (`OK`): Ejecución correcta y controles de seguridad sanos.
- `1` (`ERROR`): Error operativo o interno.
- `2` (`INVALID_USAGE`): Comando desconocido o flag/rango inválido.
- `3` (`CDP_UNREACHABLE`): Chrome `127.0.0.1:9222` o pestaña Flow no alcanzable.
- `4` (`SAFETY_OR_AUTH_BLOCK`): Circuit Breaker abierto, redirección a `accounts.google.com` o cadena de auditoría corrupta.

---

## 6. Códigos de Error de Dominio (`FlowError`)

| Código | Cuándo ocurre |
| :--- | :--- |
| `ACTION_UNAUTHORIZED` | Falta o es inválida la `confirmationPassphrase`, token `mrtrState` expirado/alterado (`ahash`), firma inválida o nonce reutilizado (replay). |
| `CIRCUIT_BREAKER_OPEN` | El Circuit Breaker está abierto por `429`/`403`, error gRPC, redirección auth o señal DOM de límite/CAPTCHA. |
| `QUOTA_EXCEEDED` | Se alcanzó el límite horario/diario de generaciones o el límite horario de upscales. |
| `DUPLICATE_PROMPT_BLOCKED` | Prompt con similitud Sørensen-Dice ≥ 85% (o ≥ 96% entre slides distintos) en los últimos 15 minutos. |
| `FLOW_BROWSER_BUSY` | El cerrojo `.profile.lease` está tomado por otro proceso activo por más de 25s. |
| `CDP_SESSION_ERROR` | Fallo de conexión WebSocket CDP, comando prohibido (`Browser.close`/`Target.closeTarget`), timeout o fallo de despacho/descarga. |
| `SELECTOR_NOT_FOUND` | Control ARIA ausente en el Accessibility Tree (actualizar `config/selectors.json` con `ax-controls`). |
| `INVALID_PATH` | Path traversal (`..`), null byte, symlink, archivo inexistente, > 25 MB, extensión no permitida o magic bytes inválidos. |
| `INVALID_INPUT` / `ASSET_NOT_FOUND` | Combinación faltante de parámetros (`filePaths`/`assetIndex`/`assetQuery`) o asset inexistente en biblioteca. |
| `INTERNAL_ERROR` | Error no controlado; nunca filtra stack traces al cliente (devuelve `incidentId` trazable en `audit_log`). |
