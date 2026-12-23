// Tool definitions shared by the MCP endpoint and the REST API, and the code that turns
// phone replies into text/images an AI model can read.

import { clampNumber, clip } from "./util";

type Json = Record<string, unknown>;

export interface ContentBlock {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface ToolOutput {
  content: ContentBlock[];
  isError?: boolean;
  /** Raw data for the REST API. */
  raw?: unknown;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Json & { type: "object" };
  annotations: Json;
}

// ---------------------------------------------------------------------------
// Phone protocol types (what the Android app sends back)
// ---------------------------------------------------------------------------

export interface ScreenElement {
  i: number;
  /** kind: btn | in | chk | sw | radio | img | item | scroll | text */
  k: string;
  t?: string;
  h?: string;
  x: number;
  y: number;
  w?: number;
  hh?: number;
  /** flags: F focused, C checked, S selected, D disabled, P password, L long-press only */
  f?: string;
}

export interface ScreenData {
  app?: { pkg?: string; label?: string };
  w: number;
  h: number;
  kb?: boolean;
  els?: ScreenElement[];
  more?: number;
  shot?: string;
  shotErr?: string;
  note?: string;
}

export interface ApprovalInfo {
  id: string;
  category: string;
  reason: string;
  title?: string;
}

export interface PhoneResult {
  ok: boolean;
  code?: string;
  error?: string;
  data?: Json;
  approval?: ApprovalInfo;
  deviceId?: string;
  deviceName?: string;
}

export interface PhoneSummary {
  id: string;
  name: string;
  online: boolean;
  last_seen: string;
  paused: boolean;
  model?: string;
  app?: string | null;
  battery?: number | null;
  charging?: boolean | null;
}

export interface OwnerRequestView {
  id: string;
  kind: "action" | "question";
  status: string;
  title: string;
  detail?: string;
  answer?: string;
  result?: string;
  created: number;
  expires: number;
}

export interface ToolBackend {
  phone(action: string, args: Json, targetPhone?: string, timeoutMs?: number): Promise<PhoneResult>;
  listPhones(): PhoneSummary[];
  askOwner(question: string, options: string[], targetPhone?: string): Promise<OwnerRequestView>;
  waitForOwner(id: string, timeoutMs: number): Promise<OwnerRequestView | null>;
  serverStatus(targetPhone?: string): Json;
}

// ---------------------------------------------------------------------------
// Tool catalogue
// ---------------------------------------------------------------------------

const elementProp = {
  type: "integer",
  minimum: 1,
  description: "Element number from the most recent element list (phone_screen or the previous action's result).",
};

const phoneProp = {
  type: "string",
  maxLength: 80,
  description:
    "Target phone name or id when multiple phones are connected to the account (see phone_list). Omit for a single phone or a phone-specific token.",
};

export const TOOLS: ToolDef[] = [
  {
    name: "phone_list",
    title: "List connected phones",
    description:
      "List the Android phones available to this token with their names, ids, online status, battery and current app. Use the phone's name in the `phone` argument of other tools when multiple phones are connected.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "phone_status",
    title: "Phone status",
    description:
      "Check the Android phone: online/offline, foreground app, battery/charging, screen state, and whether the owner paused AI control. Use it when another tool reports the phone is offline or paused.",
    inputSchema: { type: "object", properties: { phone: phoneProp }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "phone_screen",
    title: "Look at the screen",
    description:
      "See the phone's current screen: a numbered list of on-screen elements (buttons, inputs, text, scroll areas) with center coordinates, plus a screenshot unless screenshot=false. Call this before acting. Coordinates are screenshot pixels.",
    inputSchema: {
      type: "object",
      properties: {
        screenshot: { type: "boolean", default: true, description: "Include a JPEG screenshot (default true)." },
        phone: phoneProp,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "phone_tap",
    title: "Tap",
    description:
      "Tap (or long-press) on the phone. Prefer `element`; use x/y (screenshot pixels) only for targets without a number. Taps on payment/checkout buttons, identity-verification steps, finance apps and account deletion wait for the owner's approval: if the result says APPROVAL REQUIRED, tell the user and call wait_for_owner. Returns the updated element list.",
    inputSchema: {
      type: "object",
      properties: {
        element: elementProp,
        x: { type: "number", description: "X in screenshot pixels (when no element number fits)." },
        y: { type: "number", description: "Y in screenshot pixels." },
        long_press: { type: "boolean", default: false, description: "Long-press instead of tap." },
        phone: phoneProp,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "phone_type",
    title: "Type text",
    description:
      "Type text into an input field. With `element`, that field is focused first; otherwise the focused field is used. Replaces the field's text unless append=true. submit=true presses the keyboard's enter/search key afterwards. The AI can never type passwords: ask the owner to enter those on the approval page.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", maxLength: 2000, description: "Text to type." },
        element: elementProp,
        append: { type: "boolean", default: false, description: "Add to the existing text instead of replacing it." },
        submit: { type: "boolean", default: false, description: "Press enter/search after typing." },
        phone: phoneProp,
      },
      required: ["text"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "phone_scroll",
    title: "Scroll",
    description:
      "Scroll the screen, or one scrollable element, to reveal more content. direction=down shows content further down the page. Returns the updated element list.",
    inputSchema: {
      type: "object",
      properties: {
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        element: { ...elementProp, description: "Optional scroll area element number." },
        phone: phoneProp,
      },
      required: ["direction"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "phone_swipe",
    title: "Swipe",
    description:
      "Raw swipe gesture from (x1,y1) to (x2,y2) in screenshot pixels, e.g. swiping up from bottom to top on a lock screen to dismiss/reveal the unlock screen, carousels, sliders, pull-to-refresh. For ordinary scrolling use phone_scroll.",
    inputSchema: {
      type: "object",
      properties: {
        x1: { type: "number" },
        y1: { type: "number" },
        x2: { type: "number" },
        y2: { type: "number" },
        duration_ms: { type: "integer", minimum: 50, maximum: 3000, default: 350 },
        phone: phoneProp,
      },
      required: ["x1", "y1", "x2", "y2"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "phone_key",
    title: "Press a system key",
    description:
      "Press a system key: back, home, recents (app switcher), notifications (open the notification shade), enter (keyboard enter/search on the focused field).",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", enum: ["back", "home", "recents", "notifications", "enter"] },
        phone: phoneProp,
      },
      required: ["key"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "phone_open",
    title: "Open an app or link",
    description:
      "Open an installed app by name or package (e.g. '쿠팡', 'com.coupang.mobile'), or open a URL / deep link (https://…). Give exactly one of app or url. Returns the screen after opening.",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string", maxLength: 200, description: "App name or package name." },
        url: { type: "string", maxLength: 2000, description: "https:// URL or app deep link." },
        phone: phoneProp,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "phone_list_apps",
    title: "List installed apps",
    description: "List launchable apps on the phone (label and package). `query` filters by name.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 100 },
        phone: phoneProp,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "phone_wait",
    title: "Wait for the screen",
    description:
      "Wait for loading or animations (0.5–10 s, default 2), then return the updated element list (and a screenshot if screenshot=true).",
    inputSchema: {
      type: "object",
      properties: {
        seconds: { type: "number", minimum: 0.5, maximum: 10, default: 2 },
        screenshot: { type: "boolean", default: false },
        phone: phoneProp,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "ask_owner",
    title: "Ask the owner",
    description:
      "Send a question or notice to the phone's owner (push notification on their own phone). Use it for decisions only they can make (which option, address, go ahead?) or info sent to their phone such as a verification code. Returns a request id: then call wait_for_owner.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", maxLength: 500 },
        options: {
          type: "array",
          items: { type: "string", maxLength: 60 },
          maxItems: 6,
          description: "Optional quick-reply choices.",
        },
        phone: phoneProp,
      },
      required: ["question"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "wait_for_owner",
    title: "Wait for the owner",
    description:
      "Wait up to timeout_seconds (max 25) for the owner to answer an approval request or question. Status is one of: pending, approved (running), done (approved action finished, see result), denied, failed, answered (see answer), expired. If still pending, tell the user you're waiting for the owner and call again.",
    inputSchema: {
      type: "object",
      properties: {
        request_id: { type: "string", maxLength: 40 },
        timeout_seconds: { type: "number", minimum: 0, maximum: 25, default: 20 },
      },
      required: ["request_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const KIND_NAMES: Record<string, string> = {
  btn: "button",
  in: "input",
  chk: "checkbox",
  sw: "switch",
  radio: "radio",
  img: "image-button",
  item: "item",
  scroll: "scroll-area",
  text: "text",
};

const FLAG_NAMES: Record<string, string> = {
  F: "focused",
  C: "checked",
  S: "selected",
  D: "disabled",
  P: "password",
  L: "long-press",
};

function q(s: string): string {
  return JSON.stringify(clip(s, 120));
}

export function formatElement(e: ScreenElement): string {
  const kind = KIND_NAMES[e.k] ?? e.k;
  let line = `[${e.i}] ${kind}`;
  if (e.k === "in") {
    if (e.t) line += ` ${q(e.t)}`;
    else line += " (empty)";
    if (e.h) line += ` hint=${q(e.h)}`;
  } else if (e.t) {
    line += ` ${q(e.t)}`;
  }
  line += ` @(${Math.round(e.x)},${Math.round(e.y)})`;
  if (e.k === "scroll" && e.w && e.hh) line += ` ${Math.round(e.w)}x${Math.round(e.hh)}`;
  const flags = (e.f ?? "")
    .split("")
    .map((c) => FLAG_NAMES[c])
    .filter(Boolean);
  if (e.k === "chk" || e.k === "sw" || e.k === "radio") {
    if (!flags.includes("checked")) flags.push("unchecked");
  }
  if (flags.length) line += " " + flags.join(" ");
  return line;
}

export function formatScreen(s: ScreenData | undefined): string {
  if (!s || typeof s !== "object") return "(no screen data)";
  const lines: string[] = [];
  const app = s.app?.label || s.app?.pkg ? `${s.app?.label ?? ""}${s.app?.pkg ? ` (${s.app.pkg})` : ""}`.trim() : "unknown";
  lines.push(`App: ${app}`);
  lines.push(`Screen: ${s.w}x${s.h} (coordinates use this space)${s.kb ? " · keyboard open" : ""}`);
  if (s.note) lines.push(`Note: ${s.note}`);
  const els = Array.isArray(s.els) ? s.els : [];
  if (!els.length) lines.push("(no readable elements — use the screenshot)");
  for (const e of els) lines.push(formatElement(e));
  if (s.more && s.more > 0) lines.push(`(+${s.more} more elements not listed — scroll or look at the screenshot)`);
  if (s.shotErr) lines.push(`Screenshot unavailable: ${s.shotErr}`);
  return lines.join("\n");
}

function screenshotBlock(s: ScreenData | undefined): ContentBlock[] {
  if (s?.shot && typeof s.shot === "string") return [{ type: "image", data: s.shot, mimeType: "image/jpeg" }];
  return [];
}

function text(t: string, isError = false, raw?: unknown): ToolOutput {
  return { content: [{ type: "text", text: t }], isError, raw };
}

const CATEGORY_KO: Record<string, string> = {
  payment: "payment/checkout",
  identity: "identity verification",
  sensitive_app: "finance/auth app",
  destructive: "account deletion/cancellation",
  custom: "owner's custom rule",
};

function phoneFailure(r: PhoneResult): ToolOutput {
  if (r.code === "APPROVAL_REQUIRED" && r.approval) {
    const a = r.approval;
    const cat = CATEGORY_KO[a.category] ?? a.category;
    const shot = r.data?.screen as ScreenData | undefined;
    const phoneLine = r.deviceName ? `Phone: ${r.deviceName}\n` : "";
    return {
      content: [
        {
          type: "text",
          text:
            `⏸ APPROVAL REQUIRED — request_id: ${a.id}\n` +
            phoneLine +
            `Reason: ${cat} — ${clip(a.reason, 300)}\n` +
            `The owner was notified on their own phone. The action runs automatically once they approve. ` +
            `Tell the user in one line that the owner needs to approve, then call wait_for_owner {"request_id":"${a.id}"}. ` +
            `Until then only look (phone_screen, phone_wait): any other action on the phone cancels this request.`,
        },
      ],
      isError: false,
      raw: {
        status: "approval_required",
        deviceId: r.deviceId,
        deviceName: r.deviceName,
        approval: a,
        screen: shot ? { ...shot, shot: undefined } : undefined,
      },
    };
  }
  const prefix: Record<string, string> = {
    BLOCKED: "🚫 BLOCKED",
    OFFLINE: "📴 PHONE OFFLINE",
    PAUSED: "⏯ PAUSED BY OWNER",
    TIMEOUT: "⌛ TIMEOUT",
    LOCKED: "🔒 SCREEN LOCKED",
    NO_ACCESSIBILITY: "⚠️ AGENT NOT READY",
    PHONE_REQUIRED: "📱 PHONE SELECTION REQUIRED",
    PHONE_NOT_FOUND: "📱 PHONE NOT FOUND",
  };
  const head = prefix[r.code ?? ""] ?? `ERROR${r.code ? ` (${r.code})` : ""}`;
  return text(`${head}: ${r.error ?? "unknown error"}`, true, {
    status: "error",
    code: r.code,
    error: r.error,
    deviceId: r.deviceId,
    deviceName: r.deviceName,
  });
}

function phoneTag(r: PhoneResult): string {
  return r.deviceName ? `Phone: ${r.deviceName}${r.deviceId ? ` (${r.deviceId})` : ""}\n` : "";
}

function actionOutput(r: PhoneResult): ToolOutput {
  if (!r.ok) return phoneFailure(r);
  const data = r.data ?? {};
  const msg = typeof data.message === "string" ? data.message : "Done.";
  const screen = data.screen as ScreenData | undefined;
  const head = phoneTag(r);
  const parts: ContentBlock[] = [{ type: "text", text: screen ? `${head}${msg}\n\n${formatScreen(screen)}` : `${head}${msg}` }];
  parts.push(...screenshotBlock(screen));
  return {
    content: parts,
    raw: { status: "ok", deviceId: r.deviceId, deviceName: r.deviceName, message: msg, screen: stripShot(screen) },
  };
}

function stripShot(s: ScreenData | undefined): ScreenData | undefined {
  if (!s) return s;
  const { shot: _shot, ...rest } = s;
  return rest as ScreenData;
}

function describeRequest(v: OwnerRequestView): string {
  const lines = [`request_id: ${v.id}`, `status: ${v.status}`, `about: ${clip(v.title, 200)}`];
  if (v.answer) lines.push(`answer: ${clip(v.answer, 1000)}`);
  if (v.result) lines.push(`result: ${clip(v.result, 1000)}`);
  if (v.status === "pending") {
    lines.push("The owner hasn't responded yet. Tell the user you're waiting for the owner, then call wait_for_owner again.");
  } else if (v.status === "denied") {
    lines.push("The owner declined. Do not retry this action; ask the user what to do instead.");
  } else if (v.status === "expired") {
    lines.push("Nobody answered in time. Ask the user how to proceed.");
  } else if (v.status === "done") {
    lines.push("The approved action was performed. Call phone_screen to see the result.");
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

function optInt(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return Math.round(v);
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Math.round(Number(v));
  return undefined;
}

function optNum(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

function optStr(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s ? s : undefined;
}

export async function runTool(name: string, args: Json, backend: ToolBackend): Promise<ToolOutput> {
  const targetPhone = optStr(args.phone);
  switch (name) {
    case "phone_list": {
      const phones = backend.listPhones();
      if (!phones.length) {
        return text("No phones paired yet. Ask the owner to pair a phone from the Mano console.", false, { phones: [] });
      }
      const lines = phones.map((p) => {
        const state = p.online ? "online" : `offline (${p.last_seen})`;
        const bat = typeof p.battery === "number" ? ` · battery ${p.battery}%${p.charging ? " ⚡" : ""}` : "";
        const app = p.app ? ` · app ${p.app}` : "";
        const paused = p.paused ? " · PAUSED" : "";
        return `- ${p.name} (id: ${p.id}) — ${state}${bat}${app}${paused}`;
      });
      const hint = phones.length > 1 ? '\nPass phone="<name>" (or id) to target a specific phone.' : "";
      return text(`${phones.length} phone${phones.length === 1 ? "" : "s"}:\n${lines.join("\n")}${hint}`, false, { phones });
    }

    case "phone_status": {
      const server = backend.serverStatus(targetPhone);
      const r = await backend.phone("status", {}, targetPhone, 8000);
      const lines = [`server: ${JSON.stringify(server)}`];
      if (r.deviceName) lines.push(`target: ${r.deviceName}${r.deviceId ? ` (${r.deviceId})` : ""}`);
      if (r.ok) lines.push(`phone: ${JSON.stringify(r.data ?? {})}`);
      else lines.push(`phone: ${r.code ?? "error"} — ${r.error ?? ""}`);
      return text(lines.join("\n"), false, {
        server,
        deviceId: r.deviceId,
        deviceName: r.deviceName,
        phone: r.ok ? r.data : { code: r.code, error: r.error },
      });
    }

    case "phone_screen": {
      const screenshot = args.screenshot !== false;
      const r = await backend.phone("screen", { screenshot }, targetPhone);
      if (!r.ok) return phoneFailure(r);
      const s = r.data as unknown as ScreenData;
      return {
        content: [{ type: "text", text: `${phoneTag(r)}${formatScreen(s)}` }, ...screenshotBlock(s)],
        raw: {
          status: "ok",
          deviceId: r.deviceId,
          deviceName: r.deviceName,
          screen: stripShot(s),
          image: s?.shot ? { mimeType: "image/jpeg", data: s.shot } : undefined,
        },
      };
    }

    case "phone_tap": {
      const element = optInt(args.element);
      const x = optNum(args.x);
      const y = optNum(args.y);
      if (element === undefined && (x === undefined || y === undefined)) {
        return text("Give `element` (from the latest element list) or both `x` and `y`.", true);
      }
      return actionOutput(await backend.phone("tap", { element, x, y, long: args.long_press === true }, targetPhone));
    }

    case "phone_type": {
      if (typeof args.text !== "string") return text("`text` is required.", true);
      return actionOutput(
        await backend.phone(
          "type",
          {
            text: args.text.slice(0, 2000),
            element: optInt(args.element),
            append: args.append === true,
            submit: args.submit === true,
          },
          targetPhone,
        ),
      );
    }

    case "phone_scroll": {
      const direction = String(args.direction ?? "");
      if (!["up", "down", "left", "right"].includes(direction)) {
        return text("`direction` must be one of up, down, left, right.", true);
      }
      return actionOutput(await backend.phone("scroll", { direction, element: optInt(args.element) }, targetPhone));
    }

    case "phone_swipe": {
      const coords = [args.x1, args.y1, args.x2, args.y2].map(optNum);
      if (coords.some((c) => c === undefined)) return text("x1, y1, x2, y2 are required numbers.", true);
      const [x1, y1, x2, y2] = coords as number[];
      return actionOutput(
        await backend.phone("swipe", { x1, y1, x2, y2, duration: clampNumber(args.duration_ms, 50, 3000, 350) }, targetPhone),
      );
    }

    case "phone_key": {
      const key = String(args.key ?? "");
      if (!["back", "home", "recents", "notifications", "enter"].includes(key)) {
        return text("`key` must be one of back, home, recents, notifications, enter.", true);
      }
      return actionOutput(await backend.phone("key", { key }, targetPhone));
    }

    case "phone_open": {
      const app = typeof args.app === "string" ? args.app.trim() : "";
      const url = typeof args.url === "string" ? args.url.trim() : "";
      if (!!app === !!url) return text("Give exactly one of `app` or `url`.", true);
      return actionOutput(await backend.phone("open", app ? { app } : { url }, targetPhone, 25000));
    }

    case "phone_list_apps": {
      const r = await backend.phone("apps", { query: typeof args.query === "string" ? args.query : "" }, targetPhone);
      if (!r.ok) return phoneFailure(r);
      const apps = (Array.isArray(r.data?.apps) ? r.data?.apps : []) as { label?: string; pkg?: string }[];
      const lines = apps.map((a) => `${clip(a.label ?? "", 60)} — ${clip(a.pkg ?? "", 120)}`);
      const head = phoneTag(r);
      return text(lines.length ? `${head}${lines.length} apps:\n${lines.join("\n")}` : `${head}No matching apps.`, false, {
        deviceId: r.deviceId,
        deviceName: r.deviceName,
        apps,
      });
    }

    case "phone_wait": {
      const seconds = clampNumber(args.seconds, 0.5, 10, 2);
      const r = await backend.phone("wait", { ms: Math.round(seconds * 1000), screenshot: args.screenshot === true }, targetPhone, 25000);
      if (!r.ok) return phoneFailure(r);
      const s = r.data as unknown as ScreenData;
      return {
        content: [{ type: "text", text: `${phoneTag(r)}${formatScreen(s)}` }, ...screenshotBlock(s)],
        raw: {
          status: "ok",
          deviceId: r.deviceId,
          deviceName: r.deviceName,
          screen: stripShot(s),
          image: s?.shot ? { mimeType: "image/jpeg", data: s.shot } : undefined,
        },
      };
    }

    case "ask_owner": {
      const question = typeof args.question === "string" ? args.question.trim() : "";
      if (!question) return text("`question` is required.", true);
      const options = Array.isArray(args.options)
        ? args.options.filter((o): o is string => typeof o === "string" && o.trim() !== "").slice(0, 6).map((o) => clip(o.trim(), 60))
        : [];
      const v = await backend.askOwner(clip(question, 500), options, targetPhone);
      return text(
        `Sent to the owner. request_id: ${v.id}\nCall wait_for_owner {"request_id":"${v.id}"} to get the answer.`,
        false,
        v,
      );
    }

    case "wait_for_owner": {
      const id = typeof args.request_id === "string" ? args.request_id.trim() : "";
      if (!id) return text("`request_id` is required.", true);
      const timeoutMs = Math.round(clampNumber(args.timeout_seconds, 0, 25, 20) * 1000);
      const v = await backend.waitForOwner(id, timeoutMs);
      if (!v) return text(`No request with id ${id}.`, true);
      return text(describeRequest(v), false, v);
    }

    default:
      return text(`Unknown tool: ${name}`, true);
  }
}
