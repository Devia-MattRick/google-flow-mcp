# `google-flow-mcp`

Servidor MCP independiente (**v2.0.0 — 20 Tools Cohesivas — TypeScript + CDP Puro `ws` + `node:sqlite` nativo**) para automatizar de forma segura, sigilosa y auditable **Google Flow (`https://flow.google.com/`)** dentro de proyectos (Imágenes, Vídeos Omni/Veo, Agente de Flow y Memoria, Personajes, Mis Herramientas, Biblioteca/Colecciones/Vista, Edición de Imagen y Escenas) sobre tu navegador autenticado en el puerto `9222`.

## Características Principales
- **Zero-Injection Pure CDP**: Cero Playwright/Puppeteer, cero scripts inyectados en la página. Política estricta `Detach-Only` (jamás invoca `Browser.close` ni toca pestañas ajenas).
- **7 Capas de Seguridad y Anti-Baneo**:
  1. Aislamiento por origen (`https://flow.google.com/*`) + `ProfileLease` interoperable con `socials-media-control`.
  2. Biomimética gaussiana Box-Muller + micro-jitter de clics dentro del bounding box.
  3. Doble factor Human-in-the-Loop (**MRTR SEP-2322** HMAC-SHA256 + `ahash` + nonce anti-replay en SQLite + `FLOW_ACTION_CONFIRMATION_PASSPHRASE`).
  4. Interruptor maestro Kill-Switch (`FLOW_LIVE_MUTATIONS_ENABLED="false"` por defecto).
  5. Cola estrictamente secuencial (máx. 1 generación concurrente) + cuotas horaria/diaria en SQLite + deduplicación Sørensen-Dice ≥ 85%.
  6. Circuit Breaker pasivo ante HTTP `429`/`403`, redirecciones a `accounts.google.com` o desafíos CAPTCHA.
  7. Sanitización de `Context Provenance` contra prompt injection.

---

## Instalación y Configuración

1. Instalar dependencias:
   ```powershell
   pnpm install
   ```
2. Copiar `.env.example` a `.env` y configurar tu contraseña secreta:
   ```powershell
   Copy-Item .env.example .env
   ```
3. Iniciar tu Chrome de depuración con el flag anti-detección obligatorio:
   ```powershell
   chrome.exe --remote-debugging-port=9222 --user-data-dir="%USERPROFILE%\.chrome-debug-profile" --disable-blink-features=AutomationControlled --no-first-run --no-default-browser-check
   ```
4. Abrir `https://flow.google.com/` en una pestaña y verificar salud (Solo Lectura):
   ```powershell
   pnpm run cli -- --help
   pnpm run cli -- doctor
   pnpm run cli -- health
   pnpm run cli -- inspect
   ```

---

## CLI Diagnóstico Solo-Lectura (Dual-Surface Companion)

Además del servidor MCP, el proyecto incluye un CLI diagnóstico **estrictamente solo-lectura** con salida JSON estructurada (`src/cli/index.ts`), `--help`, `--version`, `--compact` y códigos de salida semánticos (`0` OK, `1` Error, `2` Uso inválido, `3` CDP no disponible, `4` Circuit Breaker / Auth / Audit bloqueado):

```powershell
pnpm run cli -- doctor
pnpm run cli -- verify-audit
pnpm run cli -- library --limit 10 --offset 0 --no-urls --compact
pnpm run cli -- ax-controls --role button,menuitem --match "Descargar" --limit 25
```

- **Skill operativa para agentes y usuarios**: [.agents/skills/google-flow-operator/SKILL.md](./.agents/skills/google-flow-operator/SKILL.md) (espejada 1:1 en [.claude/skills/google-flow-operator/SKILL.md](./.claude/skills/google-flow-operator/SKILL.md) para descubrimiento nativo en Claude Code)
- **SOP de ingeniería (7 fases)**: [HARNESS.md](./HARNESS.md)

---

## Registro en Antigravity / Cliente MCP

Añade esta entrada en tu configuración de servidores MCP (por ejemplo, `mcp_config.json`):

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

---

## Mantenimiento ante cambios de UI de Google Flow

Todos los roles y etiquetas ARIA (`es`/`en`) viven en `config/selectors.json`, que se lee dinámicamente en cada sesión. Si Google Labs renombra un botón o radio, basta con añadir el nuevo nombre en `config/selectors.json` sin recompilar ni reiniciar el servidor.

## Tests (Air-Gap Garantizado)
```powershell
pnpm run typecheck
pnpm run test:all
```
