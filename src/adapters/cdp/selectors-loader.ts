import { readFileSync } from 'node:fs';

export interface ControlSelector {
  role: string;
  names?: string[];
  namePrefixes?: string[];
}

export interface FlowSelectorsConfig {
  $schema: string;
  updatedAt: string;
  origin: string;
  apiOrigins?: string[];
  authRedirectHosts: string[];
  limitOrBlockPhrases: string[];
  rpcErrorSignals?: string[];
  controls: Record<string, ControlSelector>;
}

/**
 * Dynamically loads selectors.json on demand so UI label updates take effect without recompiling.
 */
export function loadSelectors(selectorsPath: string): FlowSelectorsConfig {
  const raw = readFileSync(selectorsPath, 'utf8');
  return JSON.parse(raw) as FlowSelectorsConfig;
}
