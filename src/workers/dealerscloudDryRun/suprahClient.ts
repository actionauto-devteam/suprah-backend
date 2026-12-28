import axios, { AxiosInstance } from 'axios';
import { dealDeskBaseUrl } from './env';
import { parseSnapshot } from './snapshot';
import { assertReadOnlySuprahRequest, refusePatchEntered } from './safety';
import type { DcHandoffSnapshot, RequestedHandoffRow } from './types';

export interface SuprahDealDeskClient {
  listRequested(): Promise<RequestedHandoffRow[]>;
  getDealIdByNumber(dealNumber: number): Promise<string>;
  getSnapshotByDealId(dealId: string): Promise<{ dealId: string; dealNumber: number | null; snapshot: DcHandoffSnapshot }>;
}

function unwrap(payload: any): any {
  if (payload && typeof payload === 'object' && 'data' in payload) return payload.data;
  return payload;
}

export function createSuprahClient(opts: { apiUrl: string; token: string; http?: AxiosInstance }): SuprahDealDeskClient {
  const base = dealDeskBaseUrl(opts.apiUrl);
  const http =
    opts.http ||
    axios.create({
      timeout: 30000,
      headers: { Authorization: `Bearer ${opts.token}` },
    });

  async function get(path: string): Promise<any> {
    const url = `${base}${path}`;
    assertReadOnlySuprahRequest('GET', url);
    const res = await http.get(url, { headers: { Authorization: `Bearer ${opts.token}` } });
    return unwrap(res.data);
  }

  return {
    async listRequested() {
      const data = await get('/dc-handoffs?status=requested');
      const rows = Array.isArray(data?.handoffs) ? data.handoffs : [];
      return rows.map((row: any) => ({
        dealId: String(row.dealId || ''),
        dealNumber: typeof row.dealNumber === 'number' ? row.dealNumber : null,
        stock: row.stock ? String(row.stock) : null,
        requestedAt: row.requestedAt ? String(row.requestedAt) : null,
        status: row.status ? String(row.status) : null,
      }));
    },
    async getDealIdByNumber(dealNumber: number) {
      const data = await get(`/deals/by-number/${dealNumber}`);
      const id = data?.id ? String(data.id) : '';
      if (!id) throw new Error('Deal number lookup returned no id.');
      return id;
    },
    async getSnapshotByDealId(dealId: string) {
      const data = await get(`/deals/${encodeURIComponent(dealId)}`);
      const deal = data?.deal || data;
      const snapshotRaw = deal?.dcHandoff?.snapshot;
      if (!snapshotRaw) throw new Error('Deal has no frozen dcHandoff.snapshot. Request a DealersCloud handoff first.');
      return {
        dealId: String(deal.id || deal._id || dealId),
        dealNumber: typeof deal.dealNumber === 'number' ? deal.dealNumber : null,
        snapshot: parseSnapshot(snapshotRaw),
      };
    },
  };
}

export function refuseHandoffPatch(status: 'entered' | 'failed' = 'entered'): never {
  refusePatchEntered(status);
}
