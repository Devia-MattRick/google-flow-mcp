# `google-flow-mcp`

Servidor MCP independiente (**TypeScript + CDP Puro `ws` + `node:sqlite` nativo**) para automatizar de forma segura, sigilosa y auditable **Google Flow (`https://flow.google.com/`)** sobre tu navegador autenticado en el puerto `9222`.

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
   chrome.exe --remote-debugging-port=9222 --user-data-dir="C:\Users\devia\.chrome-debug-profile" --disable-blink-features=AutomationControlled --no-first-run --no-default-browser-check
   ```
4. Abrir `https://flow.google.com/` en una pestaña y verificar salud (Solo Lectura):
   ```powershell
   pnpm run cli -- health
   pnpm run cli -- inspect
   ```

---

## Registro en Antigravity / Cliente MCP

Añade esta entrada en tu configuración de servidores MCP (por ejemplo, `mcp_config.json`):

```json
{
  "mcpServers": {
    "google-flow": {
      "command": "npx",
      "args": ["tsx", "k:/google-flow-mcp/src/mcp/server.ts"],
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
