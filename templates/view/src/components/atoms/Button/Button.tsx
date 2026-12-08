/* A button in three looks. `busy` marks it aria-busy without a spinner:
 * the kit's design rules ban looping animation, so the label says what is
 * happening instead ("Loading more"). */
import type { ButtonHTMLAttributes } from "react";
import s from "./Button.module.css";

export function Button({
  variant = "primary",
  size = "md",
  busy = false,
  className,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost";
  size?: "sm" | "md";
  busy?: boolean;
}) {
  const classes = [s.button, s[variant], s[size], className].filter(Boolean).join(" ");
  return <button type={type} className={classes} aria-busy={busy || undefined} {...rest} />;
}
