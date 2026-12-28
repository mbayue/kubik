import type { SVGProps } from "react";

/** Three cube faces: top, left and right. */
export function KubikLogo(props: SVGProps<SVGSVGElement>) {
  return (
    <svg aria-hidden="true" viewBox="0 0 32 32" fill="currentColor" {...props}>
      <path d="M16 1 30 8 16 15 2 8zM1 11l14 7v13L1 24zM31 11v13l-14 7V18z" />
    </svg>
  );
}
