/**
 * socket.io namespace "/meet".
 *
 * CRM users authenticate the same way as Deal Desk. Guests present the guest
 * pass JWT (handshake auth.token). After `meet:watch` { code } the socket
 * joins `meet:<orgId>:<CODE>` and receives the current room state. Layout,
 * hands, reactions, audio policy, host mute/remove, and deal-link revoke are
 * emitted by the HTTP handlers — clients do not get to broadcast those.
 */
import jwt from 'jsonwebtoken';
import Meeting from '../models/Meeting.model';
import { resolveDealDeskActor } from './dealDesk.socket';
import { decodeGuestToken } from '../services/suprahMeetGuestPass.service';
import { dealLinkPassMatches } from '../services/suprahMeetDealLink.policy';
import { MEET_EVENTS, roomSync } from '../services/suprahMeetExperience.service';
import { publicDealView } from '../services/suprahMeetDealContext';
import { meetRoom, setMeetNamespace } from '../services/suprahMeetRealtime.service';
import { getSocketIO } from '../utils/socketEmitter';

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

type UserActor = { kind: 'user'; id: string; name: string; role: string; orgId: string };
type GuestActor = {
  kind: 'guest'; guestId: string; name: string; code: string; orgId: string;
  dealLink?: boolean; dealLinkNonce?: number; dealDesk?: boolean;
};
type MeetActor = UserActor | GuestActor;

function resolveMeetActor(token: string): Promise<MeetActor> | MeetActor {
  const peek = jwt.decode(token) as any;
  if (peek?.guest) {
    const pass = decodeGuestToken(token);
    return {
      kind: 'guest', guestId: pass.guestId, name: pass.name, code: pass.code,
      orgId: String(pass.organizationId), dealLink: pass.dealLink, dealLinkNonce: pass.dealLinkNonce,
      dealDesk: pass.dealDesk,
    };
  }
  return resolveDealDeskActor(token).then((actor) => ({
    kind: 'user' as const, id: actor.id, name: actor.name, role: actor.role, orgId: actor.orgId,
  }));
}

function userMayWatch(actor: UserActor, meeting: any): boolean {
  if (String(meeting.organizationId) !== actor.orgId) return false;
  if (String(meeting.hostCrmUserId) === actor.id) return true;
  if (meeting.visibility !== 'private') return true;
  if (actor.role === 'admin' || actor.role === 'manager') return true;
  if (meeting.inviteAll) return true;
  if ((meeting.invitees ?? []).some((id: any) => String(id) === actor.id)) return true;
  if ((meeting.participants ?? []).some((p: any) => p.crmUserId && String(p.crmUserId) === actor.id)) return true;
  return ((meeting.waiting ?? []) as any[]).some((w) => w.crmUserId && String(w.crmUserId) === actor.id && w.status === 'admitted');
}

function guestMayWatch(actor: GuestActor, meeting: any): boolean {
  if (actor.code !== meeting.code || String(meeting.organizationId) !== actor.orgId) return false;
  if (meeting.roomType === 'dealdesk' && !actor.dealDesk) return false;
  if (meeting.visibility !== 'private') return true;
  if (dealLinkPassMatches(meeting, actor)) return true;
  if ((meeting.participants ?? []).some((p: any) => p.guestId === actor.guestId && !p.leftAt)) return true;
  return ((meeting.waiting ?? []) as any[]).some((w) => w.guestId === actor.guestId && w.status === 'admitted');
}

function statePayload(meeting: any) {
  return {
    code: meeting.code,
    status: meeting.status,
    ...roomSync(meeting),
    deal: publicDealView(meeting),
  };
}

let registered = false;

export function registerMeetNamespace(io: any) {
  if (registered) return;
  registered = true;
  const nsp = io.of('/meet');
  setMeetNamespace(nsp);

  nsp.use(async (socket: any, next: (err?: Error) => void) => {
    try {
      const hs = socket.handshake || {};
      const token: string | undefined =
        hs.auth?.token || (typeof hs.query?.t === 'string' ? hs.query.t : undefined)
        || readCookie(hs.headers?.cookie, 'crm_token');
      if (!token) return next(new Error('unauthorized'));
      socket.data.actor = await resolveMeetActor(token);
      next();
    } catch {
      next(new Error('unauthorized'));
    }
  });

  nsp.on('connection', (socket: any) => {
    const actor: MeetActor = socket.data.actor;

    socket.on('meet:watch', async (payload: { code?: string }, ack?: (r: { ok: boolean }) => void) => {
      try {
        const code = String(payload?.code || '').trim().toUpperCase();
        if (!code) return ack?.({ ok: false });
        const orgId = actor.orgId;
        const meeting = await Meeting.findOne({ organizationId: orgId, code }).lean();
        if (!meeting) return ack?.({ ok: false });
        const allowed = actor.kind === 'guest' ? guestMayWatch(actor, meeting) : userMayWatch(actor, meeting);
        if (!allowed) return ack?.({ ok: false });
        socket.join(meetRoom(orgId, code));
        socket.emit(MEET_EVENTS.state, statePayload(meeting));
        ack?.({ ok: true });
      } catch {
        ack?.({ ok: false });
      }
    });

    socket.on('meet:unwatch', (payload: { code?: string }) => {
      const code = String(payload?.code || '').trim().toUpperCase();
      if (code) socket.leave(meetRoom(actor.orgId, code));
    });
  });
}

let booted = false;

export function bootMeetRealtime() {
  if (booted) return;
  booted = true;
  const tryAttach = () => {
    try {
      const io = getSocketIO();
      if (io && typeof (io as any).of === 'function') {
        registerMeetNamespace(io);
        return true;
      }
    } catch {
      /* server not ready */
    }
    return false;
  };
  if (!tryAttach()) {
    const timer = setInterval(() => {
      if (tryAttach()) clearInterval(timer);
    }, 1000);
    (timer as any).unref?.();
  }
}
