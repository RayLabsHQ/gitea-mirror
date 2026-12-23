import type { ComponentType } from "react";
import { ExternalLink } from "lucide-react";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

/** A link out of the app at the foot of the sidebar; collapsed, only its icon. */
export function SidebarLink({
  href,
  label,
  icon: Icon,
  iconClassName,
  isCollapsed,
  onClick,
}: {
  href: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  iconClassName?: string;
  isCollapsed: boolean;
  onClick?: () => void;
}) {
  return (
    <TooltipProvider>
      <Tooltip delayDuration={0}>
        <TooltipTrigger asChild>
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={label}
            onClick={onClick}
            className={cn(
              "flex items-center rounded-md text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground",
              isCollapsed
                ? "md:mx-auto md:h-12 md:w-12 md:justify-center md:p-0 xl:mx-0 xl:h-auto xl:w-full xl:justify-start xl:px-3 xl:py-2 w-full px-3 py-3"
                : "w-full px-3 py-3 md:py-2",
            )}
          >
            <Icon
              className={cn(
                "flex-shrink-0",
                isCollapsed
                  ? "md:h-5 md:w-5 md:mr-0 xl:h-4 xl:w-4 xl:mr-3 h-5 w-5 mr-3"
                  : "h-5 w-5 md:h-4 md:w-4 mr-3",
                iconClassName,
              )}
            />
            <span className={cn(isCollapsed ? "md:hidden xl:inline" : "inline")}>{label}</span>
            <ExternalLink
              aria-hidden="true"
              className={cn("ml-auto h-3 w-3 opacity-60", isCollapsed ? "md:hidden xl:block" : "block")}
            />
          </a>
        </TooltipTrigger>
        <TooltipContent side="right" className={cn("hidden", isCollapsed && "md:block xl:hidden")}>
          {label}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
