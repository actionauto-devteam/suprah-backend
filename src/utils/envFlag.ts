/**
 * Feature flags that ship on.
 *
 * Unset or blank means enabled, so a deploy does not need a VPS env edit.
 * `false`, `0`, `off`, and `no` turn that one flag off. That is the runtime
 * rollback for the flag.
 */
const OFF = new Set(['0', 'false', 'off', 'no']);

export function envEnabled(name: string): boolean {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return true;
  return !OFF.has(String(raw).trim().toLowerCase());
}
