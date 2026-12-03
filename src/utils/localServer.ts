/**
 * Whether this is a developer's computer connected to the live database.
 *
 * Developers run the TypeScript source (npm run dev) and have to name the live
 * database to use it; the live server runs the compiled build, so it is never
 * taken for a developer's computer, whatever its NODE_ENV or database override
 * says.
 */
export function isLocalServerOnLiveDatabase(env: NodeJS.ProcessEnv = process.env): boolean {
  const runningFromSource = __filename.endsWith('.ts');
  return runningFromSource && env.NODE_ENV !== 'production' && Boolean(String(env.ALLOW_PRODUCTION_DB ?? '').trim());
}
