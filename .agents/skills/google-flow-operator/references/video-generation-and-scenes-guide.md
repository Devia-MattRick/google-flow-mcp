# Guía SSOT de Generación, Edición y Flujo de Vídeos en Google Flow (`google-flow-mcp` v2.0.0)

Esta referencia es la **Fuente Única de Verdad (SSOT)** para planificar, generar, extender, ensamblar y descargar vídeos dentro de un proyecto de Google Flow (`https://flow.google.com/project/<id>`) mediante `google-flow-mcp`.

---

## 1. Capacidades, Parámetros y Economía de Puntos en Google Flow Vídeo

| Dimensión | Valores Soportados en Flow | Notas Operativas y Costos Empíricos |
| :--- | :--- | :--- |
| **Modelos de Vídeo** | `Omni 1.2 Flash`, `Veo 3.1 - Lite` | Seleccionables en `flow_configure({ mediaType: "video", model })`. |
| **Sub-modos** | `Fotogramas` (`frames`) / `Ingredientes` (`ingredients`) | `Ingredientes` permite adjuntar múltiples slides/imágenes/vídeos/voces/caracteres; `Fotogramas` usa fotograma de inicio/fin. |
| **Relación de Aspecto** | `16:9` (horizontal), `9:16` (vertical) | En Vídeo son controles `radio` directos (no dropdown). `flow_configure` los detecta automáticamente. |
| **Resolución** | `360p`, `720p` (generación) · `720p` / `1080p` (descarga/upscale) | **Buena práctica**: prototipar siempre en `360p` (`x1`) y descargar/reescalar a `720p` solo los resultados aprobados. |
| **Duración por Clip** | `3 s` – `15 s` (slider `Longitud`, rango `0..12`) | **Límite nativo por clip: `15 s`**. Para vídeos de `30 s`, `45 s` o `60 s+` usar las Metodologías A, B o C en `Escenas`. |
| **Conteo de Lote** | `x1`, `x2`, `x3`, `x4` | Usar `x1` para control de presupuesto de puntos. |
| **Costo Real Empírico (`Omni 1.2 Flash`)** | `3 s` @ `360p` `x1` = **`3 puntos`**<br>`15 s` @ `360p` `x1` = **`20 puntos`**<br>`8 s` @ `720p` `x2` = **`48 puntos`** | `flow_configure` lee y retorna `estimatedPoints` del popover antes de cerrar. `SafetyEngine` valida contra `FLOW_MAX_POINTS_PER_ACTION` (`60`) y `FLOW_DAILY_POINTS_LIMIT` (`250`). |

---

## 2. Las 3 Metodologías Oficiales de Producción de Vídeo

`google-flow-mcp` v2.0.0 soporta **las 3 metodologías** de producción y continuación de vídeo dentro de un proyecto:

| Metodología | Caso de Uso Ideal | Tools MCP Involucradas | Ventaja Clave |
| :--- | :--- | :--- | :--- |
| **Metodología A — Chat (`Ingredientes`) + Ensamblaje en `Escenas` (`N × 15s`)** | Vídeos estructurados de `30s–60s+` con múltiples slides/escenas distintas (ej. carrusel de 6 slides repartido en 3+3). | `flow_configure` → `flow_ingredient_attach` → `flow_generate` (×N) → `flow_scene_manage` (`create`, `add_clip`, `export_scene`) | Control **100% determinista** de resolución (`360p`), orden de slides, duración exacta (`15s + 15s = 30s`) y costo mínimo de puntos. |
| **Metodología B — Extensión Nativa Frame-a-Frame en `Escenas` (`Ampliar`)** | Planos secuencia continuos donde cada tramo debe continuar exactamente desde el último fotograma del clip anterior. | `flow_configure` → `flow_generate` (Clip 1) → `flow_scene_manage` (`create`, `add_clip`, `extend_clip`, `export_scene`) | Máxima continuidad visual cuadro a cuadro sin cortes perceptibles. |
| **Metodología C — Orquestación con Agente de Flow (`Agente de Flow`)** | Ideación creativa rápida, storyboards exploratorios o briefs de alto nivel donde el agente propone el plan de clips. | `flow_agent_manage` (`inspect_settings`, `configure_settings`, `memory_add`, `chat_send`, `chat_respond_plan`) | Flujo conversacional de alto nivel con memoria de estilo persistente por proyecto. |

---

## 3. Playbooks Paso a Paso por Metodología

### Metodología A: Vídeo Continuado de `30s` (`2 × 15s`) con 6 Slides (Recomendada para Producción Determinista)

1. **Inspección y selección de proyecto (Solo Lectura + HITL)**:
   - `flow_project_select_or_create({ mode: "select", projectId })` y `flow_library_list({ limit: 50, includeUrls: false })` para identificar los índices exactos de los 6 slides en orden narrativo.
2. **Configuración de Vídeo económico (`16:9` · `360p` · `15s` · `x1`)**:
   - `flow_configure({ mediaType: "video", videoMode: "ingredients", aspectRatio: "16:9", resolution: "360p", durationSeconds: 15, count: 1, agentMode: false })`.
   - Verificar en la respuesta `applied.estimatedPoints` (ej. `20` puntos).
3. **Generación de Clip 1 (`00:00`–`00:15`, Slides 01–03)**:
   - Adjuntar Slides 01, 02 y 03 secuencialmente con `flow_ingredient_attach({ assetIndex })`.
   - Ejecutar `flow_generate({ mediaType: "video", estimatedPoints: 20, prompt: "Part 1 (0s-15s)...", timeoutSeconds: 300 })`.
4. **Generación de Clip 2 (`00:15`–`00:30`, Slides 04–06)**:
   - Re-consultar `flow_library_list` (el Clip 1 recién creado desplaza los índices en `+1`).
   - Adjuntar Slides 04, 05 y 06 con `flow_ingredient_attach({ assetIndex })`.
   - Ejecutar `flow_generate({ mediaType: "video", estimatedPoints: 20, prompt: "Scene 02 — Part 2 (15s-30s)...", timeoutSeconds: 300 })` (incluir marcador explícito `Scene 02` / `Part 2` para evitar falsos positivos en deduplicación Sørensen-Dice).
5. **Ensamblaje en `Escenas` (`Duración total: 00:30:00`)**:
   - `flow_scene_manage({ action: "create", sceneName: "..." })`
   - `flow_scene_manage({ action: "add_clip", sceneName: "<título Clip 1>" })`
   - `flow_scene_manage({ action: "add_clip", sceneName: "<título Clip 2>" })`
   - Exportar/descargar el resultado unido con `flow_scene_manage({ action: "export_scene" })` o descargar clips individuales en `720p` con `flow_asset_download({ assetQuery, resolution: "720p" })`.

### Metodología B: Extensión Nativa Frame-a-Frame (`Escenas` → `Ampliar`)

1. Generar el clip inicial (`3s–15s`) mediante `flow_configure` + `flow_generate({ mediaType: "video" })`.
2. Crear o abrir una escena (`flow_scene_manage({ action: "create" })`) y añadir el clip base (`flow_scene_manage({ action: "add_clip", sceneName })`).
3. Extender desde el último fotograma:
   - `flow_scene_manage({ action: "extend_clip", prompt: "Continúa el movimiento de cámara...", estimatedPoints: 20 })`.
   - Flujo UI automatizado: pulsa `Añadir vídeo` → `menuitem "Ampliar"` → inyecta el prompt de continuación → pulsa `Iniciar generación`.
4. Repetir si se requieren más tramos (siempre respetando `FLOW_HOURLY_VIDEO_LIMIT` y `FLOW_DAILY_POINTS_LIMIT`) y finalizar con `flow_scene_manage({ action: "export_scene" })`.

### Metodología C: Orquestación Conversacional con `Agente de Flow`

1. **Auditar configuración del agente (Solo Lectura)**:
   - `flow_agent_manage({ action: "inspect_settings" })` — verificar que `confirmBeforeGenerate` esté en `"always"`.
2. **Fijar reglas de estilo y presupuesto en Memoria (HITL)**:
   - `flow_agent_manage({ action: "memory_add", memoryText: "Usar formato 16:9, estilo motion design cyber-dark y transiciones dinámicas." })`
   - Opcional: `flow_agent_manage({ action: "configure_settings", defaultVideoModel: "Omni 1.2 Flash" })` (nunca desactivar confirmación salvo override explícito `FLOW_ALLOW_AGENT_AUTO_GENERATE="true"`).
3. **Enviar brief y aprobar plan paso a paso (HITL)**:
   - `flow_agent_manage({ action: "chat_send", message: "Crea un storyboard de vídeo de 30s usando los 6 slides..." })`
   - Revisar el plan devuelto (sanitizado en `<untrusted_source_data>`) junto al titular y autorizar explícitamente con `flow_agent_manage({ action: "chat_respond_plan", planDecision: "approve" | "reject" })`.

---

## 4. Protocolo de Descarga, Upscaling y Guardrails de Vídeo

- **Descarga individual `720p` / `1080p` `.mp4`**: usar `flow_asset_download({ assetQuery: "<etiqueta>", resolution: "720p" })` (emplea `cdp_native_upscale` con staging atómico 2PC y cooldown biomimético dedicado `18s–38s`).
- **Cuotas y enfriamiento de Vídeo (SQLite WAL)**:
  - `FLOW_HOURLY_VIDEO_LIMIT="4"` · `FLOW_DAILY_VIDEO_LIMIT="12"`
  - `FLOW_MIN_VIDEO_COOLDOWN_MS="25000"` · `FLOW_MAX_VIDEO_COOLDOWN_MS="60000"`
  - `FLOW_MAX_POINTS_PER_ACTION="60"` · `FLOW_DAILY_POINTS_LIMIT="250"`
  - `FLOW_ALLOW_AGENT_AUTO_GENERATE="false"` (bloquea `confirmBeforeGenerate: "never"` por defecto).
- **Regla anti-baneo**: cero paralelismo (1 vídeo a la vez), nunca forzar reintentos tras `CIRCUIT_BREAKER_OPEN`, y escalar a `720p`/`1080p` únicamente los clips ganadores.
