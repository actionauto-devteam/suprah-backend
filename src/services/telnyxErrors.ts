export class TelnyxError extends Error {
  status: number;
  detail: any;
  constructor(status: number, detail: any) {
    super(`Telnyx API error ${status}: ${JSON.stringify(detail)?.slice(0, 500)}`);
    this.status = status;
    this.detail = detail;
  }
}

export class LocalUiAcceptanceModeBlockedError extends Error {
  constructor(method: string, path: string) {
    super(`[LOCAL_UI_ACCEPTANCE_MODE] Blocked outbound Telnyx request: ${method} ${path}`);
  }
}

export function isTelnyxRejection(error: unknown): boolean {
  if (error instanceof LocalUiAcceptanceModeBlockedError) return true;
  return error instanceof TelnyxError && error.status >= 400 && error.status < 500;
}

export function isRequestTimeout(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

export function isCallGoneError(error: unknown): boolean {
  return error instanceof TelnyxError && (error.status === 404 || error.status === 422);
}
