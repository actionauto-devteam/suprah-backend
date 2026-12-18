import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import Organization from "../models/Organization.model";
import User from "../models/User.model";
import CrmUser from "../models/CrmUser.model";
import tokenService from "../services/token.service";
import { resolveCrmJwtSecret } from "../utils/crmJwtSecret";
import { formatDenverTime, UserActivityLogEntry, userActivityLog } from "../services/userActivityLog.service";
import { inferTitle } from "./activityAudit.middleware";
import logger from "../utils/logger";

type Kind = UserActivityLogEntry["type"];

type Actor = {
  name: string | null;
  email: string | null;
  role: string | null;
  organizationId: string | null;
};

const AUTOMATIC_PATHS: RegExp[] = [
  /\/heartbeat$/,
  /\/activity-interval$/,
  /^\/crm\/timeproof\/screenshots(\/placeholder)?$/,
  /^\/crm\/timeproof\/idle-recordings(\/|$)/,
  /^\/crm\/timeproof\/client-diagnostics$/,
  /^\/locator\/(ping|desktop-ping)$/,
  /^\/tray-device\/(connect|disconnect)$/,
  /\/typing$/,
  /\/read$/,
  /\/read-state(\/posts)?$/,
  /^\/auth\/refresh-tokens$/,
  /^\/crm\/token-refresh$/,
  /^\/supraspace\/session-token$/,
  /^\/push\/subscribe$/,
  /^\/profile\/online-status$/,
  /^\/crm\/communications\/calls\/[^/]+\/quality$/,
  /^\/service\/log$/,
  /^\/webchat\/public\//,
  /^\/health(\/|$)/,
  /^\/repo-updates\/webhook\//,
];

const PAGE_QUERY_KEYS = new Set([
  "leadId",
  "lead",
  "tab",
  "view",
  "id",
  "conversationId",
  "convId",
  "dealId",
  "appointmentId",
  "userId",
  "date",
  "review",
  "section",
  "status",
]);

const FAILURE_REASONS: Record<number, string> = {
  400: "The request was not valid",
  401: "Not signed in or wrong sign-in details",
  403: "Not allowed",
  404: "Not found",
  409: "Conflict with existing data",
  413: "File or request too large",
  422: "The request was not valid",
  429: "Too many attempts",
};

const ORG_NAME_TTL_MS = 60 * 60 * 1000;
const orgNames = new Map<string, { name: string | null; at: number }>();

function apiPath(rawUrl: string): string | null {
  const path = (rawUrl || "").replace(/\?.*$/, "").replace(/\/+$/, "") || "/";
  if (path.startsWith("/api/")) return path.slice(4);
  if (path.startsWith("/supraspace/")) return path;
  return null;
}

export function classifyRequest(rawUrl: string, method: string): Kind | null {
  const path = apiPath(rawUrl);
  if (!path) return null;
  const verb = method.toUpperCase();
  if (verb === "OPTIONS" || verb === "HEAD") return null;
  if (verb === "POST" && (path === "/auth/login" || path === "/crm/login")) return "sign-in";
  if (verb === "POST" && (path === "/auth/logout" || path === "/crm/logout")) return "sign-out";
  if (verb === "POST" && path === "/user-activity/page-view") return "page-view";
  if (AUTOMATIC_PATHS.some((pattern) => pattern.test(path))) return null;
  if (verb === "GET") return /(export|download)/i.test(path) ? "download" : null;
  return "action";
}

export function cleanPage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim().slice(0, 500);
  if (!raw.startsWith("/") || raw.startsWith("//")) return null;
  let url: URL;
  try {
    url = new URL(raw, "http://page.local");
  } catch {
    return null;
  }
  const kept = new URLSearchParams();
  url.searchParams.forEach((paramValue, key) => {
    if (PAGE_QUERY_KEYS.has(key)) kept.append(key, paramValue.slice(0, 80));
  });
  const query = kept.toString();
  return `${maskLongSegments(url.pathname)}${query ? `?${query}` : ""}`;
}

export function maskLongSegments(path: string): string {
  return path
    .split("/")
    .map((segment) => (segment.length > 24 ? ":token" : segment))
    .join("/")
    .slice(0, 200);
}

export function describeDevice(userAgent: string, origin: string): string {
  if (origin.startsWith("chrome-extension://")) return "Chrome extension";
  if (/Electron\//.test(userAgent) || /^axios\//i.test(userAgent)) return "Tray app";
  if (/SuprahiOSApp/.test(userAgent)) return "iPhone app";
  const system = /iPhone/.test(userAgent)
    ? "iPhone"
    : /iPad/.test(userAgent)
      ? "iPad"
      : /Android/.test(userAgent)
        ? "Android"
        : /Windows/.test(userAgent)
          ? "Windows"
          : /Mac OS X|Macintosh/.test(userAgent)
            ? "Mac"
            : /Linux/.test(userAgent)
              ? "Linux"
              : "Unknown device";
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /OPR\//.test(userAgent)
      ? "Opera"
      : /(Chrome|CriOS)\//.test(userAgent)
        ? "Chrome"
        : /(Firefox|FxiOS)\//.test(userAgent)
          ? "Firefox"
          : /Safari\//.test(userAgent)
            ? "Safari"
            : "";
  return browser ? `${system} ${browser}` : system;
}

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const result = String(value).trim();
  return result ? result.slice(0, 200) : null;
}

function actorFromRequest(req: Request): Actor | null {
  const user: any = req.user;
  if (user?._id) {
    return {
      name: text(user.name),
      email: text(user.email),
      role: text(req.orgRole && req.orgRole !== user.role ? `${user.role} (${req.orgRole})` : user.role),
      organizationId: text(req.orgId || user.organizationId),
    };
  }
  const crmUser: any = req.crmUser;
  if (crmUser?._id) {
    return {
      name: text(crmUser.fullName),
      email: text(crmUser.email || crmUser.username),
      role: text(crmUser.role ? `crm ${crmUser.role}` : "crm"),
      organizationId: text(req.orgId || crmUser.organizationId),
    };
  }
  return null;
}

function actorFromSignIn(body: any, path: string): Actor | null {
  const user = body?.data?.user;
  if (!user) return null;
  if (path === "/crm/login") {
    return {
      name: text(user.fullName),
      email: text(user.email || user.username),
      role: text(user.role ? `crm ${user.role}` : "crm"),
      organizationId: text(user.organizationId),
    };
  }
  return {
    name: text(user.name),
    email: text(user.email),
    role: text(user.role),
    organizationId: text(user.organizationId),
  };
}

async function actorFromToken(req: Request): Promise<Actor | null> {
  const header = req.headers.authorization || "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  const candidates = [bearer, (req as any).cookies?.crm_token].filter((value): value is string => typeof value === "string" && value.length > 0);
  for (const token of candidates) {
    try {
      const payload: any = tokenService.verifyAccessToken(token);
      if (payload?.sub) {
        const user: any = await User.findById(payload.sub).select("name email role organizationId").lean();
        if (user) return { name: text(user.name), email: text(user.email), role: text(user.role), organizationId: text(payload.orgId || user.organizationId) };
      }
    } catch {
    }
    try {
      const payload: any = jwt.verify(token, resolveCrmJwtSecret());
      if (payload?.type === "crm" && payload.id) {
        const crmUser: any = await CrmUser.findById(payload.id).select("fullName email username role organizationId").lean();
        if (crmUser) return { name: text(crmUser.fullName), email: text(crmUser.email || crmUser.username), role: text(crmUser.role ? `crm ${crmUser.role}` : "crm"), organizationId: text(crmUser.organizationId) };
      }
    } catch {
    }
  }
  return null;
}

async function dealershipName(organizationId: string | null): Promise<string | null> {
  if (!organizationId || !/^[a-f0-9]{24}$/i.test(organizationId)) return null;
  const cached = orgNames.get(organizationId);
  if (cached && Date.now() - cached.at < ORG_NAME_TTL_MS) return cached.name;
  try {
    const org: any = await Organization.findById(organizationId).select("name").lean();
    const name = text(org?.name);
    orgNames.set(organizationId, { name, at: Date.now() });
    return name;
  } catch {
    return null;
  }
}

function actionLabel(kind: Kind, success: boolean, method: string, rawPath: string): string {
  if (kind === "sign-in") return success ? "Signed in" : "Sign-in failed";
  if (kind === "sign-out") return "Signed out";
  if (kind === "page-view") return "Opened page";
  if (kind === "download") return `Downloaded ${inferTitle(rawPath, "GET").replace(/^Viewed /, "")}`;
  return inferTitle(rawPath, method);
}

function failureReason(statusCode: number): string {
  if (FAILURE_REASONS[statusCode]) return FAILURE_REASONS[statusCode];
  if (statusCode >= 500) return "Server error";
  return `Failed (HTTP ${statusCode})`;
}

export const userActivityLogMiddleware = (req: Request, res: Response, next: NextFunction) => {
  if (!userActivityLog.isEnabled()) return next();
  const rawUrl = req.originalUrl || req.url || "";
  const kind = classifyRequest(rawUrl, req.method);
  if (!kind) return next();

  const startedAt = Date.now();
  const path = apiPath(rawUrl) || "";
  const displayPath = maskLongSegments(rawUrl.replace(/\?.*$/, "").replace(/\/+$/, "") || "/");
  let signInBody: any = null;
  if (kind === "sign-in") {
    const originalJson = res.json.bind(res);
    res.json = ((body: any) => {
      signInBody = body;
      return originalJson(body);
    }) as Response["json"];
  }

  res.on("finish", () => {
    void (async () => {
      const statusCode = res.statusCode;
      const success = statusCode < 400;
      let actor: Actor | null = null;
      if (kind === "sign-in") {
        actor = success ? actorFromSignIn(signInBody, path) : null;
        if (!actor) {
          const typed = text(req.body?.email || req.body?.username);
          if (!typed) return;
          actor = { name: null, email: typed, role: null, organizationId: null };
        }
      } else if (kind === "sign-out") {
        actor = actorFromRequest(req) || await actorFromToken(req);
      } else {
        actor = actorFromRequest(req);
      }
      if (!actor) return;

      let page: string | null = null;
      if (kind === "page-view") {
        page = cleanPage(req.body?.page);
        if (!page || !success) return;
      }

      const now = new Date();
      const userAgent = text(req.get("user-agent")) || null;
      const impersonating = Boolean(req.headers["x-impersonate-org-id"]) && (req.user as any)?.role === "super_admin";
      const entry: UserActivityLogEntry = {
        time: now.toISOString(),
        timeDenver: formatDenverTime(now),
        name: actor.name,
        email: actor.email,
        role: actor.role,
        dealership: await dealershipName(actor.organizationId),
        dealershipId: actor.organizationId,
        type: kind,
        action: actionLabel(kind, success, req.method.toUpperCase(), displayPath.replace(/\/:token/g, "")),
        ...(page ? { page } : {}),
        method: req.method.toUpperCase(),
        path: displayPath,
        result: success ? "success" : "failed",
        statusCode,
        ...(success ? {} : { reason: failureReason(statusCode) }),
        ip: text(req.ip),
        device: describeDevice(userAgent || "", String(req.headers.origin || "")),
        userAgent,
        ...(impersonating ? { impersonating: true } : {}),
        durationMs: Date.now() - startedAt,
      };
      userActivityLog.record(entry);
    })().catch((error) => {
      logger.debug({ err: error, path }, "[UserActivityLog] Could not build activity entry");
    });
  });

  next();
};
