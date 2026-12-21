import { useSyncExternalStore } from "react";

/**
 * Whether this is the page someone is looking at: the tab in front, in the
 * window that has the focus. Only that page updates live, however many are
 * open. The others keep what they show and catch up when they are gone back to.
 */
export function isPageInFocus(): boolean {
  if (typeof document === "undefined") return true;
  if (document.visibilityState === "hidden") return false;
  if (document.hasFocus()) return true;
  // Phones show one page at a time, and not all of them say it has the focus.
  // Inside another page, as in Home Assistant, it only has it after a click.
  return window.parent !== window || !window.matchMedia("(hover: hover)").matches;
}

function subscribe(onChange: () => void): () => void {
  // Firefox still says the page has the focus while it tells about losing it.
  const later = () => setTimeout(onChange, 0);
  window.addEventListener("focus", later);
  window.addEventListener("blur", later);
  document.addEventListener("visibilitychange", later);
  return () => {
    window.removeEventListener("focus", later);
    window.removeEventListener("blur", later);
    document.removeEventListener("visibilitychange", later);
  };
}

export function usePageInFocus(): boolean {
  return useSyncExternalStore(subscribe, isPageInFocus, () => true);
}
