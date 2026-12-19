/**
 * Finance-manager notes on a lender. crmAuth is applied by the deal-desk router.
 * Any signed-in user in the org can add a note. The author or an admin can edit or delete it.
 */
import { Request, Response } from 'express';
import mongoose, { Types } from 'mongoose';
import { z } from 'zod';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import { DealDeskLender, DealDeskLenderNote } from '../models/DealDeskSupport.model';
import { assertAdmin, contextFromRequest } from '../services/dealDesk/access';
import { seedFmLenderRules, toFmNoteDTO } from '../services/dealDesk/lenderRuleLookup';

const ok = (res: Response, data: unknown, message = 'OK', status = 200) => res.status(status).json(new ApiResponse(status, data, message));

const tags = z.array(z.string().trim().min(1).max(40)).max(8).optional();
const noteBody = z.object({
  lenderId: z.string().regex(/^[a-fA-F0-9]{24}$/, 'Pick a lender').optional(),
  text: z.string().trim().min(1).max(2000),
  tags,
});

function noteId(req: Request): string {
  const id = String(req.params.noteId || '');
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Note not found');
  return id;
}

export const listLenderNotes = asyncHandler(async (req: Request, res: Response) => {
  const { actor } = await contextFromRequest(req);
  const lenderId = typeof req.query.lenderId === 'string' ? req.query.lenderId : '';
  const filter: Record<string, unknown> = { organizationId: actor.orgId };
  if (lenderId) {
    if (!mongoose.isValidObjectId(lenderId)) throw new ApiError(400, 'Pick a lender');
    filter.lenderId = lenderId;
  }
  const notes = await DealDeskLenderNote.find(filter).sort({ createdAt: -1 }).limit(500).lean();
  ok(res, { notes: notes.map(toFmNoteDTO) });
});

export const createLenderNote = asyncHandler(async (req: Request, res: Response) => {
  const { actor } = await contextFromRequest(req);
  const body = noteBody.extend({ lenderId: z.string().regex(/^[a-fA-F0-9]{24}$/, 'Pick a lender') }).parse(req.body ?? {});
  const lender = await DealDeskLender.findOne({ _id: body.lenderId, organizationId: actor.orgId }).select('_id').lean();
  if (!lender) throw new ApiError(404, 'Lender not found');
  const note = await DealDeskLenderNote.create({
    organizationId: new Types.ObjectId(actor.orgId),
    lenderId: lender._id,
    authorId: new Types.ObjectId(actor.id),
    authorName: actor.name,
    text: body.text,
    tags: body.tags || [],
  });
  ok(res, { note: toFmNoteDTO(note.toObject()) }, 'Note saved', 201);
});

export const updateLenderNote = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  const id = noteId(req);
  const body = noteBody.partial().parse(req.body ?? {});
  if (!body.text && !body.tags) throw new ApiError(400, 'No changes');
  const existing = await DealDeskLenderNote.findOne({ _id: id, organizationId: actor.orgId });
  if (!existing) throw new ApiError(404, 'Note not found');
  if (!roles.isAdmin && String(existing.authorId || '') !== actor.id) throw new ApiError(403, 'You can only edit your own notes');
  if (body.text) existing.text = body.text;
  if (body.tags) existing.tags = body.tags;
  await existing.save();
  ok(res, { note: toFmNoteDTO(existing.toObject()) }, 'Note updated');
});

export const deleteLenderNote = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  const id = noteId(req);
  const existing = await DealDeskLenderNote.findOne({ _id: id, organizationId: actor.orgId }).select('authorId').lean();
  if (!existing) throw new ApiError(404, 'Note not found');
  if (!roles.isAdmin && String(existing.authorId || '') !== actor.id) throw new ApiError(403, 'You can only delete your own notes');
  await DealDeskLenderNote.deleteOne({ _id: id, organizationId: actor.orgId });
  ok(res, null, 'Note removed');
});

export const seedLenderRules = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  assertAdmin(roles);
  const result = await seedFmLenderRules(actor.orgId);
  ok(res, result, result.seeded ? 'Finance manager defaults saved for matching lenders' : 'No new defaults — every matching lender already has a rule');
});
