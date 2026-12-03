import { Button } from "../../shared/design-system/ui/Button";
import { setSeeAllStyle, useSeeAllStyle } from "../../shared/see-all-style";

const NAMES = { grow: "Grow", subnav: "Subnav" } as const;

/** TEMPORARY: flips the sidebar cards' "See more" between its two
 * experiences, for comparing them. Remove with see-all-style. */
export function SeeAllStyleSwitch() {
  const style = useSeeAllStyle();
  const next = style === "grow" ? "subnav" : "grow";
  return (
    <div className="shell-see-all-switch">
      <Button
        variant="ghost"
        size="sm"
        title={`Switch See more to ${NAMES[next]}`}
        onClick={() => setSeeAllStyle(next)}
      >
        See more: {NAMES[style]}
      </Button>
    </div>
  );
}
