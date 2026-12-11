# Requisitos del Usuario, Configuración y Playbooks de Flujos de Trabajo

Guía práctica paso a paso para que **usuarios** preparen su entorno y **Agentes IA** ejecuten ciclos limpios, seguros y reproducibles sobre Google Flow.

---

## 1. Requisitos del Usuario (Puesta en Marcha Completa)

### Paso 1 — Dependencias y entorno local
- **Node.js `>= 22.12.0`** (requerido para `node:sqlite` nativo).
- **pnpm `>= 10.0.0`**.
- Instalar dependencias en la raíz del repositorio (`<PATH_TO_REPO>`):
  ```powershell
  pnpm install
  ```

### Paso 2 — Lanzar Chrome de depuración en puerto `9222` y crear acceso directo en el Escritorio
Debes iniciar un Chrome dedicado con depuración remota local (`127.0.0.1:9222`), perfil persistente separado y el flag anti-detección obligatorio:

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" `
  --remote-debugging-port=9222 `
  --user-data-dir="$env:USERPROFILE\.chrome-debug-profile" `
  --disable-blink-features=AutomationControlled `
  --no-first-run `
  --no-default-browser-check `
  https://flow.google.com/
```

#### Opción recomendada: Crear un Acceso Directo en el Escritorio (Windows)
Para abrir esta sesión con un doble clic sin memorizar flags, ejecuta este bloque en PowerShell (crea `Google Chrome (Flow CDP 9222).lnk` en tu Escritorio):

```powershell
$chromePath = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LocalAppData\Google\Chrome\Application\chrome.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $chromePath) { throw "No se encontró chrome.exe en rutas estándar." }

$profileDir = Join-Path $env:USERPROFILE ".chrome-debug-profile"
$desktopDir = [Environment]::GetFolderPath("Desktop")
$shortcutPath = Join-Path $desktopDir "Google Chrome (Flow CDP 9222).lnk"

$wsh = New-Object -ComObject WScript.Shell
$shortcut = $wsh.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $chromePath
$shortcut.Arguments = "--remote-debugging-port=9222 --user-data-dir=`"$profileDir`" --disable-blink-features=AutomationControlled --no-first-run --no-default-browser-check https://flow.google.com/"
$shortcut.WorkingDirectory = Split-Path $chromePath
$shortcut.IconLocation = "$chromePath,0"
$shortcut.Description = "Google Chrome con CDP 9222 dedicado para google-flow-mcp"
$shortcut.Save()

Write-Host "Acceso directo creado en: $shortcutPath"
```

*Alternativa manual (GUI de Windows)*: Clic derecho en el Escritorio -> **Nuevo -> Acceso directo** -> pegar la ruta de `chrome.exe` entre comillas seguida de los mismos argumentos -> nombrar como `Google Chrome (Flow CDP 9222)`.

> **Convivencia segura**: El servidor usa `.profile.lease` en el mismo directorio de perfil para coordinarse con otros MCPs (como `socials-media-control`) y nunca cierra Chrome ni toca otras pestañas.
> **Nota importante**: Si ya tienes otra ventana de Chrome usando exactamente el mismo `--user-data-dir`, ciérrala antes de lanzar el acceso directo para asegurar que el puerto `9222` quede en escucha.

### Paso 3 — Login manual en Google y apertura de Google Flow
1. En ese Chrome recién abierto, inicia sesión manualmente con tu cuenta de Google (con acceso a Google One / Flow).
2. Abre una pestaña en **`https://flow.google.com/`** y verifica que cargue tu panel de proyectos (sin redirección a `accounts.google.com`).
3. Mantén esa pestaña abierta mientras trabajas con el agente.

### Paso 4 — Configurar `.env` para aprobación y control de flujo
Copia `.env.example` a `.env` (`Copy-Item .env.example .env`) y ajusta las variables clave:

| Variable | Valor por defecto | Qué controla |
| :--- | :--- | :--- |
| `FLOW_CDP_URL` | `http://127.0.0.1:9222` | Endpoint CDP (política Loopback-Strict anti-SSRF; solo `127.0.0.1`/`localhost`/`::1`). |
| `FLOW_CHROME_PROFILE_DIR` | `%USERPROFILE%\.chrome-debug-profile` | Carpeta donde se coordina `.profile.lease`. Debe coincidir con `--user-data-dir`. |
| `FLOW_LIVE_MUTATIONS_ENABLED` | `"false"` | **Interruptor Maestro (Kill-Switch)**. En `"false"`, toda mutación confirmada corre como `DRY_RUN_SIMULATED`. Cambia a `"true"` **solo** cuando quieras ejecutar acciones reales en Google Flow. |
| `FLOW_ACTION_CONFIRMATION_PASSPHRASE` | *(obligatorio)* | Contraseña secreta del titular (mín. 6 caracteres). El agente **nunca** debe adivinarla ni leerla por su cuenta para auto-aprobarse: el usuario la entrega explícitamente tras revisar el Preview. |
| `FLOW_MRTR_HMAC_SECRET` | *(opcional, recomendado)* | Clave dedicada ≥ 16 caracteres para firmar tokens `mrtrState`. Si se omite, se genera una clave efímera por proceso. |
| `FLOW_HOURLY_GENERATION_LIMIT` / `FLOW_DAILY_GENERATION_LIMIT` | `10` / `40` | Cuotas anti-spam persistidas en SQLite. |
| `FLOW_MIN_COOLDOWN_MS` / `FLOW_MAX_COOLDOWN_MS` | `10000` / `30000` | Enfriamiento gaussiano biomimético entre generaciones consecutivas. |
| `FLOW_HOURLY_UPSCALE_LIMIT` | `10` | Límite horario para descargas con upscale `1K`/`2K`/`4K`. |
| `FLOW_MIN_UPSCALE_COOLDOWN_MS` / `FLOW_MAX_UPSCALE_COOLDOWN_MS` | `18000` / `38000` | Enfriamiento biomimético dedicado entre upscales `1K`/`2K`/`4K`. |
| `FLOW_DEFAULT_DOWNLOAD_DIR` | `<PATH_TO_REPO>/downloads` | Carpeta destino por defecto de previews y upscales (auto-resuelta si se omite). |
| `FLOW_DB_PATH` | `<PATH_TO_REPO>/data/flow-safety.sqlite` | Base de datos SQLite WAL (cuotas, nonces MRTR, Circuit Breaker y `audit_log` SHA-256). |
| `FLOW_SELECTORS_PATH` | `<PATH_TO_REPO>/config/selectors.json` | Mapa dinámico de selectores ARIA bilingües (`es`/`en`). |

> **Importante**: Después de cambiar `FLOW_LIVE_MUTATIONS_ENABLED` o `FLOW_ACTION_CONFIRMATION_PASSPHRASE` en `.env`, **reinicia el servidor MCP** para que tome el nuevo entorno.

### Paso 5 — Instalación y Configuración de MCP Tools en Antigravity y Claude Code / Desktop

Antes de registrar el servidor, asegúrate de haber ejecutado `pnpm install` (y opcionalmente `pnpm run build` si prefieres ejecutar el bundle compilado `dist/src/mcp/server.js` con `node` puro).

#### A. Entorno Antigravity (`mcp_config.json`)
1. Abre la configuración MCP de Antigravity (o edita directamente `%USERPROFILE%\.gemini\antigravity\mcp_config.json`).
2. Añade el bloque `google-flow` dentro de `mcpServers`:
   ```json
   {
     "mcpServers": {
       "google-flow": {
         "command": "npx",
         "args": ["tsx", "<PATH_TO_REPO>/src/mcp/server.ts"],
         "env": {
           "FLOW_CDP_URL": "http://127.0.0.1:9222"
         }
       }
     }
   }
   ```
   *(Alternativa sin `tsx`, más rápida tras ejecutar `pnpm run build`)*:
   ```json
   {
     "mcpServers": {
       "google-flow": {
         "command": "node",
         "args": ["--no-warnings=ExperimentalWarning", "<PATH_TO_REPO>/dist/src/mcp/server.js"],
         "env": {
           "FLOW_CDP_URL": "http://127.0.0.1:9222"
         }
       }
     }
   }
   ```
3. Guarda el archivo y recarga los servidores MCP en Antigravity.

#### B. Entorno Claude Code (CLI / IDE) y Claude Desktop

**Opción 1 — Claude Code (CLI, recomendado)**:
Registra el servidor directamente desde PowerShell (usa `--scope user` para disponibilidad global o `--scope project` para guardarlo en `.mcp.json`):
```powershell
# Usando el bundle compilado (recomendado en Windows tras pnpm run build):
claude mcp add --transport stdio --scope user google-flow -- node --no-warnings=ExperimentalWarning "<PATH_TO_REPO>/dist/src/mcp/server.js"

# O vía tsx directamente sin compilar (Windows):
claude mcp add --transport stdio --scope user google-flow -- cmd /c npx tsx "<PATH_TO_REPO>/src/mcp/server.ts"

# En macOS / Linux vía tsx:
claude mcp add --transport stdio --scope user google-flow -- npx tsx "<PATH_TO_REPO>/src/mcp/server.ts"
```
Verifica el registro con `claude mcp list`.

**Opción 2 — Claude Desktop (`claude_desktop_config.json`)**:
1. Abre **Claude Desktop -> Settings -> Developer -> Edit Config** (o edita el archivo directamente):
   - **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`
   - **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
2. Añade la entrada en `mcpServers` (en Windows se recomienda `node` apuntando a `dist/src/mcp/server.js` tras `pnpm run build`, o `cmd /c npx` para evitar fallos de resolución de `.cmd`):
   ```json
   {
     "mcpServers": {
       "google-flow": {
         "command": "node",
         "args": ["--no-warnings=ExperimentalWarning", "<PATH_TO_REPO>/dist/src/mcp/server.js"],
         "env": {
           "FLOW_CDP_URL": "http://127.0.0.1:9222"
         }
       }
     }
   }
   ```
3. Cierra completamente Claude Desktop (incluyendo el icono de la bandeja del sistema) y vuelve a abrirlo.

> **Nota sobre `.env`**: El servidor carga automáticamente `<PATH_TO_REPO>/.env` al arrancar (`loadDotEnvIfPresent`). Nunca escribas `FLOW_ACTION_CONFIRMATION_PASSPHRASE` ni `FLOW_MRTR_HMAC_SECRET` en `mcp_config.json` ni en `claude_desktop_config.json`; mantenlos exclusivamente en `.env` (ignorado por Git).
> *(Reemplaza `<PATH_TO_REPO>` por la ruta absoluta donde clonaste `google-flow-mcp` en tu equipo, usando barras `/` en JSON para máxima compatibilidad).*

### Paso 6 — Verificación previa al primer uso
```powershell
pnpm run cli -- doctor
pnpm run cli -- health
pnpm run cli -- inspect
```
Todos deben devolver código de salida `0` (`cdpReachable: true`, `flowTabFound: true`, `circuitBreaker.isOpen: false`, `auditChain.valid: true`).

---

## 2. Cómo Solicitar Tareas al Agente (Guía para el Usuario)

Para obtener resultados rápidos y sin fricciones, indica al agente:
1. **Proyecto**: si usar el proyecto activo, seleccionar uno existente o crear uno nuevo con nombre específico.
2. **Formato y calidad**: relación de aspecto (ej. `4:5`, `9:16`, `16:9`, `1:1`), resolución de generación (`1K` o `4K`), variantes (`x1`..`x4`), modelo y nivel de razonamiento (`low`/`medium`/`high`).
3. **Referencias (Ingredientes)**: rutas locales de imágenes o qué asset de la biblioteca reutilizar.
4. **Carpeta y prefijo de descarga**: ej. `downloads/mi-campana` y prefijo `slide01`.
5. **Confirmación HITL**: el agente siempre te mostrará un **Preview** con resumen, parámetros y cuota restante; respóndele aprobando y proporcionando tu `confirmationPassphrase` (y verifica que `FLOW_LIVE_MUTATIONS_ENABLED="true"` en `.env` si deseas ejecución real).

---

## 3. Playbooks de Flujos de Trabajo Certificados

### Playbook A — Generación Individual con Referencia Visual (Img2Img / Ingredientes)
1. **Inspección**: `flow_health_check` -> `flow_project_inspect`.
2. **Proyecto**: si hace falta, `flow_project_select_or_create` (`mode: "create"`, `projectName: "..."`) en 2 fases.
3. **Configuración**: `flow_configure` (ej. `mediaType: "image"`, `aspectRatio: "4:5"`, `resolution: "1K"`, `count: 2`, `agentMode: false`) en 2 fases.
4. **Adjuntar ingrediente**: `flow_ingredient_attach` con `filePaths: ["<PATH_TO_IMAGE>/ref.png"]` (o `assetQuery` / `assetIndex` si ya está en la biblioteca) en 2 fases.
5. **Generar**: `flow_generate` con el prompt, `downloadDir` y `fileNamePrefix` en 2 fases.
6. **Inspeccionar previews**: revisar los `.webp` descargados pasivamente.
7. **Upscale ganador**: ejecutar `flow_asset_download` (`resolution: "2K"` o `"4K"`, usando `assetQuery` o `assetIndex`) solo sobre la variante ganadora.

### Playbook B — Producción de Carrusel Multi-Slide (Anti-Spam Friendly)
1. **Ancla visual (Capa 1)**: Generar o subir la imagen base de estilo/mockup.
2. **Marcadores explícitos obligatorios**: Incluir un marcador único al inicio de cada prompt (`Slide 01`, `Slide 02`, ... o `01 / 06`, `02 / 06`) para que el motor de deduplicación eleve el umbral de similitud de `85%` a `96%` y no bloquee slides que comparten boilerplate de estilo.
3. **Ritmo secuencial**: Generar slide por slide (`count: 2` recomendado para elegir la mejor composición), dejando que el `BiomimeticPacer` respete el cooldown de `10–30s`.
4. **Curación antes de upscale**: Revisar todas las previews `.webp` descargadas en la carpeta del proyecto.
5. **Descarga `2K`/`4K` selectiva e individual**: Descargar en alta resolución únicamente las muestras ganadoras, respetando el límite de `10` upscales/hora y el cooldown de `18–38s`.

### Playbook C — Diagnóstico y Recuperación de Incidentes (Circuit Breaker / UI Drift)
1. **Diagnóstico sin mutar**:
   ```powershell
   pnpm run cli -- doctor --compact
   pnpm run cli -- safety --compact
   pnpm run cli -- verify-audit --compact
   ```
2. **Si el Circuit Breaker está abierto**:
   - Revisar `circuitBreaker.reason` y `circuitBreaker.lastSignal` (`HTTP_429`, `HTTP_403`, `AUTH_REDIRECT`, `RPC_ERROR:*`, `DOM_SIGNAL:*`).
   - Pedir al usuario que abra Chrome `9222`, resuelva el login o CAPTCHA manualmente o espere el enfriamiento de cuota.
   - Una vez confirmado por el usuario, ejecutar `flow_circuit_reset` (Preview -> confirmación con passphrase -> Live).
3. **Si falla un selector (`SELECTOR_NOT_FOUND`)**:
   - Ejecutar `pnpm run cli -- ax-controls --role button,menuitem,radio --match "<palabra>" --compact`.
   - Añadir la nueva etiqueta bilingüe (`es`/`en`) en `config/selectors.json` (se carga dinámicamente sin recompilar).
   - Ejecutar `pnpm run test:all` para certificar integridad Air-Gap.
