/**
 * Who may buy, change or cancel a dealership's plan: its owner and its admins.
 * Suprah super admins set plans in Admin instead, so they are not included.
 * Shared by plan billing and by other dealership settings that follow the same rule.
 */
export function canManagePlan(
  user: { _id?: unknown; role?: string | null } | null | undefined,
  orgRole: string | null | undefined,
  org: { ownerId?: unknown } | null | undefined,
): boolean {
  if (!user || user.role === 'super_admin') return false;
  if (orgRole === 'admin' || user.role === 'admin') return true;
  return !!org?.ownerId && String(org.ownerId) === String(user._id);
}
