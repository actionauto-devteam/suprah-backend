import { SubscriptionTier } from '../models/Organization.model';

export const TIER_IDS: SubscriptionTier[] = [
    'suprah_go',
    'suprah_premium',
    'suprah_premium_pro',
    'suprah_premium_ultra',
    'suprah_origin',
];

export const TIER_SEAT_LIMITS: Record<SubscriptionTier, number | null> = {
    suprah_go: 5,
    suprah_premium: 15,
    suprah_premium_pro: 30,
    suprah_premium_ultra: null,
    suprah_origin: null,
};

/** Active CRM locations each plan allows (null = unlimited), from the Plans page (2026-11-27). */
export const TIER_LOCATION_LIMITS: Record<SubscriptionTier, number | null> = {
    suprah_go: 1,
    suprah_premium: 1,
    suprah_premium_pro: 3,
    suprah_premium_ultra: null,
    suprah_origin: null,
};

/**
 * Counted caps from the Plans page (Phase 2b, 2026-11-28; null = unlimited).
 * Leads: active leads, and only adding one by hand is refused (customers'
 * inquiries always come in). Listings: cars customers see in Shop; the rest
 * wait hidden. Projects: project groups. Channels: Suprah Space group chats.
 */
export const TIER_LEAD_LIMITS: Record<SubscriptionTier, number | null> = {
    suprah_go: 250,
    suprah_premium: null,
    suprah_premium_pro: null,
    suprah_premium_ultra: null,
    suprah_origin: null,
};

export const TIER_LISTING_LIMITS: Record<SubscriptionTier, number | null> = {
    suprah_go: 50,
    suprah_premium: null,
    suprah_premium_pro: null,
    suprah_premium_ultra: null,
    suprah_origin: null,
};

export const TIER_PROJECT_LIMITS: Record<SubscriptionTier, number | null> = {
    suprah_go: 2,
    suprah_premium: 2,
    suprah_premium_pro: null,
    suprah_premium_ultra: null,
    suprah_origin: null,
};

export const TIER_CHANNEL_LIMITS: Record<SubscriptionTier, number | null> = {
    suprah_go: 1,
    suprah_premium: null,
    suprah_premium_pro: null,
    suprah_premium_ultra: null,
    suprah_origin: null,
};

export const TIER_PRICES: Record<SubscriptionTier, number> = {
    suprah_go: 0,
    suprah_premium: 30,
    suprah_premium_pro: 50,
    suprah_premium_ultra: 100,
    suprah_origin: 0,
};

export const TIER_LABELS: Record<SubscriptionTier, string> = {
    suprah_go: 'Suprah Go',
    suprah_premium: 'Suprah Premium',
    suprah_premium_pro: 'Suprah Premium Pro',
    suprah_premium_ultra: 'Suprah Premium Ultra',
    suprah_origin: 'Suprah Origin',
};

export function isValidTier(tier: unknown): tier is SubscriptionTier {
    return typeof tier === 'string' && (TIER_IDS as string[]).includes(tier);
}

export function isPurchasableTier(tier: SubscriptionTier): boolean {
    return tier !== 'suprah_origin';
}

/** The plans a dealership pays for by card, monthly (2026-11-27). Suprah Go is free. */
export const PAID_TIERS: SubscriptionTier[] = ['suprah_premium', 'suprah_premium_pro', 'suprah_premium_ultra'];

export function isPaidTier(tier: unknown): tier is SubscriptionTier {
    return typeof tier === 'string' && (PAID_TIERS as string[]).includes(tier);
}

/** Higher is more: a move up is an upgrade, a move down a downgrade. */
export const TIER_RANK: Record<SubscriptionTier, number> = {
    suprah_go: 0,
    suprah_premium: 1,
    suprah_premium_pro: 2,
    suprah_premium_ultra: 3,
    suprah_origin: 4,
};
