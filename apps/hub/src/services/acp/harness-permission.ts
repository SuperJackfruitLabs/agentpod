/**
 * A harness permission request (ACP `session/request_permission`) as a decision bound to its
 * subject: charter → "Strict decisions and harness permissions bind their subject" §5.
 *
 * The pure, surface-free half, shared by the two places a request leaves the hub: a station room
 * (permission.v2, `matrix-as/harness-permission.ts`) and a board (the bridge's elicitation post,
 * `bridge/coalesce.ts`). Both must agree on what each option means, on the digest, and on what the
 * person is shown — so it is defined once, here, where the request comes from.
 */

import { createHash } from "node:crypto";

export const HARNESS_PERMISSION_SCHEMA = "harness-permission/v1";

/** How long a person has to answer: the existing board-dispatch bound (charter §5). */
export const PERMISSION_TTL_MS = 30 * 60_000;

export type PermissionMeaning = "approve" | "reject" | "choose";
export type PermissionScope = "once" | "always";

/** ACP's option kinds, and what each means (charter §5). Anything else is a neutral choice. */
const KIND_MEANINGS: Record<string, { meaning: PermissionMeaning; scope: PermissionScope }> = {
  allow_once: { meaning: "approve", scope: "once" },
  allow_always: { meaning: "approve", scope: "always" },
  reject_once: { meaning: "reject", scope: "once" },
  reject_always: { meaning: "reject", scope: "always" },
};

/** What an ACP option kind means, and how far it reaches; a neutral choice for any other kind. */
export function permissionKindMeaning(kind: unknown): { meaning: PermissionMeaning; scope?: PermissionScope } {
  return (typeof kind === "string" ? KIND_MEANINGS[kind] : undefined) ?? { meaning: "choose" };
}

/** Recursively sorted-key JSON, no whitespace; array order kept. The digest's encoding. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    return `{${entries
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * The digest of a request: sha256 hex of the canonical `{session_id, request_seq, tool_call,
 * options}`, over the FULL ACP data — not the preview. Two requests that differ in anything the
 * harness sent have different digests, so an answer can be bound to exactly what was asked.
 */
export function permissionDigest(sessionId: string, requestSeq: number, toolCall: unknown, options: unknown): string {
  const canonical = canonicalJson({ session_id: sessionId, request_seq: requestSeq, tool_call: toolCall ?? null, options: options ?? [] });
  return createHash("sha256").update(canonical).digest("hex");
}

/** The request id an answer is addressed to, and the subject's id. */
export const permissionRequestId = (sessionId: string, requestSeq: number): string => `${sessionId}:${requestSeq}`;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A command, from ACP's `rawInput`: a string, or an argv joined by spaces. */
function commandOf(rawInput: Record<string, unknown>): string | null {
  const c = rawInput.command;
  if (typeof c === "string") return c;
  if (Array.isArray(c) && c.every((part) => typeof part === "string")) return c.join(" ");
  return null;
}

export type PermissionPreviewBlock =
  | { type: "text"; label?: string; text: string }
  | { type: "field"; label: string; value: string }
  | { type: "link"; label: string; url: string };

/** The contract's bound on a field's value and on any label (`$defs/previewBlock`). */
const FIELD_MAX = 200;

/** The longest address SuperMessage draws as a link (`custom_events::safe_url`). */
const LINK_MAX = 2048;

/**
 * A written host SuperMessage draws: letters, digits, dots and hyphens, or an IPv6 literal. WHATWG
 * keeps far more in a host (`a.example,evil.example`, `a_b.example`, `a{b}.example` parse as one),
 * and a link SuperMessage refuses would leave the preview incomplete.
 */
const PLAIN_HOST = /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])$/;

/**
 * The host a URL's raw authority names: its optional `:port` stripped, an IPv6 literal kept with
 * its brackets. Null when what follows the host is not a port.
 */
function rawHost(authority: string): string | null {
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end === -1) return null;
    return /^(:\d*)?$/.test(authority.slice(end + 1)) ? authority.slice(0, end + 1) : null;
  }
  const colon = authority.lastIndexOf(":");
  if (colon === -1) return authority;
  return /^\d*$/.test(authority.slice(colon + 1)) ? authority.slice(0, colon) : null;
}

/**
 * Is this an address that every consumer draws as a link exactly as sent, and whose host is plainly
 * the host it goes to? The same rule as SuperMessage's `safe_url` (supermessage#216), within what
 * treaty's schema carries (`^https?://[^\s<>]+$`): a lower-case `https://` URL of printable ASCII
 * without space, `<`, `>` or `\`, at most 2048 characters, whose raw authority is non-empty, has no
 * `@` (userinfo: `https://docs.example@evil.example/` goes to `evil.example`), and — port stripped,
 * lower-cased — is only letters, digits, dots and hyphens (or an IPv6 literal) and IS the host the
 * WHATWG parser reads. That refuses a host
 * that is percent-encoded (`%65vil.example`), IPv4 shorthand (`2130706433`, `0x7f.1`) or otherwise
 * not what it looks like. The path, query and fragment may hold anything else printable: the link's
 * label is the whole address (see `addressBlock`). Anything refused is shown verbatim as text.
 */
export function isDrawableLink(url: string): boolean {
  const scheme = "https://";
  if (url.length > LINK_MAX || !/^https:\/\/[\x21-\x7e]+$/.test(url) || /[<>\\]/.test(url)) return false;
  const authority = url.slice(scheme.length).split(/[/?#]/, 1)[0] ?? "";
  if (authority === "" || authority.includes("@")) return false;
  const host = rawHost(authority)?.toLowerCase() ?? "";
  if (!PLAIN_HOST.test(host)) return false;
  try {
    return new URL(url).hostname === host;
  } catch {
    return false;
  }
}

/** A labelled value: a field when it fits one, else text, so it is shown whole rather than cut. */
const valueBlock = (label: string, value: string): PermissionPreviewBlock =>
  value.length <= FIELD_MAX ? { type: "field", label, value } : { type: "text", label, text: value };

/**
 * An address. A link only when its label can be the address itself: shipped SuperMessage iOS and
 * Android builds draw a link as its label alone (later builds also show the URL, supermessage#216),
 * so any other label would let a title stand in for where the link goes. An address that is not a
 * drawable link, or too long to be a label (200), is shown verbatim instead.
 */
const addressBlock = (uri: string): PermissionPreviewBlock =>
  uri.length <= FIELD_MAX && isDrawableLink(uri) ? { type: "link", label: uri, url: uri } : valueBlock("Address", uri);

const nonEmpty = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** An ACP content block that only the card shows: a resource link, or an embedded resource. */
const isAttachment = (c: unknown): boolean => isRecord(c) && (c.type === "resource_link" || c.type === "resource");

/**
 * Does this tool call carry an attachment (a resource link or an embedded resource)? The prose a
 * room reads names only the tool and the options, so what an attachment holds is seen on the card
 * alone — and a typed reply, which answers the prose, may reject such a request but not allow it.
 */
export function carriesAttachments(toolCall: unknown): boolean {
  const content = isRecord(toolCall) && Array.isArray(toolCall.content) ? toolCall.content : [];
  return content.some((item) => isRecord(item) && item.type === "content" && isAttachment(item.content));
}

/**
 * An ACP content block (`ToolCallContent` `{type:"content"}`'s `content`) as preview blocks, or
 * null when it cannot be shown verbatim at permission time: an image, audio, a binary resource, a
 * kind this does not know, or one missing what ACP requires. Labels are fixed words; every value
 * the agent sent is a field or text value, so no label is ever too long to carry.
 */
function contentBlockPreview(c: Record<string, unknown>): PermissionPreviewBlock[] | null {
  if (c.type === "text" && typeof c.text === "string") return [{ type: "text", label: "Detail", text: c.text }];
  if (c.type === "resource_link" && typeof c.uri === "string" && typeof c.name === "string") {
    // How an agent attaches an artifact or any other reference: where it points first, then all
    // it says about it.
    const blocks: PermissionPreviewBlock[] = [addressBlock(c.uri)];
    const title = nonEmpty(c.title);
    if (title !== null && title !== c.name) blocks.push(valueBlock("Title", title));
    blocks.push(valueBlock("Name", c.name));
    const description = nonEmpty(c.description);
    if (description !== null) blocks.push({ type: "text", label: "Description", text: description });
    const mimeType = nonEmpty(c.mimeType);
    if (mimeType !== null) blocks.push(valueBlock("Type", mimeType));
    if (typeof c.size === "number" && Number.isFinite(c.size)) blocks.push(valueBlock("Size", `${c.size} bytes`));
    return blocks;
  }
  if (c.type === "resource" && isRecord(c.resource) && typeof c.resource.uri === "string" && typeof c.resource.text === "string") {
    // Marked as a resource, so a file's contents attached for reference cannot pass for a diff.
    const blocks: PermissionPreviewBlock[] = [valueBlock("Resource", c.resource.uri), { type: "text", label: "Resource text", text: c.resource.text }];
    const mimeType = nonEmpty(c.resource.mimeType);
    if (mimeType !== null) blocks.push(valueBlock("Type", mimeType));
    return blocks;
  }
  return null;
}

/** " (before)": a diff's replaced text is labelled `<path> (before)` when that fits a label. */
const BEFORE = " (before)";

/**
 * One ACP `ToolCallContent` item (`content | diff | terminal` in the pinned
 * `@agentclientprotocol/sdk`) as preview blocks, or null when it cannot be shown.
 */
function toolCallContentPreview(item: unknown): PermissionPreviewBlock[] | null {
  if (!isRecord(item)) return null;
  if (item.type === "diff" && typeof item.path === "string" && typeof item.newText === "string") {
    // The new text first, so a bounded surface keeps what will be written; then what it replaces.
    // A path too long for a label is shown whole on its own, under fixed labels.
    const fits = item.path.length <= FIELD_MAX;
    const blocks: PermissionPreviewBlock[] = fits
      ? [{ type: "text", label: item.path, text: item.newText }]
      : [{ type: "text", label: "File", text: item.path }, { type: "text", label: "After", text: item.newText }];
    if (typeof item.oldText === "string") {
      const label = item.path.length + BEFORE.length <= FIELD_MAX ? `${item.path}${BEFORE}` : "Before";
      blocks.push({ type: "text", label, text: item.oldText });
    }
    return blocks;
  }
  if (item.type === "content" && isRecord(item.content)) return contentBlockPreview(item.content);
  // A terminal's output does not exist yet when permission is asked, and a kind this does not know
  // cannot be shown as sent; nothing is invented for either.
  return null;
}

/**
 * The preview blocks a person must see before approving (charter §5): the tool's title and kind,
 * its command or raw input, every content item ACP lets a harness attach that can be shown
 * verbatim — each diff's new and replaced text, text, a resource link (a plain `https` address
 * as a link labelled with itself, any other address as text), a text resource — and the locations
 * it touches. `drawn` is false when the tool call carries something this cannot show (a terminal, an
 * image, audio, a binary resource, a kind it does not know): the preview is then incomplete
 * however short it is. A value too long for a field is shown whole as text. Unbounded otherwise:
 * each surface bounds it for its own wire, and anything it cuts makes the preview incomplete.
 */
export function permissionPreview(toolCall: unknown): { blocks: PermissionPreviewBlock[]; drawn: boolean } {
  const tc = isRecord(toolCall) ? toolCall : {};
  const blocks: PermissionPreviewBlock[] = [];
  let drawn = true;
  blocks.push(valueBlock("Tool", typeof tc.title === "string" && tc.title !== "" ? tc.title : "an action"));
  if (typeof tc.kind === "string" && tc.kind !== "") blocks.push(valueBlock("Kind", tc.kind));
  if (tc.rawInput !== undefined && tc.rawInput !== null) {
    const command = isRecord(tc.rawInput) ? commandOf(tc.rawInput) : null;
    blocks.push(
      command !== null
        ? { type: "text", label: "Command", text: command }
        : { type: "text", label: "Input", text: JSON.stringify(tc.rawInput, null, 2) },
    );
  }
  for (const item of Array.isArray(tc.content) ? tc.content : []) {
    const shown = toolCallContentPreview(item);
    if (shown === null) drawn = false;
    else blocks.push(...shown);
  }
  for (const loc of Array.isArray(tc.locations) ? tc.locations : []) {
    if (!isRecord(loc) || typeof loc.path !== "string") {
      drawn = false;
      continue;
    }
    const line = typeof loc.line === "number" ? `:${loc.line}` : "";
    blocks.push(valueBlock("Location", `${loc.path}${line}`));
  }
  return { blocks, drawn };
}

/** A `harness-permission/v1` subject in the charter's snake_case spelling, before any surface bounds it. */
export interface HarnessPermissionSubject {
  schema: typeof HARNESS_PERMISSION_SCHEMA;
  id: string;
  digest: string;
  revision: 1;
  expires_at: string;
  preview: PermissionPreviewBlock[];
  preview_complete: boolean;
}

/**
 * The subject of a request off a session event. The digest is over the data as it crossed the
 * wire: a JSON round trip drops what JSON cannot carry, so the same request digests the same
 * wherever it is recomputed. `askedAt` starts the 30-minute expiry.
 */
export function harnessPermissionSubject(
  sessionId: string,
  requestSeq: number,
  payload: unknown,
  askedAt: Date,
): { subject: HarnessPermissionSubject; toolCall: unknown; options: unknown } {
  const p = isRecord(payload) ? payload : {};
  const toolCall: unknown = p.toolCall === undefined ? null : JSON.parse(JSON.stringify(p.toolCall));
  const options: unknown = p.options === undefined ? [] : JSON.parse(JSON.stringify(p.options));
  const preview = permissionPreview(toolCall);
  return {
    toolCall,
    options,
    subject: {
      schema: HARNESS_PERMISSION_SCHEMA,
      id: permissionRequestId(sessionId, requestSeq),
      digest: permissionDigest(sessionId, requestSeq, toolCall, options),
      revision: 1,
      expires_at: new Date(askedAt.getTime() + PERMISSION_TTL_MS).toISOString(),
      preview: preview.blocks,
      preview_complete: preview.drawn,
    },
  };
}

/** When a request was made: the event's own time, or now when it carries none readable. */
export function requestedAt(createdAt: unknown): Date {
  const at = typeof createdAt === "string" ? Date.parse(createdAt) : Number.NaN;
  return Number.isNaN(at) ? new Date() : new Date(at);
}

