import type { ReactNode } from "react";
import { DitherScene, type DitherSceneProps } from "@/components/DitherScene";

export interface PageBandProps {
  scene: DitherSceneProps["scene"];
  focus: DitherSceneProps["focus"];
  children: ReactNode;
}

/** Full-width illustrated band behind a workspace title and its live totals. */
export function PageBand({ scene, focus, children }: PageBandProps) {
  return (
    <div className="core-page-band">
      <DitherScene scene={scene} focus={focus} calm className="is-dimmed" />
      <div className="relative flex flex-col justify-between gap-5 lg:flex-row lg:items-end">
        {children}
      </div>
    </div>
  );
}
