/*
 * The view build's no-animation step.
 *
 * The kit's design rules ban looping animation, and the kit's `no-animation`
 * invariant reads each view's built HTML for it. A view's own styles write
 * none, but a view may bundle a component library's stylesheets, whose
 * busy button spins its icon with `@keyframes`. Then the view warns
 * "view breaks no-animation" on every start.
 *
 * This PostCSS plugin removes what the kit's scanner (findCssAnimation) looks
 * for, at build time, from every stylesheet the build reads: each
 * `@keyframes` block (vendor-prefixed too) and each `animation` declaration,
 * longhands included. It does not hide a finding from the check: the HTML
 * the check reads no longer has it. It would also remove a loop a view wrote
 * for itself without a word, so keep a check on the view's own stylesheets
 * (findCssAnimation over them) beside it.
 *
 * It imports nothing from postcss: Vite hands the plugin its own parsed tree.
 * In vite.config.ts: `css: { postcss: { plugins: [noAnimationCss()] } }`.
 */

const KEYFRAMES = /^(?:-[a-z]+-)?keyframes$/i;
const ANIMATION = /^(?:-[a-z]+-)?animation(?:-[a-z-]+)?$/i;

interface Removable {
  remove(): void;
}

/** The part of a PostCSS Root this plugin uses. */
export interface NoAnimationCssRoot {
  walkAtRules(name: RegExp, fn: (rule: Removable) => void): void;
  walkDecls(prop: RegExp, fn: (decl: Removable) => void): void;
}

export interface NoAnimationCssPlugin {
  postcssPlugin: "mcp-kit-no-animation";
  Once(root: NoAnimationCssRoot): void;
}

export function noAnimationCss(): NoAnimationCssPlugin {
  return {
    postcssPlugin: "mcp-kit-no-animation",
    Once(root) {
      root.walkAtRules(KEYFRAMES, (rule) => rule.remove());
      root.walkDecls(ANIMATION, (decl) => decl.remove());
    },
  };
}
