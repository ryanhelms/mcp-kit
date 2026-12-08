/* A heading row: the title at the level given, an optional description and
 * optional actions on the right. */
import type { ReactNode } from "react";
import s from "./SectionTitle.module.css";

export function SectionTitle({
  title,
  description,
  actions,
  level = 2,
}: {
  title: string;
  description?: string | undefined;
  actions?: ReactNode;
  level?: 1 | 2 | 3 | 4;
}) {
  const Heading = `h${level}` as const;
  return (
    <header className={s.row}>
      <div className={s.text}>
        <Heading className={s.title}>{title}</Heading>
        {description ? <p className={s.description}>{description}</p> : null}
      </div>
      {actions ? <div className={s.actions}>{actions}</div> : null}
    </header>
  );
}
