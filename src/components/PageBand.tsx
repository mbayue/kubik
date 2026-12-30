import type { ReactNode } from "react";
import { HarborScene } from "@/components/HarborScene";

/** Strip of the bay behind a workspace title, with its description and live totals below. */
export function PageBand({ children }: { children: ReactNode }) {
  return (
    <div className="core-page-band">
      <HarborScene scene="strip" calm />
      <div className="relative flex flex-col justify-between gap-x-10 gap-y-5 lg:flex-row lg:items-end">
        {children}
      </div>
    </div>
  );
}
