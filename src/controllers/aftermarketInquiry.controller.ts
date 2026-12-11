import { Request, Response } from "express";
import mongoose from "mongoose";
import { asyncHandler } from "../utils/asyncHandler";
import { ApiResponse } from "../utils/ApiResponse";
import { ApiError } from "../utils/ApiError";
import AftermarketInquiry from "../models/AftermarketInquiry.model";
import AftermarketProduct from "../models/AftermarketProduct.model";
import Organization from "../models/Organization.model";
import CrmUser from "../models/CrmUser.model";
import User from "../models/User.model";
import Payment, { IPaymentLineItem } from "../models/Payment.model";
import SupraSpaceConversation from "../models/SupraSpaceConversation.model";
import SupraSpaceMessage from "../models/SupraSpaceMessage.model";
import { getIO } from "../socket/supraspace.socket";
import { emitToUser } from "../utils/socketEmitter";
import notificationService from "../services/notification.service";
import logger from "../utils/logger";
import {
  CUSTOMER_NOTE_MAX,
  MAX_INVOICE_TOTAL,
  customerNoteFrom,
  invoiceLinesFrom,
  taxRateFrom,
} from "../utils/invoiceLines";
import { FINANCE_ACCESS_MESSAGE, crmUserHasFinanceAccess } from "../utils/financeAccess";
import { dealershipForPayments, invoiceFeeFields, paymentLimitProblem } from "../services/suprahPaySettings.service";
import { emailInvoiceInBackground } from "../services/invoiceDelivery.service";


async function resolveCustomerOrg(req: Request): Promise<string | undefined> {
  if (req.orgId) return req.orgId;
  const orgCount = await Organization.countDocuments({});
  if (orgCount === 1) {
    const only = await Organization.findOne().select("_id");
    if (only) return only._id.toString();
  }
  return undefined;
}

async function getCrmStaffIds(orgId?: string): Promise<mongoose.Types.ObjectId[]> {
  const filter: any = {
    isActive: true,
    role: { $in: ["admin", "agent", "sales_rep", "manager", "super_admin"] },
  };
  if (orgId) filter.organizationId = orgId;
  const staff = await CrmUser.find(filter).select("_id").lean();
  return staff.map((u: any) => u._id);
}

function customerSentinelId(customerId: string): mongoose.Types.ObjectId {
  const hex = Buffer.from(customerId.padEnd(12, "\0").slice(0, 12)).toString("hex");
  return new mongoose.Types.ObjectId(hex);
}

function emitToConversation(conv: any, event: string, payload: any) {
  try {
    const io = getIO();
    (conv.members || []).forEach((m: any) => {
      io.to(`user:${m.toString ? m.toString() : m}`).emit(event, payload);
    });
    if (conv._id) io.to(`conv:${conv._id.toString()}`).emit(event, payload);
  } catch (err) {
    logger.warn({ err }, "[AftermarketInquiry] Socket emit failed");
  }
}

function buildInquiryMessageContent(
  product: { name: string; _id: any; price?: number },
  question: string,
  customerName: string,
): string {
  return [
    `Product inquiry from ${customerName}`,
    `Product: ${product.name}`,
    `Question:`,
    question.trim(),
  ].join("\n");
}

/** Fire a CRM notification + real-time event for a brand-new inquiry. */
async function notifyCrmOfInquiry(params: {
  orgId: string;
  inquiry: any;
  product: any;
}) {
  const { orgId, inquiry, product } = params;

  // Real-time ping to the support console (SupraSpace socket / crm:staff room)
  try {
    getIO().to("crm:staff").emit("aftermarket:inquiry_new", {
      inquiryId: inquiry._id.toString(),
      productId: product._id.toString(),
      productName: product.name,
      customerName: inquiry.customerName,
      customerEmail: inquiry.customerEmail,
      status: inquiry.status,
      createdAt: inquiry.createdAt,
    });
  } catch { /* socket optional */ }

  // Persistent notifications for each staff member (drives bell + unread counters)
  try {
    const staffIds = await getCrmStaffIds(orgId);
    await Promise.allSettled(
      staffIds.map((sid) =>
        notificationService.createNotification({
          userId: sid.toString(),
          organizationId: orgId,
          type: "aftermarket_inquiry",
          title: "New aftermarket inquiry",
          message: `${inquiry.customerName} asked about "${product.name}".`,
          metadata: {
            route: "/crm/support-center?tab=aftermarket",
            inquiryId: inquiry._id.toString(),
            productId: product._id.toString(),
            productName: product.name,
            customerName: inquiry.customerName,
            customerEmail: inquiry.customerEmail,
            status: inquiry.status,
          },
        }),
      ),
    );
  } catch (err) {
    logger.warn({ err }, "[AftermarketInquiry] CRM notification failed");
  }
}

// ─── Customer: submit an inquiry ─────────────────────────────────────────────

export const submitInquiry = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user as any;
  if (!user?._id) throw new ApiError(401, "Not authenticated");

  const orgId = await resolveCustomerOrg(req);
  if (!orgId) throw new ApiError(403, "No organization context.");

  const { productId } = req.params;
  const { question } = req.body;

  if (!question?.trim() || question.trim().length < 5) {
    throw new ApiError(400, "Please enter a question (minimum 5 characters)");
  }
  if (question.trim().length > 2000) {
    throw new ApiError(400, "Question must be 2000 characters or less");
  }

  const product = await AftermarketProduct.findOne({
    _id: productId,
    organizationId: orgId,
    isActive: true,
  });
  if (!product) throw new ApiError(404, "Product not found");

  const customerId = user._id.toString();
  const customerName =
    user.fullName ||
    user.name ||
    `${user.firstName || ""} ${user.lastName || ""}`.trim() ||
    "Customer";
  const customerEmail = user.email || user.primaryEmailAddress?.emailAddress || "";

  // ── Get or create the concern conversation for this customer ──────────────
  let conversation = await SupraSpaceConversation.findOne({
    "metadata.type": "customer_concern",
    "metadata.customerUserId": customerId,
    isActive: true,
  });

  if (!conversation) {
    const staffIds = await getCrmStaffIds(orgId);
    conversation = await SupraSpaceConversation.create({
      type: "group",
      name: `${customerName} — Support`,
      members: staffIds,
      admins: [],
      createdBy: staffIds[0] || new mongoose.Types.ObjectId(),
      metadata: {
        type: "customer_concern",
        source: "aftermarket",
        customerUserId: customerId,
        customerName,
        customerEmail,
      },
    });
  }

  const messageContent = buildInquiryMessageContent(product, question, customerName);
  const sentinelId = customerSentinelId(customerId);

  const message = await SupraSpaceMessage.create({
    conversationId: conversation._id,
    sender: sentinelId,
    content: messageContent,
    type: "text",
    attachments: [],
    readBy: [],
    metadata: {
      isCustomerMessage: true,
      customerUserId: customerId,
      customerName,
      customerEmail,
      customerAvatar: user.imageUrl || user.avatar || "",
      inquiryProductId: productId,
      inquiryProductName: product.name,
    },
  });

  conversation.lastMessage = message._id as any;
  conversation.lastMessageAt = message.createdAt;
  await conversation.save();

  const msgObj = message.toObject() as any;
  msgObj.sender = {
    _id: customerId,
    fullName: customerName,
    avatar: user.imageUrl || "",
    isCustomer: true,
  };

  emitToConversation(conversation, "message:new", {
    conversationId: conversation._id.toString(),
    message: msgObj,
  });

  // ── Persist the inquiry record ─────────────────────────────────────────────
  const inquiry = await AftermarketInquiry.create({
    productId,
    organizationId: orgId,
    customerId: user._id,
    productName: product.name,
    productPrice: product.price,
    customerName,
    customerEmail,
    question: question.trim(),
    conversationId: conversation._id,
    messageId: message._id,
    status: "open",
  });

  // ── Notify CRM (bell notifications + live event + unread counters) ─────────
  await notifyCrmOfInquiry({ orgId, inquiry, product });

  res
    .status(201)
    .json(
      new ApiResponse(
        201,
        { inquiry, conversationId: conversation._id },
        "Inquiry submitted successfully",
      ),
    );
});

// ─── Customer: my inquiries ───────────────────────────────────────────────────

export const getMyInquiries = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user as any;
  if (!user?._id) throw new ApiError(401, "Not authenticated");

  const inquiries = await AftermarketInquiry.find({ customerId: user._id })
    .sort({ createdAt: -1 })
    .lean();

  res.json(new ApiResponse(200, inquiries, "Inquiries fetched"));
});

// ─── Admin (CRM): list all inquiries ──────────────────────────────────────────

export const adminListInquiries = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser;
  if (!actor) throw new ApiError(401, "Not authenticated");
  if (!actor.organizationId) throw new ApiError(403, "No organization context.");

  const { status, productId, search, page = "1", limit = "20" } = req.query;
  const pageNum = Math.max(Number(page) || 1, 1);
  const limitNum = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const skip = (pageNum - 1) * limitNum;

  const filter: Record<string, any> = { organizationId: actor.organizationId };
  if (status && status !== "all") filter.status = status;
  if (productId) filter.productId = productId;
  if (search) {
    const escaped = String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = new RegExp(escaped, "i");
    filter.$or = [
      { customerName: rx },
      { customerEmail: rx },
      { productName: rx },
      { question: rx },
    ];
  }

  const [inquiries, total, openCount] = await Promise.all([
    AftermarketInquiry.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    AftermarketInquiry.countDocuments(filter),
    AftermarketInquiry.countDocuments({ organizationId: actor.organizationId, status: "open" }),
  ]);

  const inquiryIds = inquiries.map((i: any) => i._id);
  const invoices = await Payment.find({ inquiryId: { $in: inquiryIds } })
    .select("inquiryId status amount invoiceNumber")
    .lean();
  const invoiceByInquiry = new Map<string, any>();
  invoices.forEach((p: any) => invoiceByInquiry.set(p.inquiryId.toString(), p));

  const enriched = inquiries.map((i: any) => ({
    ...i,
    invoice: invoiceByInquiry.get(i._id.toString()) || null,
  }));

  res.json(
    new ApiResponse(
      200,
      {
        inquiries: enriched,
        openCount,
        pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total / limitNum) },
      },
      "Inquiries fetched",
    ),
  );
});


export const adminInquiriesUnreadCount = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser;
  if (!actor?.organizationId) throw new ApiError(403, "No organization context.");
  const openCount = await AftermarketInquiry.countDocuments({
    organizationId: actor.organizationId,
    status: "open",
  });
  res.json(new ApiResponse(200, { openCount }, "Open inquiry count"));
});


export const adminGetInquiryDetail = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser;
  if (!actor?.organizationId) throw new ApiError(403, "No organization context.");

  const { inquiryId } = req.params;
  const inquiry = await AftermarketInquiry.findOne({
    _id: inquiryId,
    organizationId: actor.organizationId,
  }).lean();
  if (!inquiry) throw new ApiError(404, "Inquiry not found");

  const [product, customer, history, invoice] = await Promise.all([
    AftermarketProduct.findById(inquiry.productId)
      .select("name price description media file isActive createdAt")
      .lean(),
    User.findById(inquiry.customerId)
      .select("name fullName firstName lastName email phone imageUrl avatar createdAt")
      .lean(),
    AftermarketInquiry.find({
      customerId: inquiry.customerId,
      organizationId: actor.organizationId,
      _id: { $ne: inquiry._id },
    })
      .sort({ createdAt: -1 })
      .limit(20)
      .select("productName question status createdAt productPrice")
      .lean(),
    Payment.findOne({ inquiryId: inquiry._id })
      .select("invoiceNumber status amount subtotal taxAmount lineItems createdAt paidAt dueDate")
      .lean(),
  ]);

  res.json(
    new ApiResponse(
      200,
      { inquiry, product, customer, history, invoice },
      "Inquiry detail fetched",
    ),
  );
});


export const adminCreateInvoiceForInquiry = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser;
  if (!actor) throw new ApiError(401, "Not authenticated");
  if (!actor.organizationId) throw new ApiError(403, "No organization context.");
  // Sending an invoice needs Finance access (2026-11-21).
  if (!(await crmUserHasFinanceAccess(actor))) throw new ApiError(403, FINANCE_ACCESS_MESSAGE);

  const { inquiryId } = req.params;
  const { lineItems, taxRate, dueDate, notes, customerNote, description } = req.body as {
    lineItems?: Array<Partial<IPaymentLineItem>>;
    taxRate?: number;
    dueDate?: string;
    /** For the dealership's team only. */
    notes?: string;
    /** Shown to the customer on their invoice (2026-11-20). */
    customerNote?: string;
    description?: string;
  };

  // Check the lines, tax, due date and note before anything is looked up (2026-11-20).
  // SuprahPay must be on for the dealership; gives its default tax rate and Suprah's settings.
  const dealership = await dealershipForPayments(String(actor.organizationId));
  const checked = invoiceLinesFrom(lineItems);
  if (!checked.ok) throw new ApiError(400, checked.message);
  const rate = taxRate === undefined || (taxRate as unknown) === "" ? dealership.defaultTaxRate : taxRateFrom(taxRate);
  if (rate === null) throw new ApiError(400, "Enter a tax rate from 0% to 100%.");
  const noteToCustomer = customerNoteFrom(customerNote);
  if (noteToCustomer === null) {
    throw new ApiError(400, `Keep the note to the customer under ${CUSTOMER_NOTE_MAX} characters.`);
  }
  const due = dueDate ? new Date(dueDate) : undefined;
  if (due && Number.isNaN(due.getTime())) throw new ApiError(400, "Enter a valid due date.");

  const subtotal = checked.subtotal;
  const taxAmount = Math.round(Math.max(0, subtotal) * rate) / 100;
  const amount = Math.round((subtotal + taxAmount) * 100) / 100;
  if (amount <= 0) throw new ApiError(400, "The invoice total must be more than $0.");
  if (amount > MAX_INVOICE_TOTAL) throw new ApiError(400, "The invoice total can't be more than $999,999.99.");
  const limitProblem = paymentLimitProblem(amount, dealership.maxPaymentAmount);
  if (limitProblem) throw new ApiError(400, limitProblem);

  const inquiry = await AftermarketInquiry.findOne({
    _id: inquiryId,
    organizationId: actor.organizationId,
  });
  if (!inquiry) throw new ApiError(404, "Inquiry not found");

  const existing = await Payment.findOne({
    inquiryId: inquiry._id,
    status: { $nin: ["cancelled", "failed"] },
  });
  if (existing) {
    throw new ApiError(409, `An invoice (${existing.invoiceNumber || existing._id}) already exists for this inquiry.`);
  }


  const payment = await Payment.create({
    organizationId: actor.organizationId.toString(),
    orgId: actor.organizationId,
    customerId: inquiry.customerEmail.toLowerCase(),
    customerName: inquiry.customerName,
    customerEmail: inquiry.customerEmail.toLowerCase(),
    amount,
    subtotal,
    taxRate: rate,
    taxAmount,
    lineItems: checked.lines,
    currency: "usd",
    description: (typeof description === "string" && description.trim()) || `Aftermarket: ${inquiry.productName}`,
    status: "pending",
    source: "aftermarket",
    aftermarketProductId: inquiry.productId,
    inquiryId: inquiry._id,
    dueDate: due,
    notes: typeof notes === "string" ? notes.trim() || undefined : undefined,
    customerNote: noteToCustomer,
    purpose: "aftermarket",
    ...invoiceFeeFields(dealership),
    createdBy: actor._id,
  });

  // Flip inquiry to "answered" — pricing has been provided.
  inquiry.status = "answered";
  await inquiry.save();

  // Notify the customer (bell + push + real-time) so it appears on their Payments page.
  try {
    await notificationService.createNotification({
      userId: inquiry.customerId.toString(),
      organizationId: actor.organizationId.toString(),
      type: "aftermarket_invoice",
      title: "Your invoice is ready",
      message: `An invoice of $${amount.toFixed(2)} for "${inquiry.productName}" is ready to pay.`,
      metadata: {
        route: "/customer/payments",
        paymentId: payment._id.toString(),
        invoiceNumber: payment.invoiceNumber,
        amount,
        productName: inquiry.productName,
      },
    });
  } catch (err) {
    logger.warn({ err }, "[AftermarketInquiry] customer invoice notification failed");
  }
  // Also emailed, with a private link to pay it (2026-12-09).
  emailInvoiceInBackground(payment._id);

  // Real-time nudge to the customer's open app, and CRM support room.
  try {
    emitToUser(inquiry.customerId.toString(), "payment:new", {
      paymentId: payment._id.toString(),
      amount,
      invoiceNumber: payment.invoiceNumber,
    });
  } catch { /* noop */ }
  try {
    getIO().to("crm:staff").emit("aftermarket:inquiry_invoiced", {
      inquiryId: inquiry._id.toString(),
      paymentId: payment._id.toString(),
    });
  } catch { /* noop */ }

  res.status(201).json(new ApiResponse(201, { payment, inquiry }, "Invoice created and sent to customer"));
});

// ─── Admin (CRM): update inquiry status ───────────────────────────────────────

export const adminUpdateInquiryStatus = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser;
  if (!actor) throw new ApiError(401, "Not authenticated");

  const { inquiryId } = req.params;
  const { status } = req.body;

  if (!["open", "answered", "closed"].includes(status)) {
    throw new ApiError(400, "status must be open | answered | closed");
  }

  const inquiry = await AftermarketInquiry.findOneAndUpdate(
    { _id: inquiryId, organizationId: actor.organizationId },
    { status },
    { new: true },
  );
  if (!inquiry) throw new ApiError(404, "Inquiry not found");

  try {
    getIO().to("crm:staff").emit("aftermarket:inquiry_updated", {
      inquiryId: inquiry._id.toString(),
      status,
    });
  } catch { /* noop */ }

  res.json(new ApiResponse(200, inquiry, "Inquiry status updated"));
});