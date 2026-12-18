import { getPlatform } from "../runtime/platform.js";
import { db, sql, registerInternalMigration } from "./db.js";
import { queue } from "./queue.js";
import { log } from "./log.js";
import { email } from "./email.js";
import { webhooks } from "./webhooks.js";
import { realtime, isValidRoom } from "./realtime.js";

/**
 * Channels: one way to deliver a message to people or systems, whatever the
 * destination: Slack, Discord, Telegram, Microsoft Teams, a signed webhook, email,
 * or an in-app inbox. Name your destinations once, then send to them by name.
 * Deliveries run on the built-in queue with retries.
 *
 *   defineServer({ channels: { ops: { kind: "slack" }, admins: { kind: "email", to: ["a@x.com"] } } })
 *   await channel("ops").send({ title: "Deploy finished", text: "v1.4.2 is live", level: "success" });
 *   await channel("inbox").send({ to: user.id, title: "Your export is ready", url: "/exports/42" });
 */

registerInternalMigration({
  name: "_plinth_009_inbox",
  sql: `CREATE TABLE IF NOT EXISTS _plinth_inbox (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    recipient TEXT NOT NULL,
    title TEXT,
    text TEXT NOT NULL,
    url TEXT,
    level TEXT NOT NULL,
    data TEXT NOT NULL,
    read_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS _plinth_inbox_recipient ON _plinth_inbox (recipient, created_at)`,
});

export const CHANNEL_QUEUE = "__plinth_channels";

export type ChannelKind = "slack" | "discord" | "telegram" | "teams" | "webhook" | "email" | "inbox";

export interface ChannelConfig {
  kind: ChannelKind;
  /** Webhook URL (slack, discord, teams, webhook). Prefer urlEnv for secrets. */
  url?: string;
  /** Env var holding the URL. Default <NAME>_WEBHOOK_URL. */
  urlEnv?: string;
  /** webhook: env var with the Standard Webhooks signing secret. Default <NAME>_WEBHOOK_SECRET. */
  secretEnv?: string;
  /** telegram: chat id, and env var of the bot token (default TELEGRAM_BOT_TOKEN). */
  chatId?: string;
  botTokenEnv?: string;
  /** email: recipients. */
  to?: string[];
  /** inbox: publish new items to the realtime room "inbox-<recipient>" when realtime is configured. Default true. */
  live?: boolean;
}

export interface ChannelMessage {
  text: string;
  title?: string;
  url?: string;
  level?: "info" | "success" | "warning" | "error";
  /** Extra key/value lines (Slack fields, Discord embed fields, email lines ...). */
  fields?: Record<string, string>;
  /** inbox: the recipient (usually a user id). */
  to?: string;
  /** Any JSON kept with inbox items and sent with webhooks. */
  data?: Record<string, unknown>;
}

export interface InboxItem {
  id: string;
  channel: string;
  recipient: string;
  title: string | null;
  text: string;
  url: string | null;
  level: string;
  data: Record<string, unknown>;
  readAt: string | null;
  createdAt: string;
}

export class ChannelError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

let channels: Record<string, ChannelConfig> = {};
let fetchImpl: typeof fetch = (...a) => fetch(...a);

export function setChannelsConfig(next: Record<string, ChannelConfig> | undefined): void {
  channels = { inbox: { kind: "inbox" }, ...(next ?? {}) };
}

/** Test hook. */
export function setChannelsFetch(f: typeof fetch): void {
  fetchImpl = f;
}

const COLORS = { info: "#2f6feb", success: "#1a7f37", warning: "#9a6700", error: "#cf222e" };
const EMOJI = { info: "", success: "\u2705 ", warning: "\u26a0\ufe0f ", error: "\ud83d\udea8 " };
const envName = (name: string) => name.toUpperCase().replace(/[^A-Z0-9]/g, "_");

function url(name: string, c: ChannelConfig): string {
  const v = c.url ?? getPlatform().env[c.urlEnv ?? `${envName(name)}_WEBHOOK_URL`];
  if (!v) throw new ChannelError(`Channel "${name}" has no URL: set ${c.urlEnv ?? `${envName(name)}_WEBHOOK_URL`}`);
  return v;
}

async function postJson(target: string, body: unknown, headers: Record<string, string> = {}): Promise<void> {
  let res: Response;
  try {
    res = await fetchImpl(target, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  } catch (err) {
    throw new ChannelError(`Unreachable: ${(err as Error).message}`, true);
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new ChannelError(`Answered ${res.status}: ${detail}`, res.status >= 500 || res.status === 429);
  }
}

const escMd = (s: string) => s.replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, "\\$&");

async function deliver(name: string, c: ChannelConfig, m: ChannelMessage): Promise<void> {
  const level = m.level ?? "info";
  const fields = Object.entries(m.fields ?? {});
  switch (c.kind) {
    case "slack":
      return postJson(url(name, c), {
        text: `${EMOJI[level]}${m.title ? `*${m.title}*\n` : ""}${m.text}`,
        blocks: [
          ...(m.title ? [{ type: "header", text: { type: "plain_text", text: `${EMOJI[level]}${m.title}`.slice(0, 150) } }] : []),
          { type: "section", text: { type: "mrkdwn", text: m.text.slice(0, 3000) } },
          ...(fields.length ? [{ type: "section", fields: fields.slice(0, 10).map(([k, v]) => ({ type: "mrkdwn", text: `*${k}*\n${v}` })) }] : []),
          ...(m.url ? [{ type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Open" }, url: m.url }] }] : []),
        ],
      });
    case "discord":
      return postJson(url(name, c), {
        embeds: [
          {
            title: m.title?.slice(0, 256),
            description: m.text.slice(0, 4096),
            url: m.url,
            color: parseInt(COLORS[level].slice(1), 16),
            fields: fields.slice(0, 25).map(([k, v]) => ({ name: k, value: v, inline: true })),
          },
        ],
        allowed_mentions: { parse: [] },
      });
    case "teams":
      return postJson(url(name, c), {
        type: "message",
        attachments: [
          {
            contentType: "application/vnd.microsoft.card.adaptive",
            content: {
              $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
              type: "AdaptiveCard",
              version: "1.4",
              body: [
                ...(m.title ? [{ type: "TextBlock", text: m.title, weight: "Bolder", size: "Medium", wrap: true }] : []),
                { type: "TextBlock", text: m.text, wrap: true },
                ...(fields.length ? [{ type: "FactSet", facts: fields.map(([title, value]) => ({ title, value })) }] : []),
              ],
              actions: m.url ? [{ type: "Action.OpenUrl", title: "Open", url: m.url }] : [],
            },
          },
        ],
      });
    case "telegram": {
      const token = getPlatform().env[c.botTokenEnv ?? "TELEGRAM_BOT_TOKEN"];
      if (!token) throw new ChannelError(`Set ${c.botTokenEnv ?? "TELEGRAM_BOT_TOKEN"} for channel "${name}"`);
      if (!c.chatId) throw new ChannelError(`Channel "${name}" needs a chatId`);
      const lines = [
        ...(m.title ? [`*${escMd(EMOJI[level] + m.title)}*`] : []),
        escMd(m.text),
        ...fields.map(([k, v]) => `*${escMd(k)}*: ${escMd(v)}`),
        ...(m.url ? [`[Open](${m.url.replace(/[)\\]/g, "\\$&")})`] : []),
      ];
      const base = getPlatform().env.TELEGRAM_API_URL ?? "https://api.telegram.org";
      return postJson(`${base}/bot${token}/sendMessage`, { chat_id: c.chatId, text: lines.join("\n"), parse_mode: "MarkdownV2", disable_web_page_preview: true });
    }
    case "webhook": {
      const secret = getPlatform().env[c.secretEnv ?? `${envName(name)}_WEBHOOK_SECRET`];
      const body = JSON.stringify({ channel: name, ...m, level });
      const headers = secret ? await webhooks.sign(body, secret) : {};
      let res: Response;
      try {
        res = await fetchImpl(url(name, c), { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
      } catch (err) {
        throw new ChannelError(`Unreachable: ${(err as Error).message}`, true);
      }
      if (!res.ok) throw new ChannelError(`Answered ${res.status}`, res.status >= 500 || res.status === 429);
      return;
    }
    case "email": {
      const to = c.to ?? (m.to ? [m.to] : []);
      if (!to.length) throw new ChannelError(`Channel "${name}" needs recipients (to)`);
      const text = [m.text, ...fields.map(([k, v]) => `${k}: ${v}`), ...(m.url ? ["", m.url] : [])].join("\n");
      await email.send({ to, subject: m.title ?? m.text.slice(0, 80), text });
      return;
    }
    case "inbox":
      throw new ChannelError("inbox is delivered synchronously");
  }
}

interface QueuedMessage {
  channel: string;
  message: ChannelMessage;
}

/** Internal queue consumer, registered by defineServer. */
export async function deliverChannelMessage(body: QueuedMessage, attempt: number, maxRetries: number): Promise<void> {
  const c = channels[body.channel];
  if (!c) {
    log.error("message for unknown channel dropped", { channel: body.channel });
    return;
  }
  try {
    await deliver(body.channel, c, body.message);
    log.info("channel message delivered", { channel: body.channel, kind: c.kind, attempt });
  } catch (err) {
    const e = err instanceof ChannelError ? err : new ChannelError((err as Error).message, true);
    log.warn("channel delivery failed", { channel: body.channel, kind: c.kind, attempt, error: e.message });
    if (e.retryable && attempt < maxRetries) throw e;
  }
}

const toItem = (r: any): InboxItem => ({
  id: r.id,
  channel: r.channel,
  recipient: r.recipient,
  title: r.title ?? null,
  text: r.text,
  url: r.url ?? null,
  level: r.level,
  data: JSON.parse(r.data),
  readAt: r.read_at ?? null,
  createdAt: r.created_at,
});

export interface Channel {
  readonly name: string;
  /** Queues the message (inbox items are stored immediately). Returns an id. */
  send(message: ChannelMessage): Promise<string>;
}

export function channel(name: string): Channel {
  return {
    name,
    async send(message) {
      const c = channels[name];
      if (!c) throw new ChannelError(`Unknown channel "${name}". Add it to defineServer({ channels }).`);
      if (!message?.text) throw new ChannelError("A message needs text");
      if (message.url && !/^(https?:\/\/|\/)/.test(message.url)) throw new ChannelError("url must be http(s) or a path");
      if (c.kind === "inbox") {
        if (!message.to) throw new ChannelError(`Inbox channel "${name}" needs message.to (the recipient)`);
        const id = `in_${crypto.randomUUID().replace(/-/g, "")}`;
        const createdAt = new Date().toISOString();
        await db.run(sql`INSERT INTO _plinth_inbox (id, channel, recipient, title, text, url, level, data, created_at)
          VALUES (${id}, ${name}, ${message.to}, ${message.title ?? null}, ${message.text}, ${message.url ?? null},
                  ${message.level ?? "info"}, ${JSON.stringify(message.data ?? {})}, ${createdAt})`);
        const room = `inbox-${message.to}`;
        if (c.live !== false && getPlatform().realtime && isValidRoom(room)) {
          const item = toItem({ id, channel: name, recipient: message.to, title: message.title, text: message.text, url: message.url, level: message.level ?? "info", data: JSON.stringify(message.data ?? {}), created_at: createdAt });
          await realtime.publish(room, { type: "inbox", item }).catch((err) => log.warn("inbox publish failed", { error: err }));
        }
        return id;
      }
      // Fail fast on configuration mistakes instead of retrying them in the queue.
      if (["slack", "discord", "teams", "webhook"].includes(c.kind)) url(name, c);
      const id = `ch_${crypto.randomUUID().replace(/-/g, "")}`;
      await queue<QueuedMessage>(CHANNEL_QUEUE).send({ channel: name, message });
      return id;
    },
  };
}

/** The in-app inbox of one recipient. */
export function inbox(recipient: string) {
  return {
    async list(options: { unread?: boolean; limit?: number; before?: string } = {}): Promise<InboxItem[]> {
      const rows = await db.query(sql`SELECT * FROM _plinth_inbox WHERE recipient = ${recipient}
          AND (${options.unread ? 1 : 0} = 0 OR read_at IS NULL)
          AND (${options.before ?? null} IS NULL OR created_at < ${options.before ?? null})
          ORDER BY created_at DESC, id DESC LIMIT ${Math.min(options.limit ?? 50, 200)}`);
      return rows.map(toItem);
    },
    async unreadCount(): Promise<number> {
      const r = await db.first<{ n: number }>(sql`SELECT COUNT(*) AS n FROM _plinth_inbox WHERE recipient = ${recipient} AND read_at IS NULL`);
      return Number(r?.n ?? 0);
    },
    /** Marks one item, or every item when no id is given, as read. */
    async markRead(id?: string): Promise<number> {
      const now = new Date().toISOString();
      const r = id
        ? await db.run(sql`UPDATE _plinth_inbox SET read_at = ${now} WHERE recipient = ${recipient} AND id = ${id} AND read_at IS NULL`)
        : await db.run(sql`UPDATE _plinth_inbox SET read_at = ${now} WHERE recipient = ${recipient} AND read_at IS NULL`);
      return r.changes;
    },
    async delete(id: string): Promise<boolean> {
      return (await db.run(sql`DELETE FROM _plinth_inbox WHERE recipient = ${recipient} AND id = ${id}`)).changes > 0;
    },
  };
}
