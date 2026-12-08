/**
 * Who this view is, to the server that serves it. Change these four when you
 * copy the template; they must match the server's defineView:
 * - prefix: the server's tool prefix (for example acme);
 * - view: the view's model tool name, which view_fetch checks endpoints against;
 * - name and version: what the view reports to the host at ui/initialize.
 */
export const VIEW = {
  prefix: "acme",
  view: "acme_issue_board",
  name: "acme-issue-board",
  version: "1.0.0",
} as const;
