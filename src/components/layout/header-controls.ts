import { useRef } from "react";

/**
 * A control inside the header's pill (Live, the clock, the language menu):
 * quiet until hovered or open, then lifted like the theme switcher's choice.
 */
export const headerControl =
  "h-8 gap-1.5 rounded-md px-2.5 has-[>svg]:px-2.5 text-muted-foreground shadow-none hover:bg-background hover:text-foreground hover:shadow-sm dark:hover:bg-background data-[state=open]:bg-background data-[state=open]:text-foreground data-[state=open]:shadow-sm focus-visible:z-10";

/**
 * A menu opened with the mouse gives focus back to its button without the
 * focus ring; one opened with the keyboard keeps it, so keyboard users still
 * see where they are.
 */
export function useMenuFocusReturn() {
  const openedByPointer = useRef(false);
  return {
    trigger: {
      onPointerDown: () => {
        openedByPointer.current = true;
      },
      onKeyDown: () => {
        openedByPointer.current = false;
      },
    },
    content: {
      onCloseAutoFocus: (event: Event) => {
        if (openedByPointer.current) event.preventDefault();
      },
    },
  };
}
