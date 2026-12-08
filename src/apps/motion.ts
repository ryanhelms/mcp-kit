/* The `no-animation` rule's scanner.
 *
 * The kit's design rules ban looping animation, and the rule
 * for MCP App views is a static skeleton plus real progress: no spinner, no
 * shimmer. This finds CSS animation in what a view ships (its HTML: every
 * <style> block, every style attribute and every inline script) or renders
 * (an element's style attribute, a stylesheet's text).
 *
 * What counts:
 * - an `animation` or `animation-name` declaration whose value is not `none`
 *   (or another value that turns it off);
 * - any `@keyframes` rule, which exists only to be animated;
 * - any declaration whose value says `infinite`, such as
 *   `animation-iteration-count: infinite`. CSS has no looping transition, so
 *   `infinite` in a `transition` is also caught here, as the intent it is.
 * - in a script: `@keyframes` in a string (CSS injected at run time), a React
 *   style object's `animation: "…"` or `animationName: "…"`, and a Web
 *   Animations loop (`iterations: Infinity`).
 *
 * It cannot see a loop a script builds by restarting a one-shot transition
 * on `transitionend`. Pure and import-free, so the server's startup check,
 * the browser-safe fake host and the tests share one implementation.
 */

/** One piece of animation found, as written. */
export interface AnimationFinding {
  /** Where it was: a stylesheet, a style attribute or a script. */
  where: "stylesheet" | "style attribute" | "script";
  /** What was found, as written: `@keyframes spin`, `animation: spin 1s infinite`. */
  found: string;
}

/** Values that switch an animation off rather than run one. */
const OFF = /^(?:none|initial|inherit|unset|revert|revert-layer)$/i;

const MAX_SHOWN = 120;

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_SHOWN ? `${flat.slice(0, MAX_SHOWN)}…` : flat;
}

/*
 * The HTML and comment splitting below uses indexOf and literal patterns, not
 * a lazy `[\s\S]*?` regular expression: a view's HTML is read at startup and
 * by lint_app, and a lazy pattern runs in quadratic time on an unterminated
 * `/*` or <style>. Each scan here passes over the text once.
 */

/** CSS with its comments removed; an unterminated comment runs to the end, as in CSS. */
function withoutComments(css: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const start = css.indexOf("/*", at);
    if (start === -1) return out + css.slice(at);
    out += css.slice(at, start);
    const end = css.indexOf("*/", start + 2);
    if (end === -1) return out;
    at = end + 2;
  }
}

/**
 * The bodies of every `<tag …>…</tag …>` element in `html`, and the markup
 * outside them. An element left open runs to the end, so nothing is missed.
 */
function elements(html: string, tag: "script" | "style"): { bodies: string[]; outside: string } {
  const open = new RegExp(`<${tag}(?=[\\s/>])`, "gi");
  const close = new RegExp(`</${tag}`, "gi");
  const bodies: string[] = [];
  let outside = "";
  let at = 0;
  for (;;) {
    open.lastIndex = at;
    const start = open.exec(html);
    if (start === null) return { bodies, outside: outside + html.slice(at) };
    outside += html.slice(at, start.index);
    const bodyStart = html.indexOf(">", start.index);
    if (bodyStart === -1) {
      bodies.push(html.slice(start.index));
      return { bodies, outside };
    }
    close.lastIndex = bodyStart + 1;
    const end = close.exec(html);
    if (end === null) {
      bodies.push(html.slice(bodyStart + 1));
      return { bodies, outside };
    }
    bodies.push(html.slice(bodyStart + 1, end.index));
    const after = html.indexOf(">", end.index);
    at = after === -1 ? html.length : after + 1;
  }
}

/**
 * Animation in CSS text: a whole stylesheet, or the declarations of one style
 * attribute. Custom properties (`--name: …`) are not read; a declaration that
 * uses one (`animation: var(--spin)`) is.
 */
export function findCssAnimation(
  css: string,
  where: AnimationFinding["where"] = "stylesheet",
): AnimationFinding[] {
  const text = withoutComments(css);
  const found: AnimationFinding[] = [];
  for (const m of text.matchAll(/@(?:-webkit-|-moz-|-o-)?keyframes\s*([^\s{;]*)/gi)) {
    found.push({ where, found: clip(`@keyframes ${m[1] ?? ""}`) });
  }
  // A declaration: a property name that is not a custom property, a colon,
  // and its value up to the next ; { or }.
  for (const m of text.matchAll(/(?<![\w-])((?:-[a-z]+-)?[a-z][a-z-]*)\s*:\s*([^;{}]*)/gi)) {
    const property = (m[1] ?? "").toLowerCase();
    const value = (m[2] ?? "").replace(/!\s*important/gi, "").trim();
    if (value === "") continue;
    const animation = /^(?:-[a-z]+-)?animation(?:-name)?$/.test(property);
    if ((animation && !OFF.test(value)) || /\binfinite\b/i.test(value)) {
      found.push({ where, found: clip(`${property}: ${value}`) });
    }
  }
  return found;
}

/** Animation a script would put on the page: injected CSS, a style object, a Web Animations loop. */
export function findScriptAnimation(script: string): AnimationFinding[] {
  const found: AnimationFinding[] = [];
  const add = (text: string) => found.push({ where: "script", found: clip(text) });
  for (const m of script.matchAll(/@(?:-webkit-|-moz-)?keyframes\s*[^\s{;"'`]*/gi)) add(m[0]);
  for (const m of script.matchAll(
    /(?<![\w$-])(animation|animationName)\s*:\s*(["'`])([^"'`]*)\2/g,
  )) {
    const value = (m[3] ?? "").trim();
    if (value !== "" && !OFF.test(value)) add(`${m[1]}: ${value}`);
  }
  for (const m of script.matchAll(
    /(?<![\w$-])animationIterationCount\s*:\s*(["'`]?)infinite\1/gi,
  )) {
    add(m[0]);
  }
  for (const m of script.matchAll(/(?<![\w$-])iterations\s*:\s*(?:Infinity|1\s*\/\s*0)\b/g)) {
    add(m[0]);
  }
  return found;
}

/**
 * Animation anywhere in a view's HTML: its <style> blocks, its style
 * attributes and its inline scripts. Returns every finding; an empty list
 * means the view ships no animation the scanner can see.
 */
export function findAnimation(html: string): AnimationFinding[] {
  const found: AnimationFinding[] = [];
  // Scripts first, set apart from the markup, so a script's own text is read
  // as a script and not again as markup. This reads; it sanitises nothing.
  const scripts = elements(html, "script");
  const styles = elements(scripts.outside, "style");
  for (const css of styles.bodies) found.push(...findCssAnimation(css, "stylesheet"));
  for (const m of styles.outside.matchAll(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    found.push(...findCssAnimation(m[1] ?? m[2] ?? "", "style attribute"));
  }
  for (const script of scripts.bodies) found.push(...findScriptAnimation(script));
  return found;
}

/** One line naming what was found, for a violation message. */
export function describeAnimation(found: readonly AnimationFinding[], max = 3): string {
  const shown = found.slice(0, max).map((f) => `${f.found} (${f.where})`);
  const more = found.length > max ? `, and ${found.length - max} more` : "";
  return `${shown.join("; ")}${more}`;
}
