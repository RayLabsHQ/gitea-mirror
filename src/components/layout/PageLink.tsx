import type { ComponentProps } from "react";
import { withBase } from "@/lib/base-path";

/**
 * A link to another page of the app, by its path without the base path, such
 * as "/repositories?status=failed". A plain click switches the page without
 * loading the app anew; the layout and the sidebar follow the address.
 */
export function PageLink({ href, onClick, ...props }: ComponentProps<"a"> & { href: string }) {
  const url = withBase(href);
  return (
    <a
      {...props}
      href={url}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        window.history.pushState({}, "", url);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }}
    />
  );
}
