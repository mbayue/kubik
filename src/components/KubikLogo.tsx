import type { SVGProps } from "react";

/**
 * Geometric isometric cube emblem from the Core landing design.
 */
export function KubikLogo(props: SVGProps<SVGSVGElement>) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" {...props}>
      <path
        fill="currentColor"
        stroke="none"
        d="M12 0 24 6 12 12 0 6z M0 8l11 5.5v4L0 12zM0 14l11 5.5V24L0 18zM13 13.5 24 8v10l-11 6z"
      />
    </svg>
  );
}
