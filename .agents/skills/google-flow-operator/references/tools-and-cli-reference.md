# Referencia Completa de Herramientas MCP, Resources, Prompts y CLI

Documento de referencia técnica para `google-flow-mcp` (v2.0.0 — 20 Tools Cohesivas). Complementa a [SKILL.md](../SKILL.md).

---

## 1. Herramientas MCP de Solo Lectura (5 Tools)

Todas usan anotaciones `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`. Ninguna requiere `confirm`, `mrtrState` ni `confirmationPassphrase`.

| Tool | Input Schema | Qué hace | Salida clave |
| :--- | :--- | :--- | :--- |
| `flow_health_check` | `{}` (estricto) | Verifica conectividad CDP a `FLOW_CDP_URL`, pestaña abierta de `https://flow.google.com/`, redirecciones a login, Circuit Breaker, cuotas y estado del Kill-Switch. | `cdpReachable`, `flowTabFound`, `flowTabTitle`, `flowTabUrl`, `authRedirectDetected`, `circuitBreaker`, `quota`, `liveMutationsEnabled`, `l1RiskScore` |
| `flow_safety_status` | `{}` (estricto) | Consulta estado local del motor de seguridad SQLite sin abrir sesión CDP. | `liveMutationsEnabled`, `passphraseConfigured`, `allowAgentAutoGenerate`, `quota`, `videoQuota`, `pointsBudget`, `upscaleQuota`, `circuitBreaker`, `auditChain`, `cooldownRangeMs`, `videoCooldownRangeMs`, `upscaleCooldownRangeMs`, `recentAudit` |
| `flow_project_inspect` | `{}` (estricto) | Inspecciona el proyecto activo en Flow: título, `projectId`, `activeSection`, idioma, estado de Modo Agente, ingredientes adjuntos, preview del prompt, puntos estimados y ajustes visibles. | `projectId`, `title`, `url`, `activeSection`, `agentModeActive`, `generateButtonEnabled`, `estimatedPointsText`, `estimatedPointsValue`, `attachedIngredientsCount`, `settings`, `provenanceWrapped`, `l1RiskScore` |
| `flow_project_list` | `{}` (estricto) | Lista los proyectos visibles en los enlaces `/project/<id>` de la vista actual de Google Flow (sanitizados). | `projects[]` (`id`, `title`, `url`), `l1MaxRisk`, `provenanceWrapped` |
| `flow_library_list` | `{ limit?, offset?, includeUrls?, section?, mediaTypeFilter?, searchQuery?, favoritesOnly?, sortBy?, scrollPages? }` | Lista assets heterogéneos (`image`, `video`, `collection`, `scene`, `character`) de la biblioteca con filtros, búsqueda, favoritos, ordenación y scroll virtual controlado. | `assets[]` (`index`, `label`, `mediaType`, `src`, `posterSrc`, `durationText`, `resolutionBadge`, `isFavorite`), `total`, `hasMore`, `l1MaxRisk`, `provenanceWrapped` |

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
| `flow_configure` | `mediaType?`, `videoMode?: "frames" \| "ingredients"`, `aspectRatio?`, `model?`, `resolution?: "360p" \| "720p" \| "1080p" \| "1K" \| "2K" \| "4K"`, `reasoning?`, `durationSeconds?: 3..15`, `count?: 1..4`, `agentMode?` | Abre/cierra el popover de ajustes, detecta automáticamente radios `16:9`/`9:16` (Vídeo) vs dropdown (Imagen), ajusta slider `Longitud (3–15s)` y retorna `estimatedPoints`. | Idempotente; pausa biomimética entre cada ajuste. |
| `flow_ingredient_attach` | `filePaths?`, `assetIndex?`, `assetQuery?`, `tab?: "all"\|"images"\|"videos"\|"voices"\|"characters"\|"avatars"\|"uploads"`, `sourceProjectName?`, `searchQuery?`, `frameSlot?`, `clearExisting?`, `acceptRightsDialog?` | Adjunta archivos locales (imagen/vídeo/audio vía `FileChooserBridge`) **y/o** selecciona recursos en el modal multi-proyecto con 7 pestañas y búsqueda nativa. | Fail-closed: `.png/.jpg/.webp/.mp3/.wav/.m4a` (≤ 25 MB), `.mp4/.mov/.webm` (≤ 100 MB), magic bytes, sin symlinks ni `..`. |
| `flow_generate` | `prompt`, `mediaType?: "image" \| "video"`, `estimatedPoints?`, `waitForCompletion?`, `timeoutSeconds?: 15..600`, `downloadDir?`, `fileNamePrefix?` | Inyecta prompt en `.ProseMirror`, verifica envío real, detecta nuevos `<img>` o `<video>`/`.mp4` (DOM + `PassiveNetworkObserver`) y descarga outputs pasivamente. | Cuota imagen (`10/h`, `40/d`), cuota vídeo (`4/h`, `12/d`, cooldown `25–60s`), presupuesto puntos (`60/acción`, `250/d`) y deduplicación Sørensen-Dice. |
| `flow_asset_download` | `scope?: "asset" \| "project"`, `assetIndex?`, `assetQuery?`, `resolution?: "original" \| "360p" \| "720p" \| "1080p" \| "1K" \| "2K" \| "4K"`, `downloadDir?`, `fileNamePrefix?` | Descarga asset individual (imagen o vídeo `.mp4`) en original o reescalado nativo, **o** exporta el proyecto completo (`scope: "project"` -> "Descargar proyecto") con staging 2PC. | Valida `downloadDir` fail-closed. Cuota y cooldown dedicado para upscales. |
| `flow_circuit_reset` | `reason: string (3..200)` | Restablece `circuit_breaker_state` a cerrado (`is_open = 0`) y registra el motivo en `audit_log`. | Única tool permitida cuando el Circuit Breaker está abierto (`allowWhenCircuitOpen: true`). |

---

## 2B. Herramientas MCP Cohesivas de Dominio v2.0 (8 Tools)

Las acciones de lectura (`inspect_settings`, `list`, `list_my_tools`, `list_trash`, `inspect_editor`) operan sin passphrase; todas las acciones mutantes exigen doble factor HITL (`confirm`, `mrtrState`, `confirmationPassphrase`).

| Tool | Acciones (`action`) | Alcance y Guardrails |
| :--- | :--- | :--- |
| `flow_agent_manage` | `inspect_settings`, `configure_settings`, `memory_add`, `memory_delete`, `chat_send`, `chat_respond_plan` | Gestiona Configuración del Agente, Memoria y chat. **Bloquea `confirmBeforeGenerate: "never"`** salvo `FLOW_ALLOW_AGENT_AUTO_GENERATE="true"`. Todas las salidas se sanitizan con `<untrusted_source_data>`. |
| `flow_character_manage` | `list`, `create`, `delete_to_trash` | Lista, crea (`Crear personaje` con referencias validadas) o envía personajes a papelera dentro del proyecto. |
| `flow_custom_tool_manage` | `list_my_tools`, `create_tool`, `run_tool` | Opera **estrictamente en `/project/<id>/tools` -> `Mis herramientas`** (nunca Comunidad ni Plantillas). `run_tool` aplica cuotas y presupuesto de puntos. |
| `flow_view_configure` | *(campos directos)* `viewMode`, `gridSize`, `hoverSound`, `silentVideos`, `showTileDetails`, `clearPromptOnSubmit`, `objectDetection` | Controla el menú de vista (engranaje) del proyecto. |
| `flow_asset_manage` | `favorite`, `unfavorite`, `reuse_prompt`, `add_to_collection`, `remove_from_collection`, `rename`, `move_to_trash`, `list_trash`, `restore_from_trash`, `restore_all_trash` | Gestión de ciclo de vida y papelera segura. **Borrado permanente (`empty_trash`) estrictamente excluido.** |
| `flow_collection_manage` | `list`, `create` | Lista y crea colecciones (`Nueva colección`) dentro de la Biblioteca del proyecto. |
| `flow_image_edit` | `inspect_editor`, `edit_prompt`, `edit_object`, `crop_reframe`, `save_variant` | Suite de edición de imagen y edición por objeto detectado (`Detección de objetos`). |
| `flow_scene_manage` | `list`, `create`, `open`, `add_clip`, `extend_clip`, `set_frames`, `reorder_clips`, `export_scene` | Gestión de `Escenas` de vídeo con cuotas de vídeo y guardrail de puntos. |

---

## 3. MCP Resources (3 Pasivos, Solo Lectura)

| URI | Contenido | Uso recomendado |
| :--- | :--- | :--- |
| `flow://safety/status` | Snapshot completo de `SafetyEngine` + las 10 generaciones más recientes (`recentGenerations`). | Auditoría rápida de cuotas, Kill-Switch y estado de generación. |
| `flow://audit/chain-status` | Resultado criptográfico de `store.verifyAuditChain()` (`valid`, `checkedCount`, `brokenAtSeq`, `reason`). | Verificar integridad forense de la cadena SHA-256 en SQLite. |
| `flow://catalog/digest` | Manifiesto canónico de las 20 tools registradas y su `sha256` determinista. | Detección anti-Rug-Pull y deriva de contratos MCP. |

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
