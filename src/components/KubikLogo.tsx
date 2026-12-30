import type { SVGProps } from "react";

/** A cube house, drawn in one line. */
export function KubikLogo(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 26 26"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinejoin="round"
      {...props}
    >
      <path d="M13 2 23.500 7.700v10.600L13 24 2.500 18.300V7.700z" />
      <path d="M2.500 7.700 13 13.300l10.500-5.600M13 13.300V24" />
    </svg>
  );
}
