# Atoms

The smallest pieces a view draws: `Button`, `EmptyState`, `NoticeBar`,
`SectionTitle` and `StatePill`. Each is plain React and a CSS module drawn
with the kit's tokens (`@ryanhelms/mcp-kit/view/tokens.css`), so the host's
theme reaches it. Swap them for your own design system's components if you
have one; keep the roles and text the tests query.

Two atoms come from `@ryanhelms/mcp-kit/view/react` instead: `ViewSkeleton`
(a static skeleton in the content's shape) and `ViewProgress` (a status line
and a determinate bar). Do not use a skeleton that sweeps: the kit's design
rules ban looping animation.
