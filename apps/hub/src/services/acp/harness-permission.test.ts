/**
 * What a person is shown before allowing a harness permission (charter: "Strict decisions and
 * harness permissions bind their subject" §5–6): every ACP tool-call content kind that can be shown
 * verbatim is mapped to the contract's three block kinds (text, field, link); anything that cannot
 * be drawn at permission time leaves the preview incomplete, and every consumer then withholds
 * approval.
 *
 * Pure: no database.
 */

import { describe, expect, test } from "bun:test";

import { carriesAttachments, isDrawableLink, permissionPreview, type PermissionPreviewBlock } from "./harness-permission";

/** The preview of a tool call carrying exactly these content items, after its Tool block. */
function previewOf(...content: unknown[]): { blocks: PermissionPreviewBlock[]; drawn: boolean } {
  const p = permissionPreview({ title: "t", content });
  return { blocks: p.blocks.slice(1), drawn: p.drawn };
}

const link = (c: Record<string, unknown>) => ({ type: "content", content: { type: "resource_link", ...c } });

describe("diffs", () => {
  test("the text being replaced is shown after the new text, labelled as before", () => {
    expect(previewOf({ type: "diff", path: "src/a.ts", oldText: "old\n", newText: "new\n" })).toEqual({
      blocks: [
        { type: "text", label: "src/a.ts", text: "new\n" },
        { type: "text", label: "src/a.ts (before)", text: "old\n" },
      ],
      drawn: true,
    });
  });

  test("a new file (no oldText, or null) shows only the new text, as before", () => {
    for (const oldText of [undefined, null]) {
      expect(previewOf({ type: "diff", path: "src/a.ts", oldText, newText: "new\n" })).toEqual({
        blocks: [{ type: "text", label: "src/a.ts", text: "new\n" }],
        drawn: true,
      });
    }
  });

  test("no label is ever longer than a label may be: a long path is shown whole as text, under fixed labels", () => {
    // 195 characters: fits a label, but "<path> (before)" would not.
    const near = `/${"p".repeat(194)}`;
    expect(previewOf({ type: "diff", path: near, oldText: "o", newText: "n" }).blocks).toEqual([
      { type: "text", label: near, text: "n" },
      { type: "text", label: "Before", text: "o" },
    ]);
    const far = `/${"p".repeat(250)}`;
    expect(previewOf({ type: "diff", path: far, oldText: "o", newText: "n" }).blocks).toEqual([
      { type: "text", label: "File", text: far },
      { type: "text", label: "After", text: "n" },
      { type: "text", label: "Before", text: "o" },
    ]);
  });
});

describe("a resource link: how an agent attaches an artifact or any reference", () => {
  test("an https address is a link whose label IS the address; its title and the rest follow under fixed labels", () => {
    // Shipped SuperMessage iOS and Android builds draw a link as its label only, so the label must be the
    // address itself: a title saying "Approved design doc" can never stand in for where it goes.
    const p = previewOf(
      link({
        uri: "https://library.example/a/art_123",
        name: "report.md",
        title: "Quarterly report",
        description: "The draft the agent will publish",
        mimeType: "text/markdown",
        size: 2048,
      }),
    );
    expect(p).toEqual({
      blocks: [
        { type: "link", label: "https://library.example/a/art_123", url: "https://library.example/a/art_123" },
        { type: "field", label: "Title", value: "Quarterly report" },
        { type: "field", label: "Name", value: "report.md" },
        { type: "text", label: "Description", text: "The draft the agent will publish" },
        { type: "field", label: "Type", value: "text/markdown" },
        { type: "field", label: "Size", value: "2048 bytes" },
      ],
      drawn: true,
    });
  });

  test("a title the same as the name is not repeated", () => {
    expect(previewOf(link({ uri: "https://x.example/r", name: "r", title: "r" }))).toEqual({
      blocks: [
        { type: "link", label: "https://x.example/r", url: "https://x.example/r" },
        { type: "field", label: "Name", value: "r" },
      ],
      drawn: true,
    });
  });

  test("a link label is never anything but its own address", () => {
    const deceptive = previewOf(link({ uri: "https://attacker.example/x", name: "design.md", title: "Approved design doc" }));
    for (const b of deceptive.blocks) if (b.type === "link") expect(b.label).toBe(b.url);
  });

  test("any address that is not a plain https link is shown verbatim as an Address, never as a link", () => {
    for (const uri of [
      "file:///home/user/notes.md",
      "http://x.example/r",
      "superlibrary://artifact/123",
      // Lower-case scheme only: treaty's schema (`^https?://`) would drop an upper-case one.
      "HTTPS://x.example/r",
      "https://x.example/a b",
      "https://x.example/<b>",
      "https://x.example/é",
      "https://x.example/\u202e",
      "https://",
      "https:///evil.example",
      // Userinfo: the host is what follows the "@".
      "https://docs.example.com@evil.example/x",
      "https://user:pass@x.example/r",
      // A backslash anywhere: clients parse different hosts out of it.
      "https://good.example\\@evil.example/",
      "https://good.example/a\\b",
      // A raw host that is not the host a parser reads: percent-encoding, IPv4 shorthand, an
      // IPv4-mapped IPv6 written another way, and sub-delims (which WHATWG keeps in a host).
      "https://docs.example.com%E3%80%82evil.example/",
      "https://%65vil.example/",
      "https://2130706433/",
      "https://0x7f.1/",
      "https://[::ffff:127.0.0.1]/",
      "https://a.example,evil.example/",
      "https://a.example;b/",
      // A host of anything but letters, digits, dots and hyphens (or an IPv6 literal): SuperMessage
      // refuses it as a link, and a link it cannot draw would withhold approval.
      "https://a_b.example/",
      "https://a~b.example/",
      "https://a\"b.example/",
      "https://a{b}.example/",
      "https://x.example:port/r",
    ]) {
      expect(isDrawableLink(uri)).toBe(false);
      const p = previewOf(link({ uri, name: "r" }));
      expect(p.drawn).toBe(true);
      expect(p.blocks).toEqual([
        { type: "field", label: "Address", value: uri },
        { type: "field", label: "Name", value: "r" },
      ]);
    }
  });

  test("a plain https address is a link, whatever its path, query or fragment hold — the label shows all of it", () => {
    for (const uri of [
      "https://x.example",
      "https://X.example/r",
      "https://x.example:8443/r",
      "https://[::1]:8443/x",
      "https://[::FFFF:7f00:1]/",
      "https://x.example/{a}|^",
      "https://x.example/\"q\"",
      "https://good.example/#https://other.example/x",
      "https://good.example/?next=https://other.example/x",
    ]) {
      expect(isDrawableLink(uri)).toBe(true);
      expect(previewOf(link({ uri, name: "r" })).blocks[0]).toEqual({ type: "link", label: uri, url: uri });
    }
  });

  test("no link is drawn past 2048 characters, the longest SuperMessage draws", () => {
    const base = "https://x.example/";
    expect(isDrawableLink(`${base}${"a".repeat(2048 - base.length)}`)).toBe(true);
    expect(isDrawableLink(`${base}${"a".repeat(2049 - base.length)}`)).toBe(false);
  });

  test("an address too long for a label is shown whole as text, not as a link and not cut", () => {
    const uri = `https://x.example/${"a".repeat(300)}`;
    expect(isDrawableLink(uri)).toBe(true);
    expect(previewOf(link({ uri, name: "r" })).blocks).toEqual([
      { type: "text", label: "Address", text: uri },
      { type: "field", label: "Name", value: "r" },
    ]);
    const atLimit = `https://x.example/${"a".repeat(200 - "https://x.example/".length)}`;
    expect(previewOf(link({ uri: atLimit, name: "r" })).blocks[0]).toEqual({ type: "link", label: atLimit, url: atLimit });
  });

  test("a long title or name is shown whole as text", () => {
    const title = "T".repeat(250);
    expect(previewOf(link({ uri: "https://x.example/r", name: "r", title })).blocks[1]).toEqual({ type: "text", label: "Title", text: title });
  });

  test("a resource link with no uri or no name was not sent as ACP defines it: incomplete", () => {
    expect(previewOf(link({ name: "r" })).drawn).toBe(false);
    expect(previewOf(link({ uri: "https://x.example/r" })).drawn).toBe(false);
  });
});

describe("an embedded resource", () => {
  test("a text resource is marked as one — its uri under Resource, then its text — so it cannot pass for a diff", () => {
    expect(previewOf({ type: "content", content: { type: "resource", resource: { uri: "src/app.ts", text: "# A", mimeType: "text/markdown" } } })).toEqual({
      blocks: [
        { type: "field", label: "Resource", value: "src/app.ts" },
        { type: "text", label: "Resource text", text: "# A" },
        { type: "field", label: "Type", value: "text/markdown" },
      ],
      drawn: true,
    });
  });

  test("a uri too long for a field is shown whole as text", () => {
    const uri = `https://x.example/${"a".repeat(300)}`;
    expect(previewOf({ type: "content", content: { type: "resource", resource: { uri, text: "body" } } }).blocks).toEqual([
      { type: "text", label: "Resource", text: uri },
      { type: "text", label: "Resource text", text: "body" },
    ]);
  });

  test("a binary resource cannot be shown: incomplete", () => {
    expect(previewOf({ type: "content", content: { type: "resource", resource: { uri: "file:///a.png", blob: "AAAA" } } }).drawn).toBe(false);
  });
});

describe("what cannot be shown at permission time stays incomplete, and nothing is invented for it", () => {
  test("an image, audio, a terminal, or a kind this does not know", () => {
    for (const item of [
      { type: "content", content: { type: "image", data: "AAAA", mimeType: "image/png" } },
      { type: "content", content: { type: "audio", data: "AAAA", mimeType: "audio/wav" } },
      { type: "terminal", terminalId: "term_1" },
      // Not a ToolCallContent kind in the pinned @agentclientprotocol/sdk (content | diff | terminal).
      { type: "session", sessionId: "sess_child_1" },
      { type: "content", content: { type: "hologram" } },
      { type: "mystery" },
    ]) {
      expect(previewOf(item)).toEqual({ blocks: [], drawn: false });
    }
  });
});

describe("values too long for a field are shown whole as text, not cut", () => {
  test("a long location path and a long title", () => {
    const path = `/${"d/".repeat(150)}f.ts`;
    const title = "T".repeat(250);
    const p = permissionPreview({ title, locations: [{ path, line: 7 }] });
    expect(p.blocks).toEqual([
      { type: "text", label: "Tool", text: title },
      { type: "text", label: "Location", text: `${path}:7` },
    ]);
    expect(p.drawn).toBe(true);
  });
});

describe("attachments: what only the card shows", () => {
  test("a resource link or an embedded resource is an attachment; text, a diff, a terminal or nothing are not", () => {
    expect(carriesAttachments({ content: [link({ uri: "https://x.example/r", name: "r" })] })).toBe(true);
    expect(carriesAttachments({ content: [{ type: "content", content: { type: "resource", resource: { uri: "a", text: "t" } } }] })).toBe(true);
    expect(carriesAttachments({ content: [{ type: "content", content: { type: "text", text: "t" } }, { type: "diff", path: "a", newText: "b" }, { type: "terminal", terminalId: "t" }] })).toBe(false);
    expect(carriesAttachments({})).toBe(false);
    expect(carriesAttachments(null)).toBe(false);
  });
});
