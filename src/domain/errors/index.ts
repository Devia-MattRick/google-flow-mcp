export class FlowError extends Error {
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
  }
}

export class ActionUnauthorizedError extends FlowError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('ACTION_UNAUTHORIZED', message, details);
  }
}

export class CircuitOpenError extends FlowError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('CIRCUIT_BREAKER_OPEN', message, details);
  }
}

export class QuotaExceededError extends FlowError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('QUOTA_EXCEEDED', message, details);
  }
}

export class DuplicatePromptError extends FlowError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('DUPLICATE_PROMPT_BLOCKED', message, details);
  }
}

export class FlowBrowserBusyError extends FlowError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('FLOW_BROWSER_BUSY', message, details);
  }
}

export class CdpSessionError extends FlowError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('CDP_SESSION_ERROR', message, details);
  }
}

export class SelectorNotFoundError extends FlowError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('SELECTOR_NOT_FOUND', message, details);
  }
}

export class InvalidPathError extends FlowError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('INVALID_PATH', message, details);
  }
}
