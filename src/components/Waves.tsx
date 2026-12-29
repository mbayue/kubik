import { useEffect, useRef } from "react";

const ROW = 34;

/** Short wave strokes across open water. Decorative and still. */
export function Waves() {
  const svgRef = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const draw = () => {
      const width = svg.clientWidth;
      const height = svg.clientHeight;
      let path = "";
      for (let row = 0; row * ROW < height; row++) {
        let x = ((row * 137) % 190) - 60;
        while (x < width) {
          const length = 22 + ((((row * 31 + x) % 40) + 40) % 40);
          path += `M${Math.round(x)} ${row * ROW + 14}q${length / 4} -5 ${length / 2} 0t${length / 2} 0`;
          x += 170 + ((((x * 7 + row * 53) % 120) + 120) % 120);
        }
      }
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
      svg.firstElementChild?.setAttribute("d", path);
    };
    const observer = new ResizeObserver(draw);
    observer.observe(svg);
    return () => observer.disconnect();
  }, []);

  return (
    <svg
      ref={svgRef}
      aria-hidden="true"
      className="absolute top-0 left-[-50vw] h-[calc(100%+4rem)] w-[200vw] opacity-35"
    >
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}
