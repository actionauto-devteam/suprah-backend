/**
 * Public customer turn-car list. No auth. Rate-limited per IP.
 * Never sends SMS.
 */
import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { publicPickTurnCar, publicTurnCarsPayload } from '../services/dealDesk/turnCarsLink';

const ok = (res: Response, data: unknown, message = 'OK', status = 200) => res.status(status).json(new ApiResponse(status, data, message));

export const getPublicTurnCars = asyncHandler(async (req: Request, res: Response) => {
  ok(res, await publicTurnCarsPayload(String(req.params.token || ''), req.query as Record<string, unknown>));
});

export const postPublicTurnCarPick = asyncHandler(async (req: Request, res: Response) => {
  const body = z.object({ vehicleId: z.string().trim().min(1) }).parse(req.body || {});
  ok(res, await publicPickTurnCar(String(req.params.token || ''), body.vehicleId), 'Pick recorded');
});
