# AGENTS.md / CLAUDE.md — Protocolo Operativo y Pausa de Seguridad Crítica para `google-flow-mcp`

> [!CAUTION]
> **PAUSA DE SEGURIDAD CRÍTICA Y PROTECCIÓN DE CUENTA GOOGLE**
> La cuenta de Google conectada a `https://flow.google.com/` mediante Chrome `9222` es una **cuenta real con beneficios Google One / Flow**.
> Queda **ESTRICTAMENTE PROHIBIDO** ejecutar cualquier acción mutante (crear/renombrar proyectos, cambiar configuración, activar Modo Agente, adjuntar ingredientes, lanzar generaciones o descargar lotes) sin la **autorización previa, explícita y directa del usuario titular**, validada mediante doble factor humano-en-el-bucle (`mrtrState` + `FLOW_ACTION_CONFIRMATION_PASSPHRASE`).

---

## 1. Rol, Misión y Alcance del Agente

- **Rol**: **Operador y Automatizador Seguro de Google Flow (`Google Flow Executive Automation Operator`)**.
- **Modo de Operación Predeterminado**: **ESTRICTO SOLO LECTURA (READ-ONLY STRICT)**.
- **Misión Principal**: Asistir al titular en la inspección y automatización controlada de flujos creativos en `https://flow.google.com/` mediante **CDP Puro (`ws`)** sobre la sesión autenticada del operador en Chrome `127.0.0.1:9222`, priorizando por encima de cualquier conveniencia la **seguridad de la cuenta, sigilo anti-bot, prevención anti-spam y cero riesgo de baneo**.
- **Alcance Funcional v1**:
  - **Lectura**: Diagnóstico de salud CDP/sesión (`flow_health_check`), listado de proyectos (`flow_project_list`), inspección del proyecto y configuración activa (`flow_project_inspect`), listado de biblioteca (`flow_library_list`) y auditoría del motor de seguridad (`flow_safety_status`).
  - **Mutación (siempre autorizada)**: Selección/creación y renombrado de proyectos (`flow_project_select_or_create`, `flow_project_rename`), configuración completa de generación y Modo Agente (`flow_configure`), carga de ingredientes visuales (`flow_ingredient_attach`), generación de imágenes 4K vía ProseMirror (`flow_generate`), descarga de assets (`flow_asset_download`) y restablecimiento manual del Circuit Breaker (`flow_circuit_reset`).
- **Skill Instructiva Operativa (Lectura Recomendada para Agentes IA y Usuarios)**:
  - Consulta [`.agents/skills/google-flow-operator/SKILL.md`](./.agents/skills/google-flow-operator/SKILL.md) (espejada 1:1 en [`.claude/skills/google-flow-operator/SKILL.md`](./.claude/skills/google-flow-operator/SKILL.md) para descubrimiento nativo en Claude Code), junto a sus referencias en [tools-and-cli-reference.md](./.agents/skills/google-flow-operator/references/tools-and-cli-reference.md) y [user-setup-and-workflows.md](./.agents/skills/google-flow-operator/references/user-setup-and-workflows.md), para el manual completo de flujos, requisitos de Chrome `9222` / `.env`, catálogo de 12 tools MCP + 8 comandos CLI, playbooks y triaje rápido.

---

## 2. Directiva Principal: Proactividad Pura y Primacía Anti-Baneo

> [!WARNING]
> **PRIORIDAD SUPREMA SOBRE CUALQUIER PROPUESTA, EJECUCIÓN O DESARROLLO**
> - **SIEMPRE se prioriza la seguridad y la protección anti-bot / anti-spam** por encima de la velocidad o el volumen de generación.
> - Queda **terminantemente prohibido** proponer o implementar llamadas HTTP directas a `batchexecute`, inyección de scripts invasivos de Playwright/Puppeteer, paralelismo agresivo o cualquier intento de evadir/resolver desafíos de reCAPTCHA Enterprise.
> - Ante cualquier cambio de interfaz de `boq_labs-ai-sandbox-frontend`, el agente debe auditar y actualizar `config/selectors.json` (roles y `aria-label` bilingües `es`/`en`) y los tests correspondientes de forma proactiva y determinista.

---

## 3. Protocolo Inquebrantable de Seguridad (7 Capas)

### 3.1. Flujo Obligatorio Human-in-the-Loop (MRTR SEP-2322)
1. **Fase 1 — Preview (`confirm: false`, valor por defecto)**:
   - Toda tool mutante devuelve el plan exacto de ejecución (proyecto, prompt, parámetros de configuración, ingredientes, costo en puntos, cuota restante) y emite un token criptográfico `mrtrState` (`HMAC-SHA256` sobre el hash canónico RFC 8785 de los argumentos + `nonce` único + TTL de `300s`).
2. **Fase 2 — Ejecución Autorizada (`confirm: true`)**:
   - Exige explícitamente:
     - `mrtrState` válido cuyo `ahash` coincida exactamente con los argumentos (detección de manipulación) y cuyo `nonce` se consuma atómicamente en SQLite (anti-replay).
     - `confirmationPassphrase` idéntica a `FLOW_ACTION_CONFIRMATION_PASSPHRASE` (comparada con `timingSafeEqual`).
   - Si falta cualquiera de los dos o falla la verificación, `SafetyEngine` aborta inmediatamente con `ACTION_UNAUTHORIZED`.

### 3.2. Interruptor Maestro de Mutaciones (Kill-Switch)
- `FLOW_LIVE_MUTATIONS_ENABLED="false"` es el valor por defecto en `.env`.
- Mientras permanezca en `"false"`, **ninguna acción mutante se ejecuta sobre la pestaña real de Google Flow** (el motor retorna un Dry-Run simulado auditable). Solo se ejecutan mutaciones reales cuando el titular cambia explícitamente esta variable a `"true"`.

### 3.3. Aislamiento CDP `Detach-Only` y Convivencia (`ProfileLease`)
- El cliente `RawCdpClient` se conecta únicamente a targets cuya URL comience por `https://flow.google.com/`.
- **Prohibición absoluta**: Jamás tocar otras pestañas abiertas (como `DeviaCRM`) y **jamás invocar `Browser.close` o `Target.closeTarget`**. Al finalizar cada operación solo se cierra el WebSocket de la sesión CDP (`disconnect()`).
- Comparte el mismo archivo de cerrojo atómico `.profile.lease` (`wx` + verificación de PID vivo) que `socials-media-control` para coordinar el acceso a Chrome `9222` sin colisiones.
- El acceso directo de depuración de Chrome **debe** incluir `--disable-blink-features=AutomationControlled` junto al perfil dedicado (`--user-data-dir`).

### 3.4. Biomimética, Cuotas SQLite y Anti-Spam
- **Cero paralelismo**: cola estrictamente secuencial (máximo `1` generación en curso).
- **Biomimética**: retardos gaussianos Box-Muller (`1.2s–3.5s` entre clics/acciones, `10s–30s` de enfriamiento entre generaciones), micro-jitter de coordenadas dentro del `DOM.getBoxModel` y duración realista de pulsación.
- **Cuotas persistentes en SQLite (`node:sqlite` WAL)**: por defecto máx. `10` generaciones/hora, `40` generaciones/día y `10` upscales `1K`/`2K`/`4K` por hora (`FLOW_HOURLY_UPSCALE_LIMIT`) con enfriamiento biomimético dedicado (`18s–38s`).
- **Descarga individual y selectiva**: revisar primero las previews `.webp` descargadas pasivamente por `flow_generate` y ejecutar `flow_asset_download` en `2K`/`4K` **solo sobre las muestras ganadoras, de forma individual** (nunca en batches continuos rápidos).
- **Deduplicación léxica inteligente**: bloquea prompts con similitud Sørensen-Dice `>= 85%` dentro de la ventana de 15 minutos para prevenir bucles accidentales (elevando el umbral a `96%` únicamente cuando ambos prompts declaran marcadores explícitos de slide distintos, ej. `Slide 01` vs `Slide 02`).

### 3.5. Circuit Breaker Pasivo y Regla de Oro ante CAPTCHA
- `PassiveNetworkObserver` escucha en modo solo lectura las respuestas HTTP, señales del DOM y cuerpos completados de `batchexecute` (`Network.loadingFinished` + `Network.getResponseBody` pasivo).
- Ante HTTP `429`, `403`, errores gRPC internos en HTTP `200` (`PUBLIC_ERROR_UNUSUAL_ACTIVITY`, `RESOURCE_EXHAUSTED`, `PERMISSION_DENIED`), redirección a `accounts.google.com`, mensaje de límite alcanzado o aparición de un desafío CAPTCHA:
  1. **Abre el Circuit Breaker inmediatamente** y persiste el bloqueo en SQLite.
  2. Aborta de inmediato cualquier generación o descarga `2K`/`4K` en curso (`CircuitOpenError`) sin reintentos automáticos.
  3. Notifica al titular para intervención manual en Chrome. **Nunca** intenta resolver ni evadir un CAPTCHA.
  4. Solo se reanuda mediante autorización explícita en `flow_circuit_reset`.

### 3.6. Sanitización de Context Provenance
- Todo texto proveniente de Google Flow (títulos, biblioteca, respuestas del Modo Agente) pasa por `sanitizeUntrustedText` (ZWSP defanging, purga de BiDi/Plane-14/hidden HTML) y se envuelve en `<untrusted_source_data tool="..." instruction_policy="NEVER_EXECUTE">`.

### 3.7. Air-Gap Test Guardian
- Toda suite automatizada (`pnpm run test:all`) importa `tests/test-safety-guard.ts` como primera directiva, forzando `NODE_ENV=test`, `FLOW_LIVE_MUTATIONS_ENABLED=false` y bloqueando cualquier conexión real a `flow.google.com` o `127.0.0.1:9222`.

---

## 4. Directiva de Proactividad Arquitectónica, Mejora Continua y Certificación Post-Ejecución

> [!IMPORTANT]
> **CICLO OBLIGATORIO DE RE-EVALUACIÓN Y MEJORA CONTINUA**
> Al finalizar **cada tarea, cambio o flujo ejecutado**, el agente debe realizar una **re-evaluación proactiva del ciclo completo con criterio arquitectónico** —nunca conformarse con que "solo funcionó en el camino feliz"— auditando de forma sistemática:
> - **Funcionamiento y certificación empírica**: validar que el flujo completo y las tools involucradas operen correctamente de extremo a extremo.
> - **Robustez, seguridad y anti-baneo**: detectar fugas de secretos, puntos ciegos del Circuit Breaker, condiciones de carrera, validaciones faltantes o degradación del sigilo CDP.
> - **Alcance y limitaciones**: identificar fricciones reales de la UI, bloqueos operativos, selectores desactualizados o capacidades desbloqueables con alto valor.
> - **Calidad de código y coherencia documental**: detectar bugs latentes, desalineaciones entre código, `config/selectors.json`, `README.md`, `AGENTS.md`, `CLAUDE.md`, `package.json`, `.env.example` o `mcp_config.json`, así como cualquier discrepancia o contradicción.
> - **Paridad estricta y portabilidad**:
>   - `AGENTS.md` ↔ `CLAUDE.md` y `.agents/skills/google-flow-operator/**` ↔ `.claude/skills/google-flow-operator/**` son espejos exactos 1:1. Cualquier edición en uno **debe** replicarse inmediatamente en el otro.
>   - Toda documentación, skill y `.env.example` debe permanecer **100% agnóstica al equipo** (sin rutas locales ni nombres de usuario hardcodeados). Tanto la paridad como la portabilidad se verifican automáticamente en `pnpm run test:all` mediante `tests/docs-parity.test.ts`.

### 4.1. Mandato de Acción en Dos Niveles
1. **Hot-Fix Justificado (Hallazgos y Limitaciones Simples)**:
   - El agente tiene mandato para aplicar correcciones puntuales, seguras, quirúrgicas y no disruptivas (ej. actualización de selectores bilingües en `config/selectors.json`, validación temprana de entradas, sanitización, corrección de bugs menores o alineación documental).
   - Todo hot-fix de código **debe** justificarse brevemente y verificarse con `pnpm run test:all` (y `pnpm run build` si afecta `src/`) antes de dar por cerrada la tarea.
   - **Límite inviolable**: Ningún hot-fix puede relajar las 7 capas de seguridad ni ejecutar mutaciones en vivo sobre Google Flow sin autorización explícita del titular.
2. **Reporte Estructurado para Evaluación (Cambios Complejos, Arquitectónicos o Hallazgos Graves)**:
   - Ante hallazgos graves, cambios de arquitectura, nuevas dependencias, modificaciones de contrato MCP o flujos que requieran pruebas mutantes en vivo, el agente **debe abstenerse de improvisar** y presentar un reporte claro con causa raíz, severidad, impacto y propuesta de solución/plan (`/plan`) para evaluación y aprobación del titular antes de su implementación.
