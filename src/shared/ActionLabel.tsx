import type { ReactElement } from "react";
import type { CheckIcon } from "./design-system/icons";
import styles from "./ActionLabel.module.css";

/** What an action shows in its own button once it ends: an icon and words,
 * such as a check and "Removed". */
export type ActionResult = { Icon: typeof CheckIcon; text: string };

/** The contents of a labelled action button that reports its result in place:
 * the label becomes the result's icon and words. It holds the width of the
 * state it isn't showing, so an action that works never resizes its button.
 * `done` is the success words, such as "Copied" or "Removed", reserved while
 * the button rests. */
export function ActionLabel({
  label,
  icon,
  done,
  result,
}: {
  /** The resting label, such as "Remove". */
  label: string;
  /** The resting icon, if the button has one. The result's icon replaces it. */
  icon?: ReactElement | undefined;
  done: string;
  /** The result to show now, or nothing while the button rests. */
  result?: ActionResult | undefined;
}) {
  const reserve = result ? label : done;
  const resultIcon = result && <result.Icon size={16} aria-hidden="true" />;
  return icon ? (
    <>
      {resultIcon ?? icon}
      <span className={styles.label} data-reserve={reserve}>
        {result?.text ?? label}
      </span>
    </>
  ) : (
    <span className={styles.label} data-reserve={reserve} data-alone="">
      {result ? (
        <span className={styles.result}>
          {resultIcon}
          {result.text}
        </span>
      ) : (
        label
      )}
    </span>
  );
}
