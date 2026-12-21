import type { ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";
import { cn } from "@/lib/utils";

/** A column's title that sorts by it; a second click turns the order around. */
export function SortHeader<Field extends string>({
  field,
  sort,
  onSort,
  title,
  align = "start",
  className,
  children,
}: {
  field: Field;
  sort: { field: Field; desc: boolean };
  onSort: (field: Field) => void;
  title?: string;
  /** At the end the arrow comes first and takes no room, so the title lines up with the numbers below it. */
  align?: "start" | "end";
  className?: string;
  children: ReactNode;
}) {
  const active = sort.field === field;
  const Icon = active ? (sort.desc ? ArrowDown : ArrowUp) : ChevronsUpDown;
  return (
    <div className={cn("px-3 text-sm font-medium", align === "end" && "flex justify-end", className)}>
      <button
        type="button"
        onClick={() => onSort(field)}
        title={title}
        className="group relative -mx-1 inline-flex max-w-full cursor-pointer items-center gap-1 rounded-sm px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="truncate">{children}</span>
        <Icon
          aria-hidden
          className={cn(
            "h-3.5 w-3.5 shrink-0",
            align === "end" && "absolute right-full",
            active
              ? "text-foreground"
              : "text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
          )}
        />
      </button>
    </div>
  );
}
