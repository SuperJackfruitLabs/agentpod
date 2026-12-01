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

import { permissionPreview, type PermissionPreviewBlock } from "./harness-permission";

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
});

describe("a resource link: how an agent attaches an artifact or any reference", () => {
  test("an https uri is a link, labelled by its title; the rest of what was sent is shown too", () => {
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
        { type: "link", label: "Quarterly report", url: "https://library.example/a/art_123" },
        { type: "field", label: "Name", value: "report.md" },
        { type: "text", label: "Description", text: "The draft the agent will publish" },
        { type: "field", label: "Type", value: "text/markdown" },
        { type: "field", label: "Size", value: "2048 bytes" },
      ],
      drawn: true,
    });
  });

  test("with no title the link is labelled by its name, and the name is not repeated", () => {
    expect(previewOf(link({ uri: "https://x.example/r", name: "r" }))).toEqual({
      blocks: [{ type: "link", label: "r", url: "https://x.example/r" }],
      drawn: true,
    });
  });

  test("any uri that is not a drawable https link is shown verbatim, never as a link", () => {
    for (const uri of [
      "file:///home/user/notes.md",
      "http://x.example/r",
      "superlibrary://artifact/123",
      "HTTPS://x.example/r",
      "https://x.example/a b",
      "https://x.example/<b>",
      "https://x.example/é",
      "https://x.example/‮",
      "https://",
    ]) {
      const p = previewOf(link({ uri, name: "r" }));
      expect(p.drawn).toBe(true);
      expect(p.blocks).toEqual([{ type: "field", label: "r", value: uri }]);
    }
  });

  test("a uri too long for a client to draw as a link is shown whole as text, not cut", () => {
    // SuperMessage draws a link of at most 2048 characters; past that it would call the preview
    // incomplete, so the address is shown as text instead, and in full.
    const uri = `https://x.example/${"a".repeat(2100)}`;
    expect(previewOf(link({ uri, name: "r" })).blocks).toEqual([{ type: "text", label: "r", text: uri }]);
    const atLimit = `https://x.example/${"a".repeat(2048 - "https://x.example/".length)}`;
    expect(previewOf(link({ uri: atLimit, name: "r" })).blocks).toEqual([{ type: "link", label: "r", url: atLimit }]);
  });

  test("a resource link with no uri or no name was not sent as ACP defines it: incomplete", () => {
    expect(previewOf(link({ name: "r" })).drawn).toBe(false);
    expect(previewOf(link({ uri: "https://x.example/r" })).drawn).toBe(false);
  });
});

describe("an embedded resource", () => {
  test("a text resource is its text, labelled by its uri", () => {
    expect(previewOf({ type: "content", content: { type: "resource", resource: { uri: "file:///a.md", text: "# A", mimeType: "text/markdown" } } })).toEqual({
      blocks: [
        { type: "text", label: "file:///a.md", text: "# A" },
        { type: "field", label: "Type", value: "text/markdown" },
      ],
      drawn: true,
    });
  });

  test("a uri too long for a label is shown whole on its own, then the text", () => {
    const uri = `https://x.example/${"a".repeat(300)}`;
    expect(previewOf({ type: "content", content: { type: "resource", resource: { uri, text: "body" } } }).blocks).toEqual([
      { type: "link", label: "Resource", url: uri },
      { type: "text", label: "Resource", text: "body" },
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
      { type: "content", content: { type: "hologram" } },
      { type: "mystery" },
    ]) {
      expect(previewOf(item)).toEqual({ blocks: [], drawn: false });
    }
  });
});

describe("a session reference", () => {
  test("the session the tool call operates on is shown", () => {
    expect(previewOf({ type: "session", sessionId: "sess_child_1" })).toEqual({
      blocks: [{ type: "field", label: "Session", value: "sess_child_1" }],
      drawn: true,
    });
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
