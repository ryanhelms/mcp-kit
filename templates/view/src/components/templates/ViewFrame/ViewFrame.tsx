/* The frame every view draws inside: a title row, an optional notice, the
 * body, and an optional footer.
 *
 * Layout only (a template tier): no data, no host calls. It marks the body
 * aria-busy while the page says it is loading, so a screen reader waits for
 * the content instead of reading the skeleton.
 */
import type { ReactNode } from "react";
import { SectionTitle } from "../../atoms";
import s from "./ViewFrame.module.css";

export function ViewFrame({
  title,
  description,
  actions,
  notice,
  busy = false,
  footer,
  children,
}: {
  title: string;
  description?: string | undefined;
  actions?: ReactNode;
  /** A one-line status above the body, such as a NoticeBar. */
  notice?: ReactNode;
  busy?: boolean;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <main className={s.frame}>
      <SectionTitle title={title} description={description} actions={actions} level={2} />
      {notice}
      <section className={s.body} aria-busy={busy || undefined}>
        {children}
      </section>
      {footer ? <footer className={s.footer}>{footer}</footer> : null}
    </main>
  );
}
