import type { ReactElement } from "react";
import { initials } from "@narada/ui-shared";

/** A round picture, or the initials of `name` when there is none. Decorative: the name is always next to it. */
export function Avatar(props: { name: string; url: string | null }): ReactElement {
  return (
    <span className="narada-avatar" aria-hidden="true">
      {props.url === null ? initials(props.name) : <img src={props.url} alt="" loading="lazy" decoding="async" />}
    </span>
  );
}
