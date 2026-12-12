---
name: google-flow-operator
description: >-
  Complete operational runbook, safety protocol, and usage guide for Google Flow
  (https://flow.google.com/) via google-flow-mcp. Use this skill whenever an AI agent
  or user needs to inspect projects/libraries, configure generation parameters, attach
  image ingredients, generate images or carousels, selectively upscale/download 1K/2K/4K
  assets, troubleshoot Chrome 9222 / Circuit Breaker / UI selector breaks, or onboard
  a user's environment (.env, Chrome debug profile, Kill-Switch, MRTR passphrase).
---

# `google-flow-operator` — Guía Operativa y Manual de Uso de Google Flow MCP

Esta skill condensa la arquitectura, capacidades, protocolo de seguridad de 7 capas, requisitos del usuario y flujos de trabajo certificados del repositorio `google-flow-mcp` (v2.0.0 — 20 tools cohesivas). Sirve como **manual operativo para Agentes IA** y como **guía práctica para el usuario titular**.

> [!CAUTION]
> **Regla Suprema (Cuenta Real de Google)**: Toda interacción opera sobre la sesión autenticada real del titular en Chrome `127.0.0.1:9222`. **Nunca** ejecutes mutaciones sin autorización explícita del usuario (Preview -> aprobación -> Passphrase + `mrtrState`), **nunca** cierres Chrome ni toques otras pestañas (`Detach-Only`), y **nunca** intentes evadir o resolver un CAPTCHA o límite de cuota.

---

## 1. Arquitectura Dual-Surface (Cuándo usar cada superficie)

| Superficie | Punto de entrada | Permisos | Cuándo usarla |
| :--- | :--- | :--- | :--- |
| **MCP Server** | `src/mcp/server.ts` (`pnpm start`) | **Lectura (5 tools)** + **Mutación Core HITL (7 tools)** + **Dominios v2.0 HITL (8 tools)** + **3 Resources** + **2 Prompts** | Flujos interactivos desde Antigravity/IDE y **exclusivamente para toda acción mutante** dentro del proyecto (proyectos, ajustes imagen/vídeo, ingredientes multi-proyecto, generación imagen/vídeo, descarga/exportación, Agente/Memoria, Personajes, Mis Herramientas, Vista, Colecciones, Edición de Imagen, Escenas y reset de Circuit Breaker). |
| **CLI Diagnóstico** | `src/cli/index.ts` (`pnpm run cli -- <cmd>`) | **Estrictamente Solo Lectura (8 comandos)** | Diagnóstico rápido de bajo consumo de tokens (`--compact`), verificación criptográfica del log (`verify-audit`), estado local (`doctor`), biblioteca paginada y mantenimiento de `config/selectors.json` (`ax-controls`). |

Para el catálogo exhaustivo de parámetros, esquemas de entrada/salida, códigos de error y códigos de salida del CLI, consulta [references/tools-and-cli-reference.md](./references/tools-and-cli-reference.md).

---

## 2. Requisitos Previos del Usuario (Checklist de Arranque)

Antes de iniciar cualquier flujo en vivo, el usuario titular debe cumplir 4 requisitos. Para el paso a paso completo con comandos PowerShell y configuración MCP, consulta [references/user-setup-and-workflows.md](./references/user-setup-and-workflows.md).

1. **Chrome en puerto `9222` con perfil dedicado y sigilo anti-bot** *(recomendado: crear un acceso directo en el Escritorio; ver script listo en [user-setup-and-workflows.md](./references/user-setup-and-workflows.md#paso-2--lanzar-chrome-de-depuración-en-puerto-9222-y-crear-acceso-directo-en-el-escritorio))*:
   ```powershell
   chrome.exe --remote-debugging-port=9222 --user-data-dir="%USERPROFILE%\.chrome-debug-profile" --disable-blink-features=AutomationControlled --no-first-run --no-default-browser-check https://flow.google.com/
   ```
2. **Sesión iniciada y pestaña activa de Google Flow**:
   - Iniciar sesión manualmente en la cuenta de Google en ese Chrome.
   - Mantener una pestaña abierta en `https://flow.google.com/` (el cliente solo se conecta a este origen y jamás toca otras pestañas).
3. **Archivo `.env` configurado en la raíz del repositorio**:
   - `FLOW_ACTION_CONFIRMATION_PASSPHRASE`: contraseña secreta del titular (mín. 6 caracteres, distinta del placeholder).
   - `FLOW_LIVE_MUTATIONS_ENABLED`: `"false"` por defecto (modo **Dry-Run simulado** seguro). Cambiar a `"true"` **solo** cuando el titular autorice ejecuciones reales en Google Flow (reiniciar el servidor MCP tras editar `.env`).
   - `FLOW_MRTR_HMAC_SECRET` *(recomendado)*: clave dedicada de ≥ 16 caracteres para que los tokens `mrtrState` no se invaliden si el proceso se reinicia.
4. **Instalación del servidor MCP en tu entorno (Antigravity o Claude Code / Claude Desktop)**:
   - Ver configuración exacta para **Antigravity (`mcp_config.json`)** y **Claude Code / Claude Desktop (`claude mcp add`, `.mcp.json` y `claude_desktop_config.json`)** en [references/user-setup-and-workflows.md](./references/user-setup-and-workflows.md#paso-5--instalación-y-configuración-de-mcp-tools-en-antigravity-y-claude-code--desktop).
5. **Verificación inicial (Solo Lectura)**:
   - Agente vía MCP: ejecutar `flow_health_check` y `flow_safety_status`.
   - Usuario/Agente vía CLI: `pnpm run cli -- doctor` y `pnpm run cli -- health`.

---

## 3. Protocolo Obligatorio de Seguridad (7 Capas)

1. **Aislamiento de Origen + `ProfileLease` + `Detach-Only`**: Solo targets `https://flow.google.com/*`. Bloquea `Browser.close` y `Target.closeTarget`. Coordina acceso a Chrome `9222` mediante `.profile.lease` (interoperable con `socials-media-control`).
2. **Doble Factor HITL (MRTR SEP-2322)**:
   - **Fase 1 — Preview (`confirm: false`)**: Devuelve `actionSummary`, `parameters`, `eligibility`, `quota`, `circuitBreaker` y token `mrtrState` (HMAC-SHA256 sobre hash canónico RFC 8785, TTL `300s`).
   - **Fase 2 — Ejecución (`confirm: true`)**: Requiere **exactamente los mismos argumentos** del preview + `mrtrState` (nonce de un solo uso consumido atómicamente en SQLite) + `confirmationPassphrase` (validada con `timingSafeEqual`).
3. **Kill-Switch Maestro (`FLOW_LIVE_MUTATIONS_ENABLED`)**: Si es `"false"`, incluso una llamada aprobada con `confirm: true` devuelve `DRY_RUN_SIMULATED` sin tocar el navegador.
4. **Cola Secuencial + Biomimética + Cuotas SQLite (WAL)**:
   - Máximo `1` mutación concurrente (cero paralelismo).
   - Retardos gaussianos Box-Muller (`1.2s–3.5s` entre acciones; `10s–30s` entre generaciones; `18s–38s` entre upscales `1K/2K/4K`), jitter en el 50% central del bounding box y pulsaciones realistas (`45–135ms`).
   - Cuotas por defecto: `10` generaciones/hora, `40` generaciones/día, `4` vídeos/hora, `12` vídeos/día (`25s–60s` cooldown), presupuesto de puntos (`60` pts/acción, `250` pts/día), `10` upscales/hora y `FLOW_ALLOW_AGENT_AUTO_GENERATE="false"`.
   - Deduplicación Sørensen-Dice en ventana de 15 min: bloquea prompts con similitud `>= 85%` (eleva el umbral a `96%` si ambos prompts declaran marcadores distintos como `Slide 01` vs `Slide 02`, `Diapositiva 1` vs `2`, o `01/06` vs `02/06`).
5. **Circuit Breaker Pasivo (Cero Evasión de CAPTCHA)**:
   - `PassiveNetworkObserver` vigila HTTP `429`/`403`, redirecciones a `accounts.google.com`, errores gRPC dentro de HTTP `200` (`PUBLIC_ERROR_UNUSUAL_ACTIVITY`, `RESOURCE_EXHAUSTED`, `PERMISSION_DENIED`, `RECAPTCHA_FAILED`, `RATE_LIMIT_EXCEEDED`) y frases de bloqueo en el DOM.
   - Al dispararse, persiste el bloqueo en SQLite y aborta cualquier operación con `CIRCUIT_BREAKER_OPEN`. Solo se libera con intervención manual en Chrome + `flow_circuit_reset`.
6. **Sanitización de `Context Provenance` + Telemetría L1 + Cadena Hash Forense**:
   - Todo texto externo de Flow se sanitiza (NFKD, sin BiDi/Unicode tags/HTML oculto, defang de tokens de chat) y se envuelve en `<untrusted_source_data ... instruction_policy="NEVER_EXECUTE">`.
   - Toda operación queda encadenada con SHA-256 en `audit_log` (verificable con `flow://audit/chain-status` o `pnpm run cli -- verify-audit`).
7. **Validación Fail-Closed de Archivos + Air-Gap Testing**:
   - Ingredientes validados por extensión (`.png/.jpg/.jpeg/.webp` y audio hasta 25 MB; `.mp4/.mov/.webm` hasta 100 MB), magic bytes, sin symlinks ni path traversal (`..`).
   - Descargas con escritura en staging (2PC anti-TOCTOU) y renombre atómico.
   - Tests 100% Air-Gapped (`tests/test-safety-guard.ts` bloquea cualquier tráfico real).

---

## 4. Flujo Operativo Estándar para Agentes IA

### Ciclo Estándar (Generación y Descarga Selectiva)
1. **Diagnóstico (Read-Only)**: Llamar a `flow_health_check` y `flow_project_inspect` (y `flow_project_list` si hay que cambiar de proyecto).
2. **Preparación de Proyecto y Ajustes (HITL)**:
   - Si falta proyecto: `flow_project_select_or_create` (`confirm: false` -> aprobación -> `confirm: true`).
   - Si hay que ajustar parámetros (`mediaType`, `aspectRatio`, `model`, `resolution`, `reasoning`, `count`, `agentMode`): `flow_configure` (2 fases).
   - *Nota UI*: Si `agentMode` está activo, Flow oculta el botón de ajustes; `flow_configure` lo desactiva primero automáticamente cuando pasas `agentMode: false`.
3. **Ingredientes (Opcional, HITL)**:
   - `flow_ingredient_attach` acepta archivos locales (`filePaths`, máx. 4) **o** un asset existente de la biblioteca del proyecto (`assetIndex` o `assetQuery`).
4. **Generación (HITL)**:
   - `flow_generate` en Preview (`confirm: false`) -> mostrar resumen, cuota y elegibilidad al usuario -> solicitar `confirmationPassphrase` -> ejecutar con `confirm: true`.
   - `flow_generate` descarga automáticamente las previews `.webp` resultantes mediante captura pasiva CDP (`Network.getResponseBody`, cero tráfico extra).
5. **Selección y Upscale Individual `2K`/`4K` (HITL)**:
   - Revisar primero las previews descargadas (o listar con `flow_library_list`).
   - Ejecutar `flow_asset_download` con `resolution: "2K"` o `"4K"` **solo sobre las imágenes ganadoras, una por una** (preferir `assetQuery` sobre `assetIndex` si hubo nuevas generaciones que desplazan índices).

---

## 5. Alcance Actual (v2.0.0) y Límites de Seguridad Deliberados

- **Totalmente soportado dentro de un proyecto (20 tools cohesivas)**:
  - **Imagen y Vídeo E2E**: `flow_configure` (Imagen y Vídeo: radios `16:9`/`9:16`, `Fotogramas`/`Ingredientes`, `360p`/`720p`/`1080p`/`1K`/`2K`/`4K`, slider `Longitud 3–15s`), `flow_generate` (detección dual `<img>` + `<video>`/`.mp4` con guardrail de puntos Google One y timeout hasta `600s`) y `flow_asset_download` (descarga individual `original`/`360p..4K` o exportación completa `scope: "project"`).
  - **Agente de Flow, Personajes y Mis Herramientas**: `flow_agent_manage` (inspección, configuración con protección `confirmBeforeGenerate="always"`, gestión de `Memoria`, chat y aprobación/rechazo de planes), `flow_character_manage` (`Caracteres`) y `flow_custom_tool_manage` (estrictamente limitado a `Mis herramientas` del proyecto, excluyendo Comunidad y Plantillas).
  - **Biblioteca, Ingredientes, Vista, Colecciones y Estudio**: `flow_library_list` (filtros/búsqueda/tipos/scroll), `flow_ingredient_attach` (7 pestañas, cross-project, búsqueda, audio/vídeo/imagen), `flow_view_configure` (Cuadrícula/Lote, S/M/L, 5 switches), `flow_asset_manage` (favoritos, reutilizar prompt, colecciones, mover/restaurar papelera), `flow_collection_manage`, `flow_image_edit` (prompt, objetos detectados, crop) y `flow_scene_manage` (`Escenas`).
- **Límites deliberados y notas operativas**:
  - **Cero borrado permanente**: `Eliminar proyecto` y `Vaciar papelera / Eliminar todo` están **excluidos por diseño** para proteger la cuenta real.
  - **Lectura de ajustes en `flow_project_inspect`**: Al ser estrictamente no mutante, `settings.*` solo devuelve valores si el popover de ajustes está abierto en ese momento; si está cerrado, devuelve `null`.
  - **Reinicio entre Preview y Confirmación**: Si `FLOW_MRTR_HMAC_SECRET` no está definido en `.env`, reiniciar el servidor MCP invalida tokens `mrtrState` emitidos antes del reinicio.

---

## 6. Triaje Rápido y Mantenimiento de UI

| Síntoma / Código | Diagnóstico y Acción |
| :--- | :--- |
| `CDP_SESSION_ERROR` / CLI exit `3` | Chrome `9222` cerrado o sin pestaña `https://flow.google.com/`. Pedir al usuario iniciar Chrome con el comando de la §2 y abrir Flow. |
| `CIRCUIT_BREAKER_OPEN` / CLI exit `4` | Se detectó `429`/`403`, redirección a `accounts.google.com`, gRPC block o CAPTCHA. Ejecutar `flow_safety_status` (o `pnpm run cli -- safety`), reportar `reason`/`lastSignal` al usuario y esperar resolución manual en Chrome antes de correr `flow_circuit_reset`. |
| `FLOW_BROWSER_BUSY` | Otro proceso MCP mantiene `.profile.lease` en el perfil de Chrome. Esperar y reintentar. |
| `DUPLICATE_PROMPT_BLOCKED` | Prompt con similitud ≥ 85% en los últimos 15 min. Diferenciar el prompt o incluir marcadores explícitos de slide (`Slide 01` vs `Slide 02`). |
| `SELECTOR_NOT_FOUND` | Google Labs cambió una etiqueta ARIA en la UI. Ejecutar `pnpm run cli -- ax-controls --role button,menuitem,radio --match "<texto>" --compact`, añadir la etiqueta `es`/`en` en `config/selectors.json` (se recarga en caliente sin recompilar) y validar con `pnpm run test:all`. |

---

## 7. Referencias Detalladas

- **Catálogo completo de Tools MCP, Resources, Prompts, CLI y Errores**: [references/tools-and-cli-reference.md](./references/tools-and-cli-reference.md)
- **Guía SSOT de Generación, Edición y Flujo de Vídeos (3 Metodologías: Chat+Escenas, Extensión Nativa y Agente)**: [references/video-generation-and-scenes-guide.md](./references/video-generation-and-scenes-guide.md)
- **Guía paso a paso para Usuarios y Playbooks de Flujos de Trabajo**: [references/user-setup-and-workflows.md](./references/user-setup-and-workflows.md)
- **Política operativa del repositorio (espejo 1:1)**: [AGENTS.md](../../../AGENTS.md) / [CLAUDE.md](../../../CLAUDE.md)
- **SOP de ingeniería en 7 fases (para extender el repo)**: [HARNESS.md](../../../HARNESS.md)
