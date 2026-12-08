/* A one-line notice above the view's body, in a polite live region, with an
 * optional Dismiss button. */
import { Button } from "../Button";
import s from "./NoticeBar.module.css";

export function NoticeBar({ text, onDismiss }: { text: string; onDismiss?: () => void }) {
  return (
    <div className={s.bar} role="status">
      <span className={s.text}>{text}</span>
      {onDismiss ? (
        <Button variant="ghost" size="sm" onClick={onDismiss}>
          Dismiss
        </Button>
      ) : null}
    </div>
  );
}
