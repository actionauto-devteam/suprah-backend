export type PortalSectionId =
  | 'membership'
  | 'refer'
  | 'network'
  | 'support'
  | 'callCenter'
  | 'aftermarket'
  | 'suprahPay';

export interface PortalSectionReadiness {
  id: PortalSectionId;
  path: string;
  ready: boolean;
  mode?: string;
  summary: string;
}

/**
 * Launch readiness for the customer portal. Aftermarket stays browse-and-ask.
 * SuprahPay is unchanged and stays unfinished.
 */
export function customerPortalSections(): PortalSectionReadiness[] {
  return [
    {
      id: 'membership',
      path: '/customer/membership',
      ready: true,
      summary: 'Status, membership card, and admin-configured partner or dealer perks.',
    },
    {
      id: 'refer',
      path: '/customer/refer',
      ready: true,
      summary: 'Referral tracking stays available. New automatic cash rewards stay off. Existing balances can still be withdrawn for staff review.',
    },
    {
      id: 'network',
      path: '/customer/network',
      ready: true,
      summary: 'Service locations and signed-out counter verification with admin-configured offer text.',
    },
    {
      id: 'support',
      path: '/customer/support',
      ready: true,
      summary: 'Invited buyers reach their own dealership. Unlinked accounts get the existing support email fallback.',
    },
    {
      id: 'callCenter',
      path: '/customer/call-center',
      ready: true,
      summary: 'Call requests route to the buyer\'s dealership, with the same unlinked fallback.',
    },
    {
      id: 'aftermarket',
      path: '/customer/aftermarket',
      ready: false,
      mode: 'browse_and_ask',
      summary: 'Browse parts and accessories and ask about a product. Online checkout is not a launch feature.',
    },
    {
      id: 'suprahPay',
      path: '/customer/payments',
      ready: false,
      summary: 'SuprahPay is unchanged in this release.',
    },
  ];
}

export function customerPortalReadiness() {
  const sections = customerPortalSections();
  return {
    sections,
    readyPaths: sections.filter((section) => section.ready).map((section) => section.path),
    unfinishedPaths: sections.filter((section) => !section.ready).map((section) => section.path),
  };
}
