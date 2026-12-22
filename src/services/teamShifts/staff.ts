import mongoose from 'mongoose';
import CrmUser, { ICrmUser } from '../../models/CrmUser.model';
import { DepartmentEntry, findDepartmentEntry, getOrgDepartments } from '../department.service';
import { ApiError } from '../../utils/ApiError';

export interface StaffMember {
  userId: string;
  name: string;
  email: string;
  role: string;
  avatarUrl?: string | null;
  departmentRaw?: string | null;
  departmentId?: string;
  departmentName?: string;
  departmentKey?: string;
}

export function activeStaffFilter(dealershipId: string) {
  return {
    organizationId: dealershipId,
    isActive: true,
    isOffboarded: { $ne: true },
    isSystem: { $ne: true },
    isBot: { $ne: true },
  };
}

export async function loadActiveStaff(dealershipId: string): Promise<ICrmUser[]> {
  return CrmUser.find(activeStaffFilter(dealershipId))
    .select('fullName email username avatar role department organizationId isActive')
    .sort({ fullName: 1 })
    .lean() as unknown as ICrmUser[];
}

export async function loadStaffMember(dealershipId: string, userId: string): Promise<ICrmUser> {
  if (!mongoose.isValidObjectId(userId)) throw new ApiError(400, 'Invalid employee id.');
  const user = await CrmUser.findOne({ _id: userId, ...activeStaffFilter(dealershipId) });
  if (!user) throw new ApiError(404, 'Employee not found in this dealership.');
  return user;
}

export async function resolveDepartment(
  dealershipId: string,
  raw?: string | null,
): Promise<DepartmentEntry | undefined> {
  if (!raw) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return undefined;
  const byKeyOrLabel = await findDepartmentEntry(dealershipId, trimmed);
  if (byKeyOrLabel) return byKeyOrLabel;
  if (!mongoose.isValidObjectId(trimmed)) return undefined;
  const all = await getOrgDepartments(dealershipId);
  return all.find((department) => department._id === trimmed);
}

export function departmentMatches(member: StaffMember, department?: DepartmentEntry, raw?: string): boolean {
  if (!raw) return true;
  const needle = raw.trim().toLowerCase();
  if (!needle) return true;
  if (member.departmentId && member.departmentId === raw.trim()) return true;
  if (member.departmentKey && member.departmentKey.toLowerCase() === needle) return true;
  if (member.departmentName && member.departmentName.toLowerCase() === needle) return true;
  if (member.departmentRaw && member.departmentRaw.toLowerCase() === needle) return true;
  if (department) {
    return member.departmentId === department._id
      || member.departmentKey === department.key
      || (member.departmentName || '').toLowerCase() === department.label.toLowerCase();
  }
  return false;
}

export function matchesSearch(member: StaffMember, search?: string): boolean {
  const needle = String(search || '').trim().toLowerCase();
  if (!needle) return true;
  return [member.name, member.email, member.departmentName, member.role]
    .filter(Boolean)
    .some((value) => String(value).toLowerCase().includes(needle));
}

export async function toStaffMember(dealershipId: string, user: ICrmUser | Record<string, any>): Promise<StaffMember> {
  const department = await resolveDepartment(dealershipId, user.department);
  return {
    userId: String(user._id),
    name: user.fullName,
    email: user.email,
    role: user.role,
    avatarUrl: user.avatar || null,
    departmentRaw: user.department || null,
    departmentId: department?._id,
    departmentName: department?.label || user.department || undefined,
    departmentKey: department?.key,
  };
}

export async function toStaffMembers(dealershipId: string, users: Array<ICrmUser | Record<string, any>>): Promise<StaffMember[]> {
  const departments = await getOrgDepartments(dealershipId);
  return users.map((user) => {
    const raw = user.department ? String(user.department).trim() : '';
    const department = raw
      ? departments.find((entry) => entry.key === raw || entry.label.toLowerCase() === raw.toLowerCase() || entry._id === raw)
      : undefined;
    return {
      userId: String(user._id),
      name: user.fullName,
      email: user.email,
      role: user.role,
      avatarUrl: user.avatar || null,
      departmentRaw: user.department || null,
      departmentId: department?._id,
      departmentName: department?.label || user.department || undefined,
      departmentKey: department?.key,
    };
  });
}
