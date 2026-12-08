import { describe, expect, it } from "vitest";
import { tokenizeInline, type InlineSpan, type RichTextCodec } from "../src/richtext/index.js";

describe("tokenizeInline", () => {
  it("reads bold, italic, strike, code and links, nested marks included", () => {
    expect(tokenizeInline("a **b _c_** `d` ~~e~~ [f](https://x.test) *g*")).toEqual([
      { text: "a ", marks: {} },
      { text: "b ", marks: { bold: true } },
      { text: "c", marks: { bold: true, italic: true } },
      { text: " ", marks: {} },
      { text: "d", marks: { code: true } },
      { text: " ", marks: {} },
      { text: "e", marks: { strike: true } },
      { text: " ", marks: {} },
      { text: "f", marks: {}, href: "https://x.test" },
      { text: " ", marks: {} },
      { text: "g", marks: { italic: true } },
    ]);
  });

  it("keeps a link with an unsafe scheme as plain text", () => {
    expect(tokenizeInline("[x](javascript:alert(1))")).toEqual([
      { text: "[x](javascript:alert(1))", marks: {} },
    ]);
  });

  it("returns nothing for empty input and plain text as one span", () => {
    expect(tokenizeInline("")).toEqual([]);
    expect(tokenizeInline("plain")).toEqual([{ text: "plain", marks: {} }]);
  });
});

/* The original regex tokenizer, kept here as the oracle the scanner must match. */
const TOKEN =
  /(`[^`\n]+`)|(\[[^\]\n]+\]\((?:https?|mailto):[^)\s]+\))|(\*\*[^*\n]+?\*\*)|(~~[^~\n]+?~~)|(\*[^*\n]+?\*)|(_[^_\n]+?_)/;
function oracle(
  text: string,
  marks: InlineSpan["marks"] = {},
  out: InlineSpan[] = [],
): InlineSpan[] {
  const push = (t: string, m: InlineSpan["marks"], href?: string) => {
    if (t !== "")
      out.push(
        href === undefined ? { text: t, marks: { ...m } } : { text: t, marks: { ...m }, href },
      );
  };
  let rest = text;
  while (rest !== "") {
    const m = TOKEN.exec(rest);
    if (!m) {
      push(rest, marks);
      break;
    }
    push(rest.slice(0, m.index), marks);
    const [token, code, link, bold, strike, star, under] = m;
    if (code) push(code.slice(1, -1), { ...marks, code: true });
    else if (link) {
      const close = link.indexOf("](");
      push(link.slice(1, close), marks, link.slice(close + 2, -1));
    } else if (bold) oracle(bold.slice(2, -2), { ...marks, bold: true }, out);
    else if (strike) oracle(strike.slice(2, -2), { ...marks, strike: true }, out);
    else oracle((star ?? under)!.slice(1, -1), { ...marks, italic: true }, out);
    rest = rest.slice(m.index + token.length);
  }
  return out;
}

describe("tokenizeInline against the regex oracle", () => {
  it("agrees on 20,000 random strings over the marker alphabet", () => {
    const alphabet = [
      "*",
      "**",
      "_",
      "~",
      "~~",
      "`",
      "[",
      "]",
      "(",
      ")",
      "http:",
      "mailto:x",
      " ",
      "\n",
      "a",
      "b",
    ];
    let seed = 81;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let n = 0; n < 20_000; n++) {
      let text = "";
      const len = Math.floor(rand() * 14);
      for (let i = 0; i < len; i++) text += alphabet[Math.floor(rand() * alphabet.length)];
      expect(tokenizeInline(text), JSON.stringify(text)).toEqual(oracle(text));
    }
  });

  it("stays linear on input that made the regex polynomial", () => {
    for (const unit of ["[", "**a", "~~a", "*a", "_a", "`", "[a](http:"]) {
      const text = unit.repeat(100_000);
      const started = performance.now();
      tokenizeInline(text);
      expect(performance.now() - started, unit).toBeLessThan(1000);
    }
  });
});

it("a codec shaped like an ADF (Atlassian Document Format) codec is a RichTextCodec", () => {
  interface Doc {
    type: "doc";
    content: unknown[];
  }
  interface Node {
    type: string;
  }
  const adfCodec: { toMarkdown(doc: Doc | Node): string; fromMarkdown(text: string): Doc } = {
    toMarkdown: () => "md",
    fromMarkdown: () => ({ type: "doc", content: [] }),
  };
  const codec: RichTextCodec<Doc, Node> = adfCodec;
  expect(codec.toMarkdown(codec.fromMarkdown("x"))).toBe("md");
});
