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

/**
 * The longest address drawn as a link. The contract allows 4000, but SuperMessage draws a link of
 * at most 2048 characters (`custom_events::safe_url`) and calls a preview holding a longer one
 * incomplete, which withholds approval. A longer address is shown as text instead: whole, and not
 * clickable.
 */
const LINK_MAX = 2048;

/**
 * Can every consumer draw this as a link, exactly as sent? An absolute `https://` address with a
 * host, printable ASCII without space, `<` or `>`, within `LINK_MAX`. Anything else (`http:`,
 * `file:`, a custom scheme, a bidi override, an internationalised host not punycoded) would be
 * refused as a link and is shown verbatim as text instead, never rewritten.
 */
export function isDrawableLink(url: string): boolean {
  if (url.length > LINK_MAX || !/^https:\/\/[\x21-\x7e]+$/.test(url) || /[<>]/.test(url)) return false;
  try {
    return new URL(url).hostname !== "";
  } catch {
    return false;
  }
}

/** A labelled value: a field when it fits one, else text, so it is shown whole rather than cut. */
const valueBlock = (label: string, value: string): PermissionPreviewBlock =>
  value.length <= FIELD_MAX ? { type: "field", label, value } : { type: "text", label, text: value };

/** An address: a link when every consumer can draw it, else the address verbatim. */
const uriBlock = (label: string, uri: string): PermissionPreviewBlock =>
  isDrawableLink(uri) ? { type: "link", label, url: uri } : valueBlock(label, uri);

const nonEmpty = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/**
 * An ACP content block (`ToolCallContent` `{type:"content"}`'s `content`) as preview blocks, or
 * null when it cannot be shown verbatim at permission time: an image, audio, a binary resource, a
 * kind this does not know, or one missing what ACP requires.
 */
function contentBlockPreview(c: Record<string, unknown>): PermissionPreviewBlock[] | null {
  if (c.type === "text" && typeof c.text === "string") return [{ type: "text", label: "Detail", text: c.text }];
  if (c.type === "resource_link" && typeof c.uri === "string" && typeof c.name === "string") {
    // How an agent attaches an artifact or any other reference: where it points, and all it says
    // about it.
    const title = nonEmpty(c.title);
    const name = nonEmpty(c.name);
    const blocks: PermissionPreviewBlock[] = [uriBlock(title ?? name ?? "Link", c.uri)];
    if (title !== null && name !== null && title !== name) blocks.push(valueBlock("Name", name));
    const description = nonEmpty(c.description);
    if (description !== null) blocks.push({ type: "text", label: "Description", text: description });
    const mimeType = nonEmpty(c.mimeType);
    if (mimeType !== null) blocks.push(valueBlock("Type", mimeType));
    if (typeof c.size === "number" && Number.isFinite(c.size)) blocks.push(valueBlock("Size", `${c.size} bytes`));
    return blocks;
  }
  if (c.type === "resource" && isRecord(c.resource) && typeof c.resource.uri === "string" && typeof c.resource.text === "string") {
    const { uri, text } = c.resource;
    // Labelled by its address; an address too long for a label is shown on its own first.
    const blocks: PermissionPreviewBlock[] =
      uri.length <= FIELD_MAX ? [{ type: "text", label: uri, text }] : [uriBlock("Resource", uri), { type: "text", label: "Resource", text }];
    const mimeType = nonEmpty(c.resource.mimeType);
    if (mimeType !== null) blocks.push(valueBlock("Type", mimeType));
    return blocks;
  }
  return null;
}

/** One ACP `ToolCallContent` item as preview blocks, or null when it cannot be shown. */
function toolCallContentPreview(item: unknown): PermissionPreviewBlock[] | null {
  if (!isRecord(item)) return null;
  if (item.type === "diff" && typeof item.path === "string" && typeof item.newText === "string") {
    // The new text first, so a bounded surface keeps what will be written; then what it replaces.
    const blocks: PermissionPreviewBlock[] = [{ type: "text", label: item.path, text: item.newText }];
    if (typeof item.oldText === "string") blocks.push({ type: "text", label: `${item.path} (before)`, text: item.oldText });
    return blocks;
  }
  if (item.type === "content" && isRecord(item.content)) return contentBlockPreview(item.content);
  if (item.type === "session" && typeof item.sessionId === "string") return [valueBlock("Session", item.sessionId)];
  // A terminal's output does not exist yet when permission is asked; nothing is invented for it.
  return null;
}

/**
 * The preview blocks a person must see before approving (charter §5): the tool's title and kind,
 * its command or raw input, every content item ACP lets a harness attach that can be shown
 * verbatim — each diff's new and replaced text, text, a resource link (an `https` address as a
 * link, any other address as text), a text resource, a session reference — and the locations it
 * touches. `drawn` is false when the tool call carries something this cannot show (a terminal, an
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
