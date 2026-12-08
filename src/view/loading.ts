/**
 * The kit's loading atoms: static skeleton shapes and a determinate
 * progress bar, for a view that has its input and no result yet, or that is
 * still reading pages.
 *
 * The kit draws them from the custom properties in `VIEW_LOADING_TOKENS`,
 * which `@ryanhelms/mcp-kit/view/tokens.css` defines. Every
 * visual decision is in this one module: `ViewSkeleton` and `ViewProgress` in
 * `./react.ts`, and `renderViewSkeleton` and `renderViewProgress` in
 * `./index.ts`, only turn the trees built here into elements. Swapping to
 * another design system's atoms replaces this module and those four
 * wrappers; nothing a view calls changes.
 *
 * STATIC, BY RULE. Nothing here animates or transitions. The kit's design rules ban
 * looping animation: a skeleton plus real progress, no spinner, no shimmer.
 * A sweeping skeleton breaks that rule. test/view-loading.test.ts runs the
 * no-animation scanner over every style built here.
 *
 * Accessibility: the bones are `aria-hidden`; the skeleton's root is a
 * `role="status"` region whose label and visually hidden text say what is
 * loading. It does not set `aria-busy` on itself, because a busy live region
 * holds back its own announcement; mark the region the content will land in
 * busy instead (`markViewState` does). The progress bar is a
 * `role="progressbar"` with its value, maximum and text, drawn only when the
 * total is known: without a total there is no bar, only the status line.
 *
 * Imports nothing but the contract, so `./react.ts` can use it without
 * pulling in ext-apps.
 */
import type { ViewLoadingToken } from "../apps/contract/index.js";

/** The shapes a skeleton can take: the layouts views draw. */
export const SKELETON_SHAPES = ["table", "board", "calendar", "cards", "detail"] as const;
export type SkeletonShape = (typeof SKELETON_SHAPES)[number];

/**
 * One element to draw. React and the DOM read the same tree, so the two
 * renderers cannot disagree. `style` uses camelCase CSS property names.
 */
export interface LoadingNode {
  tag: "div" | "span" | "p";
  attrs?: Record<string, string>;
  style?: Record<string, string>;
  text?: string;
  children?: LoadingNode[];
}

export interface SkeletonOptions {
  /**
   * How many: table rows, cards, calendar weeks, cards per board column, or
   * fact rows in a detail panel. Each shape has its own default.
   */
  rows?: number;
  /** Table cells per row, or board columns. */
  columns?: number;
  /** What a screen reader hears. Default "Loading". */
  label?: string;
  /** Table only: draw the header row. False for rows still to read under real ones. */
  header?: boolean;
}

export interface ProgressOptions {
  /** Rows (or items) read so far. */
  done: number;
  /** How many there are in all; without it there is no bar, only the line. */
  total?: number | undefined;
  /** Names the bar for a screen reader. Default "Reading". */
  label?: string;
  /** The verb of the status line. Default "Read". */
  verb?: string;
  /** For the numbers. Default "en-US". */
  locale?: string;
}

/** A token with its light-theme value in `tokens.css` as the fallback. */
function token(name: ViewLoadingToken, fallback: string): string {
  return `var(${name}, ${fallback})`;
}

const BONE_FILL = token("--skeleton-base", "rgba(31, 35, 40, 0.08)");
const HAIRLINE = `1px solid ${token("--border-default", "#d0d7de")}`;
const GAP_XS = token("--space-1", "4px");
const GAP_S = token("--space-2", "8px");
const GAP_M = token("--space-3", "12px");
const GAP_L = token("--space-4", "16px");

/** Hidden on screen, read by a screen reader. */
const VISUALLY_HIDDEN: Record<string, string> = {
  position: "absolute",
  width: "1px",
  height: "1px",
  padding: "0",
  margin: "-1px",
  overflow: "hidden",
  clip: "rect(0, 0, 0, 0)",
  whiteSpace: "nowrap",
  border: "0",
};

/** Widths that step down and back, so rows read as text of different lengths. */
const WIDTHS = ["92%", "78%", "64%", "84%", "70%", "56%"];

function width(i: number): string {
  return WIDTHS[i % WIDTHS.length] ?? "75%";
}

/** One bone: a line of text, or a block when given a height. */
function bone(w: string, height?: string): LoadingNode {
  return {
    tag: "span",
    attrs: { "data-view-bone": "" },
    style: {
      display: "block",
      width: w,
      height: height ?? "0.78em",
      borderRadius: height ? token("--radius-md", "8px") : token("--radius-sm", "4px"),
      backgroundColor: BONE_FILL,
    },
  };
}

function box(style: Record<string, string>, children: LoadingNode[]): LoadingNode {
  return { tag: "div", style, children };
}

function grid(columns: number, gap: string, children: LoadingNode[]): LoadingNode {
  return box(
    {
      display: "grid",
      gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
      gap,
      alignItems: "center",
    },
    children,
  );
}

function card(lines: number, i: number): LoadingNode {
  const children = [
    bone(width(i)),
    ...Array.from({ length: lines - 1 }, (_, l) => bone(l === 0 ? "45%" : width(i + l + 2))),
  ];
  return box(
    {
      display: "grid",
      gap: GAP_S,
      padding: GAP_M,
      border: HAIRLINE,
      borderRadius: token("--radius-md", "8px"),
    },
    children,
  );
}

function count(value: number | undefined, fallback: number, max = 50): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(max, Math.floor(value)));
}

const SHAPES: Record<SkeletonShape, (o: SkeletonOptions) => LoadingNode[]> = {
  table(o) {
    const columns = count(o.columns, 3, 12) || 1;
    const rows = count(o.rows, 5);
    const out: LoadingNode[] = [];
    if (o.header !== false) {
      const header = grid(
        columns,
        GAP_L,
        Array.from({ length: columns }, (_, c) => bone(c === 0 ? "40%" : "55%")),
      );
      header.style = { ...header.style, paddingBottom: GAP_S, borderBottom: HAIRLINE };
      out.push(header);
    }
    for (let r = 0; r < rows; r++) {
      out.push(
        grid(
          columns,
          GAP_L,
          Array.from({ length: columns }, (_, c) => bone(width(r + c))),
        ),
      );
    }
    return out;
  },
  board(o) {
    const columns = count(o.columns, 3, 8) || 1;
    const cards = count(o.rows, 3, 12);
    return [
      grid(
        columns,
        GAP_L,
        Array.from({ length: columns }, (_, c) =>
          box({ display: "grid", gap: GAP_M, alignContent: "start" }, [
            bone("50%"),
            ...Array.from({ length: Math.max(1, cards - (c % 2)) }, (_, i) => card(2, c + i)),
          ]),
        ),
      ),
    ];
  },
  calendar(o) {
    const weeks = count(o.rows, 5, 6);
    return [
      grid(
        7,
        GAP_S,
        Array.from({ length: 7 }, () => bone("60%")),
      ),
      ...Array.from({ length: weeks }, () =>
        grid(
          7,
          GAP_S,
          Array.from({ length: 7 }, () => bone("100%", "3em")),
        ),
      ),
    ];
  },
  cards(o) {
    const cards = count(o.rows, 4, 24);
    return [
      box(
        {
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(12rem, 1fr))",
          gap: GAP_L,
        },
        Array.from({ length: cards }, (_, i) =>
          box(
            {
              display: "grid",
              gap: GAP_S,
              padding: GAP_M,
              border: HAIRLINE,
              borderRadius: token("--radius-md", "8px"),
            },
            [bone("100%", "4em"), bone(width(i)), bone("45%")],
          ),
        ),
      ),
    ];
  },
  detail(o) {
    const facts = count(o.rows, 5, 20);
    return [
      bone("40%", "1.5em"),
      box(
        { display: "grid", gap: GAP_M },
        Array.from({ length: facts }, (_, i) =>
          box(
            { display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 2fr)", gap: GAP_L },
            [bone("70%"), bone(width(i + 1))],
          ),
        ),
      ),
      box({ display: "grid", gap: GAP_S }, [bone("96%"), bone("88%"), bone("52%")]),
    ];
  },
};

/**
 * A static skeleton in the shape of the content that is coming. The root is a
 * `role="status"` region carrying `data-view-skeleton="<shape>"`; the bones
 * (`data-view-bone`) sit in an `aria-hidden` block.
 */
export function skeletonTree(shape: SkeletonShape, options: SkeletonOptions = {}): LoadingNode {
  const label = options.label ?? "Loading";
  const draw = SHAPES[shape] ?? SHAPES.table;
  return {
    tag: "div",
    attrs: { role: "status", "aria-label": label, "data-view-skeleton": shape },
    style: { position: "relative" },
    children: [
      { tag: "span", style: VISUALLY_HIDDEN, text: label },
      {
        tag: "div",
        attrs: { "aria-hidden": "true" },
        style: { display: "grid", gap: GAP_M, padding: `${GAP_S} 0` },
        children: draw(options),
      },
    ],
  };
}

/** "1,088" in the given locale. */
function number(n: number, locale: string): string {
  return new Intl.NumberFormat(locale).format(n);
}

/** "Read 200 of 1,088", or "Read 200" while the total is unknown. */
export function progressText(options: ProgressOptions): string {
  const locale = options.locale ?? "en-US";
  const verb = options.verb ?? "Read";
  const done = Math.max(0, Math.floor(options.done));
  return options.total !== undefined && Number.isFinite(options.total)
    ? `${verb} ${number(done, locale)} of ${number(Math.max(0, options.total), locale)}`
    : `${verb} ${number(done, locale)}`;
}

/**
 * A status line and, when the total is known and above zero, a determinate
 * bar. The bar advances in steps, as pages arrive; it never moves on its own.
 */
export function progressTree(options: ProgressOptions): LoadingNode {
  const text = progressText(options);
  const children: LoadingNode[] = [
    {
      tag: "p",
      attrs: { role: "status" },
      style: {
        margin: "0",
        fontSize: token("--fs-sm", "0.8125rem"),
        color: token("--text-muted", "#3d444d"),
      },
      text,
    },
  ];
  const total = options.total;
  if (total !== undefined && Number.isFinite(total) && total > 0) {
    const done = Math.max(0, Math.min(total, Math.floor(options.done)));
    const percent = Math.round((done / total) * 1000) / 10;
    children.push({
      tag: "div",
      attrs: {
        role: "progressbar",
        "aria-label": options.label ?? "Reading",
        "aria-valuemin": "0",
        "aria-valuemax": String(total),
        "aria-valuenow": String(done),
        "aria-valuetext": text,
      },
      style: {
        height: token("--space-1", "4px"),
        borderRadius: token("--radius-pill", "999px"),
        backgroundColor: token("--border-default", "#d0d7de"),
        overflow: "hidden",
      },
      children: [
        {
          tag: "div",
          attrs: { "data-view-progress-fill": "" },
          style: {
            width: `${percent}%`,
            height: "100%",
            backgroundColor: token("--brand-primary", "#0b4f9c"),
          },
        },
      ],
    });
  }
  return {
    tag: "div",
    attrs: { "data-view-progress": "" },
    style: { display: "grid", gap: GAP_XS },
    children,
  };
}

/** Every style in a tree, as CSS text, for the no-animation check. */
export function treeCss(node: LoadingNode): string[] {
  const own = node.style
    ? [
        Object.entries(node.style)
          .map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}: ${v}`)
          .join("; "),
      ]
    : [];
  return [...own, ...(node.children ?? []).flatMap(treeCss)];
}

/** Turns a tree into DOM elements, for a view without React. */
export function renderLoadingNode(node: LoadingNode, doc: Document = document): HTMLElement {
  const el = doc.createElement(node.tag);
  for (const [name, value] of Object.entries(node.attrs ?? {})) el.setAttribute(name, value);
  for (const [name, value] of Object.entries(node.style ?? {})) {
    (el.style as unknown as Record<string, string>)[name] = value;
  }
  if (node.text !== undefined) el.textContent = node.text;
  for (const child of node.children ?? []) el.append(renderLoadingNode(child, doc));
  return el;
}
