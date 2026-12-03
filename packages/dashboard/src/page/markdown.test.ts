import { assert, describe, it } from "@effect/vitest";
import { escapeMarkup, parseText, splitRefs } from "./markdown.ts";

describe("markdown", () => {
  it("parses text with raw HTML as written text, leaving code alone", () => {
    const source = "Pass <id> here, `keep <b>` and\n\n```\n<div>\n```";
    const document = parseText(source);
    assert.isDefined(document);
    assert.strictEqual(escapeMarkup(source), "Pass \\<id> here, `keep <b>` and\n\n```\n<div>\n```");
    const paragraph = document!.blocks[0]!;
    assert.strictEqual(paragraph._tag, "Paragraph");
    if (paragraph._tag === "Paragraph")
      assert.deepStrictEqual(paragraph.content[0], { _tag: "Text", value: "Pass <id> here, " });
  });

  it("refuses a script link and keeps its text", () => {
    const document = parseText("[run](javascript:alert(1)) now");
    const json = JSON.stringify(document ?? null);
    assert.notInclude(json, "javascript:alert");
  });

  it("splits references to things that exist out of text", () => {
    const exists = (id: number) => id !== 404;
    assert.deepStrictEqual(splitRefs("See R12, (#34), T7 and R404 but not xR5", exists), [
      "See ",
      { ref: 12, text: "R12" },
      ", (",
      { ref: 34, text: "#34" },
      "), ",
      { ref: 7, text: "T7" },
      " and R404 but not xR5",
    ]);
  });
});
