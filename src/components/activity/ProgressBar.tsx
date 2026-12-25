import { cn } from "@/lib/utils";

/** How far the work is, under the line that says it in words. Give it the step as `key`, so the next step starts empty instead of running backwards. */
export function ProgressBar({ value, className }: { value: number | null; className?: string }) {
  if (value === null) return null;
  return (
    <span aria-hidden="true" className={cn("block h-1 w-full max-w-64 overflow-hidden rounded-full bg-muted-foreground/20", className)}>
      <span
        className="block h-full rounded-full bg-blue-500 transition-[width] duration-700 ease-out motion-reduce:transition-none"
        style={{ width: `${value}%` }}
      />
    </span>
  );
}
