import mongoose, { Document, Schema } from 'mongoose';

export type SubscriptionTier =
    | 'suprah_go'
    | 'suprah_premium'
    | 'suprah_premium_pro'
    | 'suprah_premium_ultra'
    | 'suprah_origin';

export interface IOrganizationSubscription {
    tier: SubscriptionTier;
    status: 'active' | 'past_due' | 'cancelled';
    seatLimit: number | null;
    startedAt: Date;
    updatedAt: Date;
    updatedBy?: mongoose.Types.ObjectId;
}

/**
 * A plan paid by card through Stripe (2026-11-27). Kept apart from
 * `subscription` (which super admins replace whole when they set a plan) and
 * left out of every read unless a query names a field: members and customers
 * never get the Stripe ids or the card.
 */
export interface IOrganizationPlanBilling {
    stripeCustomerId?: string;
    stripeSubscriptionId?: string;
    /** When the paid month ends (the next renewal). */
    currentPeriodEnd?: Date;
    /** The plan was cancelled: it ends at currentPeriodEnd, then Suprah Go. */
    cancelAtPeriodEnd?: boolean;
    /** A downgrade (or Suprah Go after a cancel) that starts at scheduledAt. */
    scheduledTier?: SubscriptionTier;
    scheduledAt?: Date;
    /** The first failed monthly payment in a row; cleared when one is paid. */
    failedAt?: Date;
    cardBrand?: string;
    cardLast4?: string;
    /** The dealership's open Stripe payment page for a new plan (one at a time). */
    checkoutSessionId?: string;
    checkoutTier?: SubscriptionTier;
    checkoutStartedAt?: Date;
    /** Last time the plan was checked with Stripe. */
    syncedAt?: Date;
    /** While a person or location is being added: one add at a time, so the plan's limit holds (2026-11-27). */
    limitLockUntil?: Date;
}

export interface IOrganization extends Document {
    name: string;
    slug: string;
    ownerId: mongoose.Types.ObjectId;
    members?: mongoose.Types.ObjectId[];
    logoUrl?: string;
    metadata?: any;
    status: 'active' | 'suspended' | 'archived';
    /**
     * Isolated App Store / Play reviewer workspace. Fictional data only.
     * Kept off marketplace, load boards, Radar, public org lists, and the
     * shared driver pool. External SMS, email, calls, payments, and webhooks
     * are suppressed for this dealership.
     */
    isDemoWorkspace?: boolean;
    subscription: IOrganizationSubscription;
    planBilling?: IOrganizationPlanBilling;
    /** SuprahPay for this dealership (2026-11-21); see services/suprahPaySettings. */
    suprahPay?: {
        /** Set by a super admin. Unset means on only for Suprah Origin dealerships (the pilot). */
        enabled?: boolean;
        /** Default sales tax rate in percent, set by the dealership's admins. */
        defaultTaxRate?: number;
        /** The dealership's Stripe payout account (Stripe Connect), for Suprah's payouts. */
        stripeAccountId?: string;
        /** Payouts cover customer payments paid from this moment (when the payout account was connected). */
        payoutsStartAt?: Date;
        /** Set while a payout is being sent, so only one is sent at a time. */
        payoutClaimedAt?: Date | null;
        /** When the current payout account was set up (2026-11-23). */
        payoutAccountSetAt?: Date;
        /**
         * The payout account, and its bank account in Stripe, that a super admin
         * confirmed (2026-11-23). Payouts wait until the current account is the
         * confirmed one.
         */
        payoutConfirmedAccountId?: string;
        payoutConfirmedBankId?: string | null;
        payoutConfirmedAt?: Date;
        payoutConfirmedBy?: mongoose.Types.ObjectId;
        /** Set when the bank details changed in Stripe after they were confirmed. */
        payoutBankChangedAt?: Date | null;
        /**
         * When Suprah pays this dealership (2026-12-01), set by a super admin.
         * Unset means weekly on Mondays. See utils/dealershipPayouts.
         */
        payoutSchedule?: {
            frequency?: 'weekly' | 'biweekly' | 'monthly';
            weekday?: number;
            monthDay?: number;
            anchor?: string | null;
            updatedAt?: Date;
            updatedBy?: mongoose.Types.ObjectId;
        };
        updatedAt?: Date;
        updatedBy?: mongoose.Types.ObjectId;
    };
    createdAt: Date;
    updatedAt: Date;
}

const OrganizationSchema = new Schema<IOrganization>(
    {
        ownerId: {
            type: Schema.Types.ObjectId,
            ref: 'User',
            required: false,
        },
        members: [{
            type: Schema.Types.ObjectId,
            ref: 'User',
        }],
        name: {
            type: String,
            required: true,
            trim: true,
        },
        slug: {
            type: String,
            required: true,
            unique: true,
            trim: true,
        },
        logoUrl: {
            type: String,
        },
        metadata: {
            type: Schema.Types.Mixed,
            default: {},
        },
        status: {
            type: String,
            enum: ['active', 'suspended', 'archived'],
            default: 'active',
        },
        isDemoWorkspace: {
            type: Boolean,
            default: false,
            index: true,
        },
        subscription: {
            tier: {
                type: String,
                enum: ['suprah_go', 'suprah_premium', 'suprah_premium_pro', 'suprah_premium_ultra', 'suprah_origin'],
                default: 'suprah_go',
            },
            status: {
                type: String,
                enum: ['active', 'past_due', 'cancelled'],
                default: 'active',
            },
            seatLimit: {
                type: Number,
                default: 5,
            },
            startedAt: {
                type: Date,
                default: Date.now,
            },
            updatedAt: {
                type: Date,
                default: Date.now,
            },
            updatedBy: {
                type: Schema.Types.ObjectId,
                ref: 'User',
            },
        },
        // A plan paid by card (2026-11-27): left out of every read unless named.
        planBilling: {
            stripeCustomerId: { type: String, select: false },
            stripeSubscriptionId: { type: String, select: false },
            currentPeriodEnd: { type: Date, select: false },
            cancelAtPeriodEnd: { type: Boolean, select: false },
            scheduledTier: {
                type: String,
                enum: ['suprah_go', 'suprah_premium', 'suprah_premium_pro', 'suprah_premium_ultra'],
                select: false,
            },
            scheduledAt: { type: Date, select: false },
            failedAt: { type: Date, select: false },
            cardBrand: { type: String, maxlength: 40, select: false },
            cardLast4: { type: String, maxlength: 4, select: false },
            checkoutSessionId: { type: String, select: false },
            checkoutTier: {
                type: String,
                enum: ['suprah_premium', 'suprah_premium_pro', 'suprah_premium_ultra'],
                select: false,
            },
            checkoutStartedAt: { type: Date, select: false },
            syncedAt: { type: Date, select: false },
            limitLockUntil: { type: Date, select: false },
        },
        // The payout account, the payout lock and who last changed the settings
        // stay on the server (2026-11-23): left out unless a query names them
        // (or the whole suprahPay), so the dealership record sent to members
        // and customers never includes them.
        suprahPay: {
            enabled: { type: Boolean },
            defaultTaxRate: { type: Number, min: 0, max: 100 },
            stripeAccountId: { type: String, trim: true, select: false },
            payoutsStartAt: { type: Date },
            payoutClaimedAt: { type: Date, select: false },
            // Who confirmed which payout account (2026-11-23): server only, like the account itself.
            payoutAccountSetAt: { type: Date, select: false },
            payoutConfirmedAccountId: { type: String, trim: true, select: false },
            payoutConfirmedBankId: { type: String, trim: true, select: false },
            payoutConfirmedAt: { type: Date, select: false },
            payoutConfirmedBy: { type: Schema.Types.ObjectId, ref: 'User', select: false },
            payoutBankChangedAt: { type: Date, select: false },
            // The payout schedule (2026-12-01): server only like the rest of the
            // payout details; the payouts endpoints name it when they need it.
            payoutSchedule: {
                frequency: { type: String, enum: ['weekly', 'biweekly', 'monthly'], select: false },
                weekday: { type: Number, min: 1, max: 7, select: false },
                monthDay: { type: Number, min: 1, max: 28, select: false },
                anchor: { type: String, trim: true, select: false },
                updatedAt: { type: Date, select: false },
                updatedBy: { type: Schema.Types.ObjectId, ref: 'User', select: false },
            },
            updatedAt: { type: Date },
            updatedBy: { type: Schema.Types.ObjectId, ref: 'User', select: false },
        },
    },
    {
        timestamps: true,
    }
);

const Organization = mongoose.model<IOrganization>('Organization', OrganizationSchema);

export default Organization;
