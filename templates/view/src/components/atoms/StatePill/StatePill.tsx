/* A short state label. The words carry the meaning; the tone only adds
 * colour, so the state never rests on colour alone. */
import type { ReactNode } from "react";
import s from "./StatePill.module.css";

export type StatePillTone = "neutral" | "ok" | "warn" | "crit";

export function StatePill({
  tone = "neutral",
  children,
}: {
  tone?: StatePillTone;
  children: ReactNode;
}) {
  return <span className={`${s.pill} ${s[tone]}`}>{children}</span>;
}
