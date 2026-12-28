import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import * as shifts from '../services/teamShifts/shifts.service';
import * as timeOff from '../services/teamShifts/timeOff.service';

export const getBoard = asyncHandler(async (req: Request, res: Response) => {
  res.json(await shifts.getShiftBoard(req.crmUser, req.query as Record<string, unknown>));
});

export const getWeek = asyncHandler(async (req: Request, res: Response) => {
  res.json(await shifts.getShiftWeek(req.crmUser, req.query as Record<string, unknown>));
});

export const listSchedules = asyncHandler(async (req: Request, res: Response) => {
  res.json(await shifts.listShiftSchedules(req.crmUser));
});

export const updateSchedule = asyncHandler(async (req: Request, res: Response) => {
  res.json(await shifts.updateShiftSchedule(req.crmUser, req.params.userId, req.body || {}));
});

export const bulkUpdateSchedules = asyncHandler(async (req: Request, res: Response) => {
  res.json(await shifts.bulkUpdateShiftSchedules(req.crmUser, req.body || {}));
});

export const upsertOverride = asyncHandler(async (req: Request, res: Response) => {
  res.json(await shifts.upsertShiftOverride(req.crmUser, req.body || {}));
});

export const createTimeOff = asyncHandler(async (req: Request, res: Response) => {
  res.status(201).json(await timeOff.createTimeOffRequest(req.crmUser, req.body || {}));
});

export const listTimeOff = asyncHandler(async (req: Request, res: Response) => {
  res.json(await timeOff.listTimeOffRequests(req.crmUser, req.query as Record<string, unknown>));
});

export const reviewTimeOff = asyncHandler(async (req: Request, res: Response) => {
  res.json(await timeOff.reviewTimeOffRequest(req.crmUser, req.params.id, req.body || {}));
});

export const cancelTimeOff = asyncHandler(async (req: Request, res: Response) => {
  res.json(await timeOff.cancelTimeOffRequest(req.crmUser, req.params.id));
});
