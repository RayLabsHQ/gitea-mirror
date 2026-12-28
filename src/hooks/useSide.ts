import { useDirection } from "@radix-ui/react-direction";

type Side = "top" | "right" | "bottom" | "left";

/** Radix places "left" and "right" on the screen, so swap them when the page runs right to left. */
export function useSide(side: Side | undefined): Side | undefined {
  const rtl = useDirection() === "rtl";
  if (!rtl) return side;
  return side === "left" ? "right" : side === "right" ? "left" : side;
}
