import { getProviderFlag } from "@/lib/providerFlags";

export interface ProviderFlagProps {
  providerId: string | null | undefined;
  size?: "sm" | "lg";
  /** Faded, for a Provider that can't take a Run right now. */
  muted?: boolean;
}

/** The Provider's signal flag. Always sits next to the Provider name. */
export function ProviderFlag({ providerId, size, muted }: ProviderFlagProps) {
  const { ink, red } = getProviderFlag(providerId);
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 27 20"
      className="provider-flag"
      data-size={size}
      data-muted={muted || undefined}
    >
      <path d="M0 0h27v20H0z" fill="var(--core-paper)" />
      {ink && <path d={ink} fill="currentColor" fillRule="evenodd" />}
      {red && <path d={red} fill="var(--flag)" />}
      <path
        d="M.75.75h25.500v18.500H.75z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      />
    </svg>
  );
}
