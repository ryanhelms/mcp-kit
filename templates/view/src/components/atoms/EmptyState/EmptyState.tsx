/* What is not there, and why, in words: a title, an optional body and an
 * optional action (such as Try again). */
import type { HTMLAttributes, ReactNode } from "react";
import s from "./EmptyState.module.css";

export function EmptyState({
  title,
  body,
  action,
  ...rest
}: Omit<HTMLAttributes<HTMLDivElement>, "title"> & {
  title: string;
  body?: string | undefined;
  action?: ReactNode;
}) {
  return (
    <div className={s.empty} {...rest}>
      <p className={s.title}>{title}</p>
      {body ? <p className={s.body}>{body}</p> : null}
      {action ? <div className={s.action}>{action}</div> : null}
    </div>
  );
}
