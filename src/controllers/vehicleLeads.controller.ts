import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import {
  listLeadsForVehicle,
  parseVehicleLeadSummaryIds,
  parseVehicleLeadsQuery,
  summarizeLeadsForVehicles,
} from '../services/vehicleLeads.service';

function requireOrgId(req: Request): string {
  const orgId = String(req.orgId || '').trim();
  if (!orgId) throw new ApiError(403, 'Organization context required. Please select an organization.');
  return orgId;
}

export const getVehicleLeads = asyncHandler(async (req: Request, res: Response) => {
  const orgId = requireOrgId(req);
  const query = parseVehicleLeadsQuery(req.query as Record<string, unknown>);
  const data = await listLeadsForVehicle(orgId, String(req.params.id || ''), query);
  res.json(new ApiResponse(200, data, 'Vehicle leads'));
});

export const getVehicleLeadSummaries = asyncHandler(async (req: Request, res: Response) => {
  const orgId = requireOrgId(req);
  const ids = parseVehicleLeadSummaryIds(req.query.ids);
  const summaries = await summarizeLeadsForVehicles(orgId, ids);
  res.json(new ApiResponse(200, { summaries }, 'Vehicle lead summaries'));
});
