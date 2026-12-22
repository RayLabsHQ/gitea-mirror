import { useEffect, useRef, type ReactNode } from "react";
import { ChevronDown, LoaderCircle, MoreVertical, type LucideIcon } from "lucide-react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

/** The look of an icon that links to a row's page on the source or the destination. */
export const linkIconClass =
  "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export interface RowAction {
  label: string;
  icon: LucideIcon;
  run: () => unknown;
  title?: string;
}

/** A row's main action, and a menu with the rest. On a phone the action is its icon. */
export function RowActions({
  action,
  disabled,
  busy,
  menuDisabled,
  compact = false,
  emphasized = false,
  onMenuOpenChange,
  children,
}: {
  action: RowAction;
  disabled: boolean;
  /** Shows a spinner in place of its icon. */
  busy: boolean;
  menuDisabled: boolean;
  compact?: boolean;
  emphasized?: boolean;
  /** Also called with false when the row goes away with its menu open. */
  onMenuOpenChange?: (open: boolean) => void;
  /** The menu's items. */
  children: ReactNode;
}) {
  const t = useTranslations("list");
  const menuOpenChange = useRef(onMenuOpenChange);
  menuOpenChange.current = onMenuOpenChange;
  useEffect(() => () => menuOpenChange.current?.(false), []);
  const Icon = busy ? LoaderCircle : action.icon;
  const variant = emphasized ? "default" : "ghost";
  return (
    <DropdownMenu onOpenChange={onMenuOpenChange}>
      {/* Fills the Actions column, so every row's buttons share their edges. */}
      <div className={compact ? "flex shrink-0" : "flex w-full"}>
        <Button
          variant={variant}
          size={compact ? "icon" : "default"}
          disabled={disabled}
          onClick={() => void action.run()}
          title={action.title ?? (compact ? action.label : undefined)}
          className={compact ? "h-9 w-9" : "min-w-0 flex-1 justify-start rounded-r-none"}
        >
          <Icon className={cn("h-4 w-4", busy && "animate-spin")} />
          <span className={compact ? "sr-only" : "ml-1 truncate"}>{action.label}</span>
        </Button>
        <DropdownMenuTrigger asChild>
          <Button
            variant={compact ? "ghost" : variant}
            size={compact ? "icon" : "default"}
            disabled={menuDisabled}
            aria-label={t("moreActions")}
            className={compact ? "h-9 w-8" : cn("rounded-l-none border-l px-2", emphasized && "border-primary-foreground/20")}
          >
            {compact ? <MoreVertical className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
          </Button>
        </DropdownMenuTrigger>
      </div>
      <DropdownMenuContent align="end">{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}
