const sentCommands: any[] = [];
const s3Send = jest.fn(async (command: any) => {
  sentCommands.push(command.input);
  return {};
});

jest.mock("@aws-sdk/client-s3", () => ({
  S3Client: jest.fn().mockImplementation(() => ({ send: s3Send })),
  PutObjectCommand: jest.fn().mockImplementation((input: any) => ({ input })),
}));

jest.mock("../../src/services/activity.service", () => ({
  __esModule: true,
  default: { createActivity: jest.fn(async () => undefined) },
}));

jest.mock("../../src/models/Organization.model", () => ({
  __esModule: true,
  default: { findById: () => ({ select: () => ({ lean: async () => ({ name: "Test Dealership" }) }) }) },
}));

const userFindById = jest.fn();
jest.mock("../../src/models/User.model", () => ({
  __esModule: true,
  default: { findById: (...args: any[]) => ({ select: () => ({ lean: async () => userFindById(...args) }) }) },
}));

const crmUserFindById = jest.fn();
jest.mock("../../src/models/CrmUser.model", () => ({
  __esModule: true,
  default: { findById: (...args: any[]) => ({ select: () => ({ lean: async () => crmUserFindById(...args) }) }) },
}));

const verifyAccessToken = jest.fn();
jest.mock("../../src/services/token.service", () => ({
  __esModule: true,
  default: { verifyAccessToken: (token: string) => verifyAccessToken(token) },
}));

jest.mock("../../src/utils/crmJwtSecret", () => ({
  resolveCrmJwtSecret: () => "unit-test-crm-secret",
}));

process.env.USER_ACTIVITY_LOG_ENABLED = "true";
process.env.USER_ACTIVITY_LOG_BUCKET = "unit-test-bucket";
process.env.USER_ACTIVITY_LOG_REGION = "us-west-2";

import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import {
  buildFileKey,
  formatDenverTime,
  readUserActivityLogSettings,
  UserActivityLogEntry,
  UserActivityLogService,
  userActivityLog,
} from "../../src/services/userActivityLog.service";
import {
  classifyRequest,
  cleanPage,
  describeDevice,
  maskLongSegments,
  userActivityLogMiddleware,
} from "../../src/middleware/userActivityLog.middleware";

const ORG = "6a0000000000000000000001";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const WINDOWS_CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function entry(time: string, overrides: Partial<UserActivityLogEntry> = {}): UserActivityLogEntry {
  return {
    time,
    timeDenver: formatDenverTime(new Date(time)),
    name: "Juan Dela Cruz",
    email: "juan@example.com",
    role: "employee",
    dealership: "Test Dealership",
    dealershipId: ORG,
    type: "action",
    action: "Updated Leads Status",
    method: "PATCH",
    path: "/api/leads/x/status",
    result: "success",
    statusCode: 200,
    ip: "203.0.113.5",
    device: "Windows Chrome",
    userAgent: WINDOWS_CHROME,
    durationMs: 12,
    ...overrides,
  };
}

const enabled = { enabled: true, bucket: "b", region: "us-west-2", prefix: "user-activity" };

describe("user activity log settings", () => {
  it("is off unless the switch is true and a bucket is set", () => {
    expect(readUserActivityLogSettings({}).enabled).toBe(false);
    expect(readUserActivityLogSettings({ USER_ACTIVITY_LOG_ENABLED: "true" }).enabled).toBe(false);
    expect(readUserActivityLogSettings({ USER_ACTIVITY_LOG_BUCKET: "b" }).enabled).toBe(false);
    expect(readUserActivityLogSettings({ USER_ACTIVITY_LOG_ENABLED: "yes", USER_ACTIVITY_LOG_BUCKET: "b" }).enabled).toBe(false);
    const on = readUserActivityLogSettings({ USER_ACTIVITY_LOG_ENABLED: "true", USER_ACTIVITY_LOG_BUCKET: " b " });
    expect(on).toEqual({ enabled: true, bucket: "b", region: "us-west-2", prefix: "user-activity" });
    expect(readUserActivityLogSettings({ USER_ACTIVITY_LOG_ENABLED: "true", USER_ACTIVITY_LOG_BUCKET: "b", USER_ACTIVITY_LOG_REGION: "us-east-1", USER_ACTIVITY_LOG_ENDPOINT: "http://127.0.0.1:9" }))
      .toEqual({ enabled: true, bucket: "b", region: "us-east-1", prefix: "user-activity", endpoint: "http://127.0.0.1:9" });
  });
});

describe("user activity log files", () => {
  it("does nothing when switched off", async () => {
    const putFile = jest.fn(async () => undefined);
    const service = new UserActivityLogService({ settings: { ...enabled, enabled: false }, putFile });
    service.record(entry("2026-12-03T20:45:12.000Z"));
    await service.flush();
    await service.shutdown();
    expect(service.pendingCount()).toBe(0);
    expect(putFile).not.toHaveBeenCalled();
  });

  it("names files by Denver date and hour, even across the UTC day", () => {
    const key = buildFileKey("user-activity", new Date("2026-12-04T06:30:00.000Z"), new Date("2026-12-04T06:35:09.000Z"));
    expect(key).toMatch(/^user-activity\/2026\/12\/03\/23\/2026-12-03_23-35-09_[A-Za-z0-9-]+_[a-f0-9]{8}\.json$/);
    const summer = buildFileKey("user-activity", new Date("2026-07-01T18:00:00.000Z"), new Date("2026-07-01T18:00:00.000Z"));
    expect(summer.startsWith("user-activity/2026/07/01/12/2026-07-01_12-00-00_")).toBe(true);
  });

  it("writes one readable JSON list per Denver hour", async () => {
    const files: Array<{ key: string; body: string }> = [];
    const service = new UserActivityLogService({ settings: enabled, putFile: async (key, body) => { files.push({ key, body }); } });
    service.record(entry("2026-12-03T20:45:12.000Z"));
    service.record(entry("2026-12-03T20:59:59.000Z", { action: "Created Leads" }));
    service.record(entry("2026-12-03T21:00:01.000Z", { action: "Deleted Leads" }));
    await service.flush();
    await service.shutdown();
    expect(files).toHaveLength(2);
    const first = files.find((file) => file.key.includes("/2026/12/03/13/"))!;
    const second = files.find((file) => file.key.includes("/2026/12/03/14/"))!;
    expect(JSON.parse(first.body).map((row: any) => row.action)).toEqual(["Updated Leads Status", "Created Leads"]);
    expect(JSON.parse(second.body).map((row: any) => row.action)).toEqual(["Deleted Leads"]);
    expect(first.body).toContain('\n  {\n    "time"');
    expect(service.pendingCount()).toBe(0);
  });

  it("keeps entries and retries when S3 fails", async () => {
    let fail = true;
    const files: string[] = [];
    const service = new UserActivityLogService({
      settings: enabled,
      putFile: async (key) => {
        if (fail) throw new Error("network down");
        files.push(key);
      },
    });
    service.record(entry("2026-12-03T20:45:12.000Z"));
    service.record(entry("2026-12-03T20:46:12.000Z"));
    await service.flush();
    expect(files).toHaveLength(0);
    expect(service.pendingCount()).toBe(2);
    fail = false;
    service.record(entry("2026-12-03T20:47:12.000Z"));
    await service.flush();
    await service.shutdown();
    expect(files).toHaveLength(1);
    expect(service.pendingCount()).toBe(0);
  });

  it("saves what is left when the server stops", async () => {
    const files: string[] = [];
    const service = new UserActivityLogService({ settings: enabled, putFile: async (key) => { files.push(key); } });
    service.record(entry("2026-12-03T20:45:12.000Z"));
    await service.shutdown();
    expect(files).toHaveLength(1);
    expect(service.pendingCount()).toBe(0);
  });

  it("splits big batches into files of 5,000", async () => {
    const sizes: number[] = [];
    const service = new UserActivityLogService({ settings: enabled, putFile: async (_key, body) => { sizes.push(JSON.parse(body).length); } });
    for (let index = 0; index < 4999; index += 1) service.record(entry("2026-12-03T20:45:12.000Z"));
    expect(sizes).toEqual([]);
    service.record(entry("2026-12-03T20:45:12.000Z"));
    await Promise.resolve();
    expect(sizes).toEqual([5000]);
    for (let index = 0; index < 6000; index += 1) service.record(entry("2026-12-03T20:45:12.000Z"));
    await service.flush();
    await service.shutdown();
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(11000);
    expect(Math.max(...sizes)).toBe(5000);
  });
});

describe("what counts as a user action", () => {
  it("records changes, sign-ins, page opens and downloads but not automatic requests", () => {
    expect(classifyRequest("/api/leads/abc/status", "PATCH")).toBe("action");
    expect(classifyRequest("/api/crm/communications/calls/abc/claim", "POST")).toBe("action");
    expect(classifyRequest("/api/leads/abc/opened", "PATCH")).toBe("action");
    expect(classifyRequest("/supraspace/conversations/abc/messages", "POST")).toBe("action");
    expect(classifyRequest("/api/auth/login", "POST")).toBe("sign-in");
    expect(classifyRequest("/api/crm/login", "POST")).toBe("sign-in");
    expect(classifyRequest("/api/auth/logout", "POST")).toBe("sign-out");
    expect(classifyRequest("/api/crm/logout", "POST")).toBe("sign-out");
    expect(classifyRequest("/api/user-activity/page-view", "POST")).toBe("page-view");
    expect(classifyRequest("/api/crm/timeproof/export?from=1", "GET")).toBe("download");
    expect(classifyRequest("/api/leads", "GET")).toBeNull();
    for (const path of [
      "/api/timeclock/heartbeat",
      "/api/crm/timeproof/heartbeat",
      "/api/crm/timeproof/activity-interval",
      "/api/crm/timeproof/screenshots",
      "/api/crm/timeproof/screenshots/placeholder",
      "/api/crm/timeproof/idle-recordings",
      "/api/crm/timeproof/client-diagnostics",
      "/api/locator/ping",
      "/api/locator/desktop-ping",
      "/api/tray-device/connect",
      "/api/crm/webchat/leads/abc/typing",
      "/api/notifications/abc/read",
      "/api/crm/feeds/read-state",
      "/api/auth/refresh-tokens",
      "/api/crm/token-refresh",
      "/api/supraspace/session-token",
      "/api/push/subscribe",
      "/api/profile/online-status",
      "/api/profile/heartbeat",
      "/api/crm/communications/calls/abc/quality",
      "/api/service/log",
      "/api/webchat/public/sessions/abc/messages",
    ]) {
      expect([path, classifyRequest(path, "POST")]).toEqual([path, null]);
    }
    expect(classifyRequest("/api/crm/timeproof/screenshots/wipe-all", "POST")).toBe("action");
    expect(classifyRequest("/healthz", "GET")).toBeNull();
    expect(classifyRequest("/api/leads", "OPTIONS")).toBeNull();
  });

  it("keeps only safe parts of a page address", () => {
    expect(cleanPage("/crm/leads?leadId=abc&leadSearch=8015551234&tab=notes")).toBe("/crm/leads?leadId=abc&tab=notes");
    expect(cleanPage("/book/AbCdEfGhIjKlMnOpQrStUvWxYz012345")).toBe("/book/:token");
    expect(cleanPage("/crm/leads/6a0000000000000000000001")).toBe("/crm/leads/6a0000000000000000000001");
    expect(cleanPage("https://evil.example/x")).toBeNull();
    expect(cleanPage("//evil.example/x")).toBeNull();
    expect(cleanPage(42)).toBeNull();
    expect(maskLongSegments("/api/booking/AbCdEfGhIjKlMnOpQrStUvWxYz012345/cancel")).toBe("/api/booking/:token/cancel");
  });

  it("names the device in plain words", () => {
    expect(describeDevice(IPHONE, "")).toBe("iPhone Safari");
    expect(describeDevice(WINDOWS_CHROME, "")).toBe("Windows Chrome");
    expect(describeDevice(`${IPHONE} SuprahiOSApp`, "")).toBe("iPhone app");
    expect(describeDevice("axios/1.7.9", "")).toBe("Tray app");
    expect(describeDevice(WINDOWS_CHROME, "chrome-extension://abc")).toBe("Chrome extension");
    expect(describeDevice("", "")).toBe("Unknown device");
  });
});

describe("user activity log middleware", () => {
  const app = express();
  app.use(express.json());
  app.use(userActivityLogMiddleware);
  app.use((req, _res, next) => {
    const who = req.get("x-test-user");
    if (who === "web") (req as any).user = { _id: "u1", name: "Juan Dela Cruz", email: "juan@example.com", role: "employee", organizationId: ORG };
    if (who === "super") {
      (req as any).user = { _id: "u9", name: "Boss Admin", email: "boss@example.com", role: "super_admin", organizationId: ORG };
      (req as any).orgRole = "admin";
      (req as any).orgId = ORG;
    }
    if (who === "crm") (req as any).crmUser = { _id: "c1", fullName: "Ana Reyes", email: "ana@example.com", role: "manager", organizationId: ORG };
    next();
  });
  app.patch("/api/leads/:id/status", (_req, res) => { res.json({ ok: true }); });
  app.delete("/api/leads/:id", (_req, res) => { res.status(403).json({ message: "no" }); });
  app.post("/api/crm/timeproof/heartbeat", (_req, res) => { res.json({ ok: true }); });
  app.get("/api/leads", (_req, res) => { res.json({ ok: true }); });
  app.get("/api/crm/timeproof/export", (_req, res) => { res.json({ ok: true }); });
  app.post("/api/booking/:token/cancel", (_req, res) => { res.json({ ok: true }); });
  app.post("/api/user-activity/page-view", (_req, res) => { res.status(204).end(); });
  app.post("/api/auth/login", (req, res) => {
    if (req.body.password !== "Right-Pass-1") {
      res.status(401).json({ message: "Invalid email or password" });
      return;
    }
    res.json({ data: { user: { _id: "u1", name: "Juan Dela Cruz", email: "juan@example.com", role: "employee", organizationId: ORG }, accessToken: "main-access-token-value" } });
  });
  app.post("/api/crm/login", (_req, res) => {
    res.json({ data: { user: { _id: "c1", fullName: "Ana Reyes", username: "ana", email: "ana@example.com", role: "manager" }, token: "crm-token-value" } });
  });
  app.post("/api/auth/logout", (_req, res) => { res.json({ ok: true }); });
  app.post("/api/crm/logout", (_req, res) => { res.json({ ok: true }); });

  async function settle() {
    for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve));
  }

  async function saved(): Promise<UserActivityLogEntry[]> {
    await settle();
    sentCommands.length = 0;
    await userActivityLog.flush();
    return sentCommands.flatMap((command) => JSON.parse(command.Body));
  }

  beforeEach(async () => {
    await saved();
    verifyAccessToken.mockReset();
    userFindById.mockReset();
    crmUserFindById.mockReset();
  });

  afterAll(async () => {
    await userActivityLog.shutdown();
  });

  it("records a change with name, email, dealership, Denver time and device", async () => {
    await request(app).patch("/api/leads/6a0000000000000000000002/status?secret=1").set("x-test-user", "web").set("User-Agent", IPHONE).send({ status: "Sold", note: "private note text" });
    const rows = await saved();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({
      name: "Juan Dela Cruz",
      email: "juan@example.com",
      role: "employee",
      dealership: "Test Dealership",
      dealershipId: ORG,
      type: "action",
      action: "Updated Leads Status",
      method: "PATCH",
      path: "/api/leads/6a0000000000000000000002/status",
      result: "success",
      statusCode: 200,
      device: "iPhone Safari",
    });
    expect(row.timeDenver).toMatch(/M[SD]T$/);
    expect(new Date(row.time).toISOString()).toBe(row.time);
    expect(JSON.stringify(row)).not.toContain("private note text");
    expect(JSON.stringify(row)).not.toContain("secret");
    const put = sentCommands[0];
    expect(put.Bucket).toBe("unit-test-bucket");
    expect(put.ContentType).toBe("application/json; charset=utf-8");
    expect(put.Key).toMatch(/^user-activity\/\d{4}\/\d{2}\/\d{2}\/\d{2}\/.+\.json$/);
  });

  it("records failed changes with a plain reason", async () => {
    await request(app).delete("/api/leads/6a0000000000000000000002").set("x-test-user", "crm");
    const [row] = await saved();
    expect(row).toMatchObject({ name: "Ana Reyes", email: "ana@example.com", role: "crm manager", action: "Deleted Leads", result: "failed", statusCode: 403, reason: "Not allowed" });
  });

  it("skips automatic requests, plain data loads and requests with no signed-in person", async () => {
    await request(app).post("/api/crm/timeproof/heartbeat").set("x-test-user", "crm");
    await request(app).get("/api/leads").set("x-test-user", "web");
    await request(app).patch("/api/leads/6a0000000000000000000002/status");
    expect(await saved()).toEqual([]);
  });

  it("records downloads and hides tokens in the path", async () => {
    await request(app).get("/api/crm/timeproof/export?from=2026-12-01").set("x-test-user", "crm");
    await request(app).post("/api/booking/AbCdEfGhIjKlMnOpQrStUvWxYz012345/cancel").set("x-test-user", "web");
    const rows = await saved();
    expect(rows.map((row) => [row.type, row.action, row.path])).toEqual([
      ["download", "Downloaded Crm Timeproof Export", "/api/crm/timeproof/export"],
      ["action", "Created Booking Cancel", "/api/booking/:token/cancel"],
    ]);
  });

  it("records page opens with only safe address parts", async () => {
    await request(app).post("/api/user-activity/page-view").set("x-test-user", "web").send({ page: "/crm/leads?leadId=6a0000000000000000000002&leadSearch=8015551234" });
    await request(app).post("/api/user-activity/page-view").set("x-test-user", "web").send({ page: "https://evil.example/" });
    const rows = await saved();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "page-view", action: "Opened page", page: "/crm/leads?leadId=6a0000000000000000000002", name: "Juan Dela Cruz" });
    expect(JSON.stringify(rows[0])).not.toContain("8015551234");
  });

  it("records sign-ins without passwords or tokens, including failed ones", async () => {
    await request(app).post("/api/auth/login").send({ email: "juan@example.com", password: "Right-Pass-1" });
    await request(app).post("/api/auth/login").send({ email: "someone@example.com", password: "Wrong-Pass-9" });
    await request(app).post("/api/crm/login").send({ username: "ana", password: "Crm-Pass-1" });
    const rows = await saved();
    expect(rows.map((row) => [row.action, row.name, row.email, row.result])).toEqual([
      ["Signed in", "Juan Dela Cruz", "juan@example.com", "success"],
      ["Sign-in failed", null, "someone@example.com", "failed"],
      ["Signed in", "Ana Reyes", "ana@example.com", "success"],
    ]);
    expect(rows[0].dealership).toBe("Test Dealership");
    expect(rows[1].reason).toBe("Not signed in or wrong sign-in details");
    const text = JSON.stringify(rows);
    for (const secret of ["Right-Pass-1", "Wrong-Pass-9", "Crm-Pass-1", "main-access-token-value", "crm-token-value"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("records sign-outs from the website token and the CRM token", async () => {
    verifyAccessToken.mockImplementation((token: string) => {
      if (token === "main-token") return { sub: "u1", orgId: ORG };
      throw new Error("not a main token");
    });
    userFindById.mockResolvedValue({ name: "Juan Dela Cruz", email: "juan@example.com", role: "employee", organizationId: ORG });
    crmUserFindById.mockResolvedValue({ fullName: "Ana Reyes", email: "ana@example.com", role: "manager", organizationId: ORG });
    const crmToken = jwt.sign({ id: "c1", type: "crm" }, "unit-test-crm-secret");
    await request(app).post("/api/auth/logout").set("Authorization", "Bearer main-token");
    await request(app).post("/api/crm/logout").set("Authorization", `Bearer ${crmToken}`);
    await request(app).post("/api/auth/logout");
    const rows = await saved();
    expect(rows.map((row) => [row.action, row.name, row.email])).toEqual([
      ["Signed out", "Juan Dela Cruz", "juan@example.com"],
      ["Signed out", "Ana Reyes", "ana@example.com"],
    ]);
  });

  it("marks actions done while a super admin is viewing as a dealership", async () => {
    await request(app).patch("/api/leads/6a0000000000000000000002/status").set("x-test-user", "super").set("x-impersonate-org-id", ORG);
    const [row] = await saved();
    expect(row).toMatchObject({ name: "Boss Admin", role: "super_admin (admin)", impersonating: true });
  });
});
