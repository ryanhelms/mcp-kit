/**
 * `@ryanhelms/mcp-kit/richtext`: the interface a vendor's rich
 * text codec implements, and the Markdown inline tokenizer servers share.
 *
 * A codec turns the vendor's document format to Markdown for the model and
 * back for a write: Atlassian Document Format, Notion blocks, Procore HTML.
 * The kit holds no codec of its own; it names the shape so shapers and write
 * tools can take any of them.
 */

/** Two directions between a vendor document and Markdown. */
export interface RichTextCodec<Doc = unknown, Node = Doc> {
  /** A whole document, or one node of it, as Markdown. */
  toMarkdown(doc: Doc | Node): string;
  /** Markdown as a whole document. Throws on input it refuses (too large, say). */
  fromMarkdown(text: string): Doc;
}

export interface InlineMarks {
  bold?: true;
  italic?: true;
  strike?: true;
  code?: true;
}

/** One run of text with the marks that apply to all of it. */
export interface InlineSpan {
  text: string;
  marks: InlineMarks;
  /** The link target, when the run is a link's text. http, https or mailto only. */
  href?: string;
}

/*
 * It replaces a regex tokenizer that matched one regex at each step:
 *
 *   (`[^`\n]+`)|(\[[^\]\n]+\]\((?:https?|mailto):[^)\s]+\))|(\*\*[^*\n]+?\*\*)
 *   |(~~[^~\n]+?~~)|(\*[^*\n]+?\*)|(_[^_\n]+?_)
 *
 * That regex is polynomial on input such as many `[` with no `]` (CodeQL
 * js/polynomial-redos), because each failed start rescans the rest. This is
 * the same grammar as a scanner: the earliest position where any form
 * matches wins, and at one position the forms are tried in the order above
 * (longest marker first, so `**` is not read as two `*`). Each "next
 * delimiter" lookup is precomputed in one backward pass, so a parse is
 * linear in its text (times the nesting depth of marks).
 */

const LINK_SCHEME = /^(?:https?|mailto):/;

/** For each index, the next index at or after it holding one of `chars`, or -1. */
function nextOf(text: string, test: (c: string) => boolean): Int32Array {
  const out = new Int32Array(text.length + 1);
  out[text.length] = -1;
  for (let i = text.length - 1; i >= 0; i--) out[i] = test(text[i]!) ? i : out[i + 1]!;
  return out;
}

interface Match {
  end: number;
  kind: "code" | "link" | "bold" | "strike" | "italic";
  inner: string;
  href?: string;
}

function scanner(text: string): (i: number) => Match | undefined {
  const at = (arr: Int32Array, i: number) => (i <= text.length ? arr[i]! : -1);
  const newline = nextOf(text, (c) => c === "\n");
  const tick = nextOf(text, (c) => c === "`");
  const bracket = nextOf(text, (c) => c === "]");
  const star = nextOf(text, (c) => c === "*");
  const tilde = nextOf(text, (c) => c === "~");
  const under = nextOf(text, (c) => c === "_");
  const urlEnd = nextOf(text, (c) => c === ")" || /\s/.test(c));
  // The first `close` after `from`, if it comes before any newline and leaves something between.
  const closeBefore = (close: Int32Array, from: number): number => {
    const j = at(close, from);
    if (j <= from) return -1;
    const nl = at(newline, from);
    return nl !== -1 && nl < j ? -1 : j;
  };
  return (i) => {
    const c = text[i];
    if (c === "`") {
      const j = closeBefore(tick, i + 1);
      if (j !== -1) return { end: j + 1, kind: "code", inner: text.slice(i + 1, j) };
    } else if (c === "[") {
      const j = closeBefore(bracket, i + 1);
      if (j !== -1 && text[j + 1] === "(") {
        const k = at(urlEnd, j + 2);
        const href = k === -1 ? "" : text.slice(j + 2, k);
        if (k !== -1 && text[k] === ")" && LINK_SCHEME.test(href)) {
          const scheme = href.indexOf(":");
          if (k > j + 2 + scheme + 1) {
            return { end: k + 1, kind: "link", inner: text.slice(i + 1, j), href };
          }
        }
      }
    }
    if (c === "*" && text[i + 1] === "*") {
      const j = closeBefore(star, i + 2);
      if (j !== -1 && text[j + 1] === "*")
        return { end: j + 2, kind: "bold", inner: text.slice(i + 2, j) };
    }
    if (c === "~" && text[i + 1] === "~") {
      const j = closeBefore(tilde, i + 2);
      if (j !== -1 && text[j + 1] === "~")
        return { end: j + 2, kind: "strike", inner: text.slice(i + 2, j) };
    }
    if (c === "*" || c === "_") {
      const j = closeBefore(c === "*" ? star : under, i + 1);
      if (j !== -1) return { end: j + 1, kind: "italic", inner: text.slice(i + 1, j) };
    }
    return undefined;
  };
}

function push(out: InlineSpan[], text: string, marks: InlineMarks, href?: string): void {
  if (text === "") return;
  out.push(
    href === undefined ? { text, marks: { ...marks } } : { text, marks: { ...marks }, href },
  );
}

function parse(text: string, marks: InlineMarks, out: InlineSpan[]): void {
  const matchAt = scanner(text);
  let plain = 0;
  let i = 0;
  while (i < text.length) {
    const m = matchAt(i);
    if (!m) {
      i += 1;
      continue;
    }
    push(out, text.slice(plain, i), marks);
    if (m.kind === "code") push(out, m.inner, { ...marks, code: true });
    else if (m.kind === "link") push(out, m.inner, marks, m.href);
    else if (m.kind === "bold") parse(m.inner, { ...marks, bold: true }, out);
    else if (m.kind === "strike") parse(m.inner, { ...marks, strike: true }, out);
    else parse(m.inner, { ...marks, italic: true }, out);
    i = m.end;
    plain = i;
  }
  push(out, text.slice(plain), marks);
}

/**
 * Markdown's inline marks as spans: bold, italic, strikethrough, code and
 * links. Block structure (headings, lists) is not read; a vendor codec splits
 * blocks first and tokenizes each block's text with this.
 */
export function tokenizeInline(markdown: string): InlineSpan[] {
  const out: InlineSpan[] = [];
  parse(markdown, {}, out);
  return out;
}
