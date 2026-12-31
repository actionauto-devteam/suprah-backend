import { Server, Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import config from './config';
import logger from './utils/logger';
import User from './models/User.model';
import PresenceEvent from './models/PresenceEvent.model';
import CrmUser from './models/CrmUser.model';
import SupraSpaceConversation from './models/SupraSpaceConversation.model';
import mongoose from 'mongoose';
import { resolveCrmJwtSecret } from './utils/crmJwtSecret';
import { addCrmOnlineUser, removeCrmOnlineUser, emitToShiftBoard, emitPresenceUpdate, DRIVER_POOL_ROOM, shiftBoardRoom } from './utils/socketEmitter';
import { activeCrmSession } from './middleware/crmAuth.middleware';
import { crmStaffRoom } from './utils/crmStaffRoom';
import { connectionMetrics, countBy } from './utils/metrics';
import { isDemoWorkspaceOrg } from './services/demoWorkspace.service';

interface AuthSocket extends Socket {
  userId?: string;
  organizationId?: string;
  role?: string;
  /**
   * CRM identity room authorized for this socket. Main-site users may have a
   * distinct CrmUser._id, while CRM-token sockets already authenticate as the
   * CrmUser directly. Keeping this separate from userId prevents cross-identity
   * notification collisions on the shared socket connection.
   */
  crmUserId?: string;
  isCrmStaff?: boolean;
}

const CRM_STAFF_ROLES = ['employee', 'admin', 'super_admin'];

export const setupSocket = (io: Server) => {
  io.use(async (socket: AuthSocket, next) => {
    try {
      const token = socket.handshake.auth.token || socket.handshake.headers.authorization?.replace('Bearer ', '');

      if (!token) {
        return next(new Error('Authentication error: No token provided'));
      }

      let decoded: any;
      try {
        decoded = jwt.verify(token, config.jwt.accessSecret) as any;
        const tokenUserId = String(decoded?.sub ?? "").trim();
        if (!tokenUserId) {
          throw new Error("Authentication error: Invalid user token");
        }

        // Socket room membership is derived from the current database user,
        // not stale role/org claims carried by an older JWT.
        const currentUser: any = await User.findById(tokenUserId)
          .select("_id role organizationId isActive email")
          .lean();
        if (!currentUser || currentUser.isActive === false) {
          throw new Error("Authentication error: Account unavailable");
        }

        socket.userId = String(currentUser._id);
        socket.role = String(currentUser.role || "");
        socket.organizationId =
          socket.role === "super_admin" && decoded?.orgId
            ? String(decoded.orgId)
            : currentUser.organizationId
              ? String(currentUser.organizationId)
              : undefined;

        // Project Management and CRM notifications are keyed by CrmUser._id,
        // while most of the application authenticates this shared socket with
        // the main User JWT. Resolve the linked CRM identity server-side using
        // the same trusted email + organization boundary used by crmAuth.
        //
        // The main User id is retained as a safe synthetic fallback because
        // crmAuth deliberately uses that id when no persisted CrmUser exists.
        socket.crmUserId = socket.userId;
        socket.isCrmStaff = CRM_STAFF_ROLES.includes(socket.role);
        if (socket.organizationId && currentUser.email) {
          try {
            const linkedCrmUser: any = await CrmUser.findOne({
              email: String(currentUser.email).toLowerCase(),
              organizationId: socket.organizationId,
              isActive: true,
            })
              .select("_id")
              .lean();

            if (linkedCrmUser?._id) {
              socket.crmUserId = String(linkedCrmUser._id);
              socket.isCrmStaff = true;
            } else if (await CrmUser.exists({
              email: String(currentUser.email).toLowerCase(),
              organizationId: socket.organizationId,
              isActive: false,
            })) {
              socket.isCrmStaff = false;
            }
          } catch (crmLinkError) {
            // CRM alias resolution is an additive capability. A transient CRM
            // lookup failure must never reject the user's otherwise-valid main
            // socket or regress presence/chat/transportation real-time flows.
            logger.warn(
              { userId: socket.userId, organizationId: socket.organizationId, err: crmLinkError },
              'Socket CRM identity alias lookup failed; continuing with main identity',
            );
          }
        }
      } catch {
        try {
          const CRM_SECRET = resolveCrmJwtSecret(config.jwt.crmJwtSecret);
          decoded = jwt.verify(token, CRM_SECRET) as any;
          if (decoded.type !== 'crm' || !decoded.id) throw new Error('Invalid CRM identity');
          if (decoded.sid) await activeCrmSession(token);
          const currentCrmUser: any = await CrmUser.findById(decoded.id)
            .select('_id role organizationId isActive')
            .lean();
          if (!currentCrmUser || currentCrmUser.isActive === false) throw new Error('CRM account unavailable');
          socket.userId = decoded.id;
          socket.crmUserId = decoded.id;
          socket.organizationId = currentCrmUser.organizationId?.toString();
          socket.role = 'crm';
          socket.isCrmStaff = true;
          (socket as any).crmRole = currentCrmUser.role;
        } catch (crmErr: any) {
          if (config.env === 'development' && process.env.ALLOW_INSECURE_SOCKET_DEV_FALLBACK === 'true') {
            logger.warn('Socket auth: dev fallback active');
            socket.userId = 'dev-user';
            socket.crmUserId = 'dev-user';
            socket.role = 'super_admin';
            return next();
          }
          throw crmErr;
        }
      }

      logger.debug({ userId: socket.userId, role: socket.role }, 'Socket authenticated');
      next();
    } catch (error) {
      logger.error(error, 'Socket authentication failed');
      next(new Error('Authentication error'));
    }
  });

  io.on('connection', (socket: AuthSocket) => {
    logger.info({ userId: socket.userId }, 'Socket connected');
    connectionMetrics.socketConnections++;
    socket.on('disconnect', (reason) => countBy(connectionMetrics.socketDisconnects, String(reason)));

    if (socket.userId) {
      socket.join(`user:${socket.userId}`);
    }

    // Dedicated CRM-identity room. This is intentionally separate from the
    // existing user:{User._id} room so CRM-targeted notification events do
    // not leak into the general NotificationContext on the same singleton
    // socket. Project Management uses this room for CrmUser-scoped live data.
    if (socket.crmUserId) {
      socket.join(`crm-user:${socket.crmUserId}`);
    }

    if (socket.organizationId) {
      socket.join(`org:${socket.organizationId}`);
      if (socket.isCrmStaff) socket.join(crmStaffRoom(socket.organizationId));
    }

    // Tray-app connections identify themselves via clientType so we can push
    // an instant "check for update" signal to every running tray at once,
    // separate from the per-user/per-org rooms above.
    if (socket.handshake.auth?.clientType === 'tray') {
      socket.join('tray-clients');
      if (socket.crmUserId && socket.crmUserId !== socket.userId) {
        socket.join(`user:${socket.crmUserId}`);
      }
    }

    // CRM presence tracking: mark online + join this dealership's shift-board room if admin/manager
    if (socket.role === 'crm' && socket.userId) {
      addCrmOnlineUser(socket.userId);
      CrmUser.findById(socket.userId).select('role fullName organizationId').lean()
        .then(async (crmUser: any) => {
          if (!crmUser) return;
          const orgId = crmUser.organizationId?.toString();
          if (await isDemoWorkspaceOrg(crmUser.organizationId)) return;
          if (orgId && ['admin', 'manager'].includes(crmUser.role)) {
            socket.join(shiftBoardRoom(orgId));
          }
          emitToShiftBoard(orgId, 'crm:presence', { userId: socket.userId, online: true });
        })
        .catch(() => {});
    }

    // Live Shift Board: only this dealership's CRM admins and managers.
    socket.on('join_shift_board', () => {
      const orgId = socket.organizationId;
      const crmRole = String((socket as any).crmRole || '');
      if (socket.role !== 'crm' || !orgId || !['admin', 'manager'].includes(crmRole)) return;
      void isDemoWorkspaceOrg(orgId).then((demo) => {
        if (!demo) socket.join(shiftBoardRoom(orgId));
      }).catch(() => {});
    });
    socket.on('leave_shift_board', () => {
      if (socket.organizationId) socket.leave(shiftBoardRoom(socket.organizationId));
    });

    // --- Admin Monitoring Room ---
    socket.on('join_system_monitoring', () => {
      if (socket.role === 'super_admin') {
        socket.join('admin:monitoring');
        logger.info({ userId: socket.userId }, 'Admin joined system monitoring');
        socket.emit('monitoring_status', { joined: true });
      } else {
        logger.warn({ userId: socket.userId, role: socket.role }, 'Unauthorized attempt to join monitoring');
        socket.emit('monitoring_error', { message: 'Unauthorized: Super Admin role required' });
      }
    });

    socket.on('leave_system_monitoring', () => {
      socket.leave('admin:monitoring');
      logger.info({ userId: socket.userId }, 'Admin left system monitoring');
      socket.emit('monitoring_status', { joined: false });
    });
    // ----------------------------

    // --- Shared driver pool (Driver Tracker) ---
    // Every organization's dispatchers see the same drivers, so staff with
    // the Driver Tracker open hear when any driver's status changes.
    socket.on('join_driver_pool', () => {
      if (['employee', 'admin', 'super_admin'].includes(String(socket.role))) {
        void isDemoWorkspaceOrg(socket.organizationId).then((demo) => {
          if (!demo) socket.join(DRIVER_POOL_ROOM);
        }).catch(() => {});
      }
    });

    socket.on('leave_driver_pool', () => {
      socket.leave(DRIVER_POOL_ROOM);
    });

    // --- Admin Review Queue Room ---
    socket.on('join_review_queue', () => {
      if (socket.role === 'super_admin') {
        socket.join('admin:review-queue');
        socket.emit('review_queue_status', { joined: true });
      } else {
        socket.emit('review_queue_error', { message: 'Unauthorized: Super Admin role required' });
      }
    });

    socket.on('leave_review_queue', () => {
      socket.leave('admin:review-queue');
      socket.emit('review_queue_status', { joined: false });
    });
    // ----------------------------

    // The old Shipment tracking room (join/leave_shipment_tracking) was removed
    // 2026-11-16: nothing has sent to it since Shipments became Loads, and it
    // let any signed-in connection join any shipment's room. Staff get live
    // GPS on their own connection (driverLocationAccess); customers' live map
    // uses customerShipmentLive on theirs.

    socket.on('join_conversation', async (conversationId: string) => {
      try {
        if (!mongoose.Types.ObjectId.isValid(String(conversationId ?? ''))) return;
        const identities = [...new Set([socket.crmUserId, socket.userId].filter(Boolean))]
          .filter((id) => mongoose.Types.ObjectId.isValid(String(id)));
        if (!identities.length) return;
        const isMember = await SupraSpaceConversation.exists({
          _id: conversationId,
          members: { $in: identities },
        });
        if (!isMember) {
          logger.warn({ userId: socket.userId, conversationId }, 'Refused join_conversation for a non-member');
          return;
        }
        socket.join(`conversation:${conversationId}`);
        logger.debug({ userId: socket.userId, conversationId }, 'User joined conversation');
      } catch (err) {
        logger.warn({ err, userId: socket.userId }, 'join_conversation check failed');
      }
    });

    // Leave conversation room
    socket.on('leave_conversation', (conversationId: string) => {
      socket.leave(`conversation:${conversationId}`);
      logger.debug({ userId: socket.userId, conversationId }, 'User left conversation');
    });

    // Typing indicators
    const inConversation = (conversationId: unknown) =>
      socket.rooms.has(`conversation:${String(conversationId ?? '')}`);

    socket.on('typing_start', (data: { conversationId: string }) => {
      if (!inConversation(data?.conversationId)) return;
      socket.to(`conversation:${data.conversationId}`).emit('user_typing', {
        userId: socket.userId,
        conversationId: data.conversationId,
        typing: true,
      });
    });

    socket.on('typing_stop', (data: { conversationId: string }) => {
      if (!inConversation(data?.conversationId)) return;
      socket.to(`conversation:${data.conversationId}`).emit('user_typing', {
        userId: socket.userId,
        conversationId: data.conversationId,
        typing: false,
      });
    });

    // Mark message as read
    socket.on('mark_read', (data: { conversationId: string; messageId: string }) => {
      if (!inConversation(data?.conversationId)) return;
      socket.to(`conversation:${data.conversationId}`).emit('message_read', {
        userId: socket.userId,
        conversationId: data.conversationId,
        messageId: data.messageId,
      });
    });

    socket.on('disconnect', async () => {
      logger.info({ userId: socket.userId }, 'Socket disconnected');
      if (socket.role === 'crm' && socket.userId) {
        removeCrmOnlineUser(socket.userId);
        if (!(await isDemoWorkspaceOrg(socket.organizationId))) {
          emitToShiftBoard(socket.organizationId, 'crm:presence', { userId: socket.userId, online: false });
        }
      }
      if (socket.userId) {
        try {
          // A socket.io room reflects sockets that are STILL connected (this socket has
          // already left it by the time 'disconnect' fires) — so if the user has another
          // tab/device open, skip touching presence entirely; that device owns it now.
          const room = io.sockets.adapter.rooms.get(`user:${socket.userId}`);
          if (room && room.size > 0) return;

          const user = await User.findById(socket.userId).select('onlineStatus statusIsManual organizationId name avatar email').lean();
          if (user && !user.statusIsManual) {
            await User.findByIdAndUpdate(socket.userId, { onlineStatus: 'offline' });
            const orgId = socket.organizationId || user.organizationId?.toString();
            if (orgId) {
              await emitPresenceUpdate(orgId, {
                userId: socket.userId,
                email: user.email,
                onlineStatus: 'offline',
                lastActive: new Date().toISOString(),
              });
              try {
                const event = await PresenceEvent.create({
                  organizationId: orgId,
                  userId: socket.userId,
                  userName: user.name,
                  userAvatar: user.avatar,
                  type: 'offline',
                  description: `${user.name} went Offline`,
                });
                io.to(`org:${orgId}`).emit('activity:new', event);
              } catch (evErr) {
                logger.warn(evErr, 'Failed to log disconnect presence event');
              }
            }
          }
        } catch (err) {
          logger.error(err, 'Failed to mark user offline on disconnect');
        }
      }
    });
  });

  logger.info('Socket.io initialized');

  return io;
};

// Helper function to emit to specific user
export const emitToUser = (io: Server, userId: string, event: string, data: any) => {
  io.to(`user:${userId}`).emit(event, data);
};

// Helper function to emit to conversation
export const emitToConversation = (io: Server, conversationId: string, event: string, data: any) => {
  io.to(`conversation:${conversationId}`).emit(event, data);
};
