import mongoose from 'mongoose';
import { ICrmUser } from '../../models/CrmUser.model';
import TimeOffRequest, {
  ITimeOffRequest,
  TimeOffPartialDay,
  TimeOffStatus,
  TimeOffType,
} from '../../models/TimeOffRequest.model';
import { ApiError } from '../../utils/ApiError';
import { canManageTeamShifts, dealershipIdOf, requireDealershipMember, requireTeamShiftManager } from './access';
import { rangesOverlap, requireDateString } from './dates';
import { notifyTeamShiftManagers, notifyTimeOffEmployee } from './notify';
import { loadStaffMember, matchesSearch, resolveDepartment, toStaffMember, toStaffMembers, loadActiveStaff } from './staff';

const TIME_OFF_TYPES = new Set<TimeOffType>(['pto', 'sick', 'personal', 'unpaid', 'bereavement', 'other']);
const PARTIAL_DAYS = new Set<TimeOffPartialDay>(['full', 'morning', 'afternoon']);
const STATUSES = new Set<TimeOffStatus>(['pending', 'approved', 'denied', 'canceled']);
const ACTIVE_OVERLAP_STATUSES: TimeOffStatus[] = ['pending', 'approved'];

function queryString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function serializeRequest(request: ITimeOffRequest | Record<string, any>, extras: Record<string, unknown> = {}) {
  return {
    id: String(request._id),
    dealershipId: String(request.dealershipId),
    employeeUserId: String(request.employeeUserId),
    employeeName: request.employeeName,
    departmentId: request.departmentId,
    departmentName: request.departmentName,
    type: request.type,
    startDate: request.startDate,
    endDate: request.endDate,
    partialDay: request.partialDay,
    reason: request.reason,
    status: request.status,
    reviewedByUserId: request.reviewedByUserId ? String(request.reviewedByUserId) : undefined,
    reviewedByName: request.reviewedByName,
    reviewedAt: request.reviewedAt,
    reviewNote: request.reviewNote,
    createdAt: request.createdAt,
    updatedAt: request.updatedAt,
    ...extras,
  };
}

async function findDepartmentConflicts(dealershipId: string, employee: ICrmUser, startDate: string, endDate: string) {
  const department = await resolveDepartment(dealershipId, employee.department);
  if (!employee.department && !department) return [];
  const staff = await toStaffMembers(dealershipId, await loadActiveStaff(dealershipId));
  const peerIds = staff
    .filter((member) => member.userId !== String(employee._id))
    .filter((member) => {
      if (department?._id && member.departmentId === department._id) return true;
      if (department?.key && member.departmentKey === department.key) return true;
      return Boolean(employee.department) && member.departmentRaw === employee.department;
    })
    .map((member) => member.userId);
  if (!peerIds.length) return [];

  const overlapping = await TimeOffRequest.find({
    dealershipId,
    employeeUserId: { $in: peerIds },
    status: { $in: ACTIVE_OVERLAP_STATUSES },
    startDate: { $lte: endDate },
    endDate: { $gte: startDate },
  }).lean();

  return overlapping.map((request) => ({
    employeeUserId: String(request.employeeUserId),
    employeeName: request.employeeName,
    startDate: request.startDate,
    endDate: request.endDate,
    status: request.status,
  }));
}

async function departmentOverlapCount(
  dealershipId: string,
  request: ITimeOffRequest | Record<string, any>,
  peers: Array<Record<string, any>>,
): Promise<number> {
  const departmentKey = request.departmentId || request.departmentName;
  if (!departmentKey) return 0;
  const overlappingPeers = new Set<string>();
  for (const peer of peers) {
    if (String(peer._id) === String(request._id)) continue;
    if (String(peer.employeeUserId) === String(request.employeeUserId)) continue;
    const sameDepartment = (request.departmentId && peer.departmentId === request.departmentId)
      || (request.departmentName && peer.departmentName === request.departmentName);
    if (!sameDepartment) continue;
    if (!ACTIVE_OVERLAP_STATUSES.includes(peer.status)) continue;
    if (rangesOverlap(request.startDate, request.endDate, peer.startDate, peer.endDate)) {
      overlappingPeers.add(String(peer.employeeUserId));
    }
  }
  return overlappingPeers.size;
}

export async function createTimeOffRequest(actorInput: ICrmUser | undefined, body: Record<string, unknown>) {
  const actor = requireDealershipMember(actorInput);
  const dealershipId = dealershipIdOf(actor);
  const canManage = await canManageTeamShifts(actor);
  const requestedEmployeeId = body.employeeUserId ? String(body.employeeUserId) : String(actor._id);
  if (requestedEmployeeId !== String(actor._id) && !canManage) {
    throw new ApiError(403, 'Only managers, HR, owners, and admins can submit time off for another employee.');
  }

  const employee = requestedEmployeeId === String(actor._id)
    ? actor
    : await loadStaffMember(dealershipId, requestedEmployeeId);

  if (!TIME_OFF_TYPES.has(body.type as TimeOffType)) {
    throw new ApiError(400, 'type must be pto, sick, personal, unpaid, bereavement, or other.');
  }
  const startDate = requireDateString(body.startDate, 'startDate');
  const endDate = requireDateString(body.endDate, 'endDate');
  if (startDate > endDate) throw new ApiError(400, 'startDate must be on or before endDate.');
  const partialDay = (body.partialDay == null || body.partialDay === '' ? 'full' : body.partialDay) as TimeOffPartialDay;
  if (!PARTIAL_DAYS.has(partialDay)) {
    throw new ApiError(400, 'partialDay must be full, morning, or afternoon.');
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : undefined;

  const overlapping = await TimeOffRequest.findOne({
    dealershipId,
    employeeUserId: employee._id,
    status: { $in: ACTIVE_OVERLAP_STATUSES },
    startDate: { $lte: endDate },
    endDate: { $gte: startDate },
  }).lean();
  if (overlapping) {
    throw new ApiError(409, 'This employee already has a pending or approved time-off request that overlaps those dates.');
  }

  const member = await toStaffMember(dealershipId, employee);
  const request = await TimeOffRequest.create({
    dealershipId,
    employeeUserId: employee._id,
    employeeName: employee.fullName,
    departmentId: member.departmentId,
    departmentName: member.departmentName,
    type: body.type,
    startDate,
    endDate,
    partialDay,
    reason,
    status: 'pending',
  });

  await notifyTeamShiftManagers({
    dealershipId,
    excludeUserId: String(actor._id),
    type: 'time_off_requested',
    title: 'Time-off request',
    message: `${employee.fullName} requested ${String(body.type).toUpperCase()} from ${startDate} to ${endDate}.`,
    requestId: String(request._id),
  });

  const departmentConflicts = await findDepartmentConflicts(dealershipId, employee, startDate, endDate);
  return { request: serializeRequest(request), departmentConflicts };
}

export async function listTimeOffRequests(actorInput: ICrmUser | undefined, query: Record<string, unknown>) {
  const actor = requireDealershipMember(actorInput);
  const dealershipId = dealershipIdOf(actor);
  const canManage = await canManageTeamShifts(actor);
  const scope = queryString(query.scope) === 'mine' || !canManage ? 'mine' : (queryString(query.scope) || 'team');
  const status = queryString(query.status) || 'all';
  if (status !== 'all' && !STATUSES.has(status as TimeOffStatus)) {
    throw new ApiError(400, 'status must be all, pending, approved, denied, or canceled.');
  }

  const filter: Record<string, unknown> = { dealershipId };
  if (scope === 'mine' || !canManage) filter.employeeUserId = actor._id;
  if (status !== 'all') filter.status = status;

  const startDate = query.startDate ? requireDateString(query.startDate, 'startDate') : undefined;
  const endDate = query.endDate ? requireDateString(query.endDate, 'endDate') : undefined;
  if (startDate && endDate && startDate > endDate) {
    throw new ApiError(400, 'startDate must be on or before endDate.');
  }
  if (startDate || endDate) {
    filter.startDate = { $lte: endDate || '9999-12-31' };
    filter.endDate = { $gte: startDate || '0000-01-01' };
  }

  const departmentId = queryString(query.departmentId);
  if (departmentId && canManage && scope !== 'mine') {
    const department = await resolveDepartment(dealershipId, departmentId);
    filter.$or = [
      { departmentId: department?._id || departmentId },
      { departmentName: department?.label || departmentId },
    ];
  }

  const requests = await TimeOffRequest.find(filter).sort({ startDate: 1, createdAt: -1 }).lean();
  const search = queryString(query.search);
  const staff = search ? await toStaffMembers(dealershipId, await loadActiveStaff(dealershipId)) : [];
  const staffById = new Map(staff.map((member) => [member.userId, member]));

  const visible = requests.filter((request) => {
    if (!search) return true;
    const member = staffById.get(String(request.employeeUserId));
    if (member && matchesSearch(member, search)) return true;
    return String(request.employeeName || '').toLowerCase().includes(search.toLowerCase());
  });

  const countFilter: Record<string, unknown> = { dealershipId };
  if (scope === 'mine' || !canManage) countFilter.employeeUserId = actor._id;
  const allForCounts = await TimeOffRequest.find(countFilter).select('status').lean();
  const counts = {
    all: allForCounts.length,
    pending: allForCounts.filter((row) => row.status === 'pending').length,
    approved: allForCounts.filter((row) => row.status === 'approved').length,
    denied: allForCounts.filter((row) => row.status === 'denied').length,
    canceled: allForCounts.filter((row) => row.status === 'canceled').length,
  };

  const overlapPool = canManage
    ? await TimeOffRequest.find({ dealershipId, status: { $in: ACTIVE_OVERLAP_STATUSES } }).lean()
    : [];

  const serialized = [];
  for (const request of visible) {
    const extras: Record<string, unknown> = {};
    if (canManage) {
      extras.departmentOverlapCount = await departmentOverlapCount(dealershipId, request, overlapPool);
    }
    if (!canManage) {
      serialized.push(serializeRequest(request, extras));
    } else {
      serialized.push(serializeRequest(request, extras));
    }
  }

  return { requests: serialized, counts, canManage };
}

async function loadScopedRequest(dealershipId: string, id: string) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'Invalid time-off request id.');
  const request = await TimeOffRequest.findById(id);
  if (!request) throw new ApiError(404, 'Time-off request not found.');
  if (String(request.dealershipId) !== String(dealershipId)) {
    throw new ApiError(403, 'You cannot access time-off requests from another dealership.');
  }
  return request;
}

export async function reviewTimeOffRequest(actorInput: ICrmUser | undefined, id: string, body: Record<string, unknown>) {
  const actor = await requireTeamShiftManager(actorInput);
  const dealershipId = dealershipIdOf(actor);
  const request = await loadScopedRequest(dealershipId, id);
  if (request.status !== 'pending') {
    throw new ApiError(409, 'Only pending time-off requests can be reviewed.');
  }
  if (body.decision !== 'approved' && body.decision !== 'denied') {
    throw new ApiError(400, 'decision must be approved or denied.');
  }
  request.status = body.decision;
  request.reviewedByUserId = actor._id as mongoose.Types.ObjectId;
  request.reviewedByName = actor.fullName;
  request.reviewedAt = new Date();
  request.reviewNote = typeof body.reviewNote === 'string' ? body.reviewNote.trim().slice(0, 500) : undefined;
  await request.save();

  await notifyTimeOffEmployee({
    dealershipId,
    userId: String(request.employeeUserId),
    type: body.decision === 'approved' ? 'time_off_approved' : 'time_off_denied',
    title: body.decision === 'approved' ? 'Time off approved' : 'Time off denied',
    message: body.decision === 'approved'
      ? `Your time-off request for ${request.startDate} to ${request.endDate} was approved.`
      : `Your time-off request for ${request.startDate} to ${request.endDate} was denied.`,
    requestId: String(request._id),
  });

  return { request: serializeRequest(request) };
}

export async function cancelTimeOffRequest(actorInput: ICrmUser | undefined, id: string) {
  const actor = requireDealershipMember(actorInput);
  const dealershipId = dealershipIdOf(actor);
  const canManage = await canManageTeamShifts(actor);
  const request = await loadScopedRequest(dealershipId, id);
  const isOwner = String(request.employeeUserId) === String(actor._id);

  if (!canManage && !isOwner) {
    throw new ApiError(403, 'You can only cancel your own time-off requests.');
  }
  if (!canManage && request.status !== 'pending') {
    throw new ApiError(403, 'You can only cancel a pending time-off request.');
  }
  if (canManage && request.status !== 'pending' && request.status !== 'approved') {
    throw new ApiError(409, 'Only pending or approved time-off requests can be canceled.');
  }

  request.status = 'canceled';
  await request.save();

  if (!isOwner) {
    await notifyTimeOffEmployee({
      dealershipId,
      userId: String(request.employeeUserId),
      type: 'time_off_canceled',
      title: 'Time off canceled',
      message: `Your time-off request for ${request.startDate} to ${request.endDate} was canceled.`,
      requestId: String(request._id),
    });
  }

  return { request: serializeRequest(request) };
}
