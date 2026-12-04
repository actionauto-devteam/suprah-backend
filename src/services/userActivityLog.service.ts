import os from "os";
import { randomBytes } from "crypto";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import logger from "../utils/logger";

export type UserActivityLogEntry = {
  time: string;
  timeDenver: string;
  name: string | null;
  email: string | null;
  role: string | null;
  dealership: string | null;
  dealershipId: string | null;
  type: "action" | "download" | "sign-in" | "sign-out" | "page-view";
  action: string;
  page?: string;
  method: string;
  path: string;
  result: "success" | "failed";
  statusCode: number;
  reason?: string;
  ip: string | null;
  device: string;
  userAgent: string | null;
  impersonating?: boolean;
  durationMs: number;
};

export type UserActivityLogSettings = {
  enabled: boolean;
  bucket: string;
  region: string;
  prefix: string;
  endpoint?: string;
};

type PutFile = (key: string, body: string) => Promise<void>;

const DENVER = "America/Denver";
const FLUSH_INTERVAL_MS = 5 * 60 * 1000;
const MAX_PER_FILE = 5000;
const MAX_BUFFERED = 50000;

export function readUserActivityLogSettings(env: NodeJS.ProcessEnv = process.env): UserActivityLogSettings {
  const bucket = String(env.USER_ACTIVITY_LOG_BUCKET || "").trim();
  const endpoint = String(env.USER_ACTIVITY_LOG_ENDPOINT || "").trim();
  return {
    enabled: env.USER_ACTIVITY_LOG_ENABLED === "true" && bucket.length > 0,
    bucket,
    region: String(env.USER_ACTIVITY_LOG_REGION || "").trim() || "us-west-2",
    prefix: "user-activity",
    ...(endpoint ? { endpoint } : {}),
  };
}

function denverParts(date: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: DENVER,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value || "00";
  return {
    year: pick("year"),
    month: pick("month"),
    day: pick("day"),
    hour: pick("hour"),
    minute: pick("minute"),
    second: pick("second"),
  };
}

export function formatDenverTime(date: Date): string {
  return date.toLocaleString("en-US", {
    timeZone: DENVER,
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  });
}

function hourFolder(prefix: string, date: Date): string {
  const p = denverParts(date);
  return `${prefix}/${p.year}/${p.month}/${p.day}/${p.hour}`;
}

function serverName(): string {
  return (os.hostname() || "server").replace(/[^a-zA-Z0-9-]/g, "").slice(0, 32) || "server";
}

export function buildFileKey(prefix: string, entryTime: Date, writtenAt: Date): string {
  const w = denverParts(writtenAt);
  const stamp = `${w.year}-${w.month}-${w.day}_${w.hour}-${w.minute}-${w.second}`;
  return `${hourFolder(prefix, entryTime)}/${stamp}_${serverName()}_${randomBytes(4).toString("hex")}.json`;
}

export class UserActivityLogService {
  private buffer: UserActivityLogEntry[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private settings: UserActivityLogSettings | null;
  private putFile: PutFile | null;
  private dropped = 0;

  constructor(options: { settings?: UserActivityLogSettings; putFile?: PutFile } = {}) {
    this.settings = options.settings || null;
    this.putFile = options.putFile || null;
  }

  private current(): UserActivityLogSettings {
    if (!this.settings) this.settings = readUserActivityLogSettings();
    return this.settings;
  }

  isEnabled(): boolean {
    return this.current().enabled;
  }

  pendingCount(): number {
    return this.buffer.length;
  }

  record(entry: UserActivityLogEntry): void {
    if (!this.isEnabled()) return;
    this.buffer.push(entry);
    this.trimBuffer();
    this.startTimer();
    if (this.buffer.length >= MAX_PER_FILE) void this.flush();
  }

  private trimBuffer() {
    if (this.buffer.length <= MAX_BUFFERED) return;
    const extra = this.buffer.length - MAX_BUFFERED;
    this.buffer = this.buffer.slice(extra);
    this.dropped += extra;
  }

  private startTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.flush();
    }, FLUSH_INTERVAL_MS);
    this.timer.unref?.();
  }

  private sender(): PutFile {
    if (this.putFile) return this.putFile;
    const settings = this.current();
    const client = new S3Client({
      region: settings.region,
      ...(settings.endpoint ? { endpoint: settings.endpoint, forcePathStyle: true } : {}),
    });
    this.putFile = async (key, body) => {
      await client.send(new PutObjectCommand({
        Bucket: settings.bucket,
        Key: key,
        Body: body,
        ContentType: "application/json; charset=utf-8",
      }));
    };
    return this.putFile;
  }

  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (!this.buffer.length || !this.isEnabled()) return Promise.resolve();
    this.flushing = this.sendBuffered().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async sendBuffered(): Promise<void> {
    const batch = this.buffer;
    this.buffer = [];
    const groups = new Map<string, UserActivityLogEntry[]>();
    const prefix = this.current().prefix;
    for (const entry of batch) {
      const folder = hourFolder(prefix, new Date(entry.time));
      const list = groups.get(folder);
      if (list) list.push(entry);
      else groups.set(folder, [entry]);
    }
    const failed: UserActivityLogEntry[] = [];
    const put = this.sender();
    for (const entries of groups.values()) {
      for (let start = 0; start < entries.length; start += MAX_PER_FILE) {
        const chunk = entries.slice(start, start + MAX_PER_FILE);
        const key = buildFileKey(prefix, new Date(chunk[0].time), new Date());
        try {
          await put(key, JSON.stringify(chunk, null, 2));
        } catch (error) {
          failed.push(...chunk);
          logger.warn({ err: error, entries: chunk.length }, "[UserActivityLog] Could not save activity file to S3; will retry");
        }
      }
    }
    if (failed.length) {
      this.buffer = failed.concat(this.buffer);
      this.trimBuffer();
    }
    if (this.dropped) {
      logger.warn({ dropped: this.dropped }, "[UserActivityLog] Dropped oldest activity entries because S3 was unreachable for too long");
      this.dropped = 0;
    }
  }

  async shutdown(timeoutMs = 10000): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!this.isEnabled()) return;
    const drain = (async () => {
      await this.flush();
      await this.flush();
    })();
    await Promise.race([
      drain,
      new Promise<void>((resolve) => {
        const wait = setTimeout(resolve, timeoutMs);
        wait.unref?.();
      }),
    ]);
  }
}

export const userActivityLog = new UserActivityLogService();
