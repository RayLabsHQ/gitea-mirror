import type { ComponentType, ReactNode } from "react";
type IconComponent = ComponentType<{ className?: string }>;
import { CircleCheck, Info } from "lucide-react";
import { cn } from "@/lib/utils";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

/** Indigo accent used across the redesigned settings surfaces. */
export const accentSwitch =
  "data-[state=checked]:bg-indigo-500 dark:data-[state=checked]:bg-indigo-500";

interface SettingsCardProps {
  icon: IconComponent;
  title: string;
  /** Renders a switch in the header; the card is toggled as a whole. */
  enabled?: boolean;
  onEnabledChange?: (enabled: boolean) => void;
  /** Custom element on the right side of the header (e.g. a Test button). */
  headerAction?: ReactNode;
  footer?: ReactNode;
  /** The line above the footer shows progress, for a run reported in the footer. */
  footerBusy?: boolean;
  className?: string;
  children: ReactNode;
}

export function SettingsCard({
  icon: Icon,
  title,
  enabled,
  onEnabledChange,
  headerAction,
  footer,
  footerBusy,
  className,
  children,
}: SettingsCardProps) {
  return (
    <div
      className={cn(
        "flex flex-col rounded-xl border border-border bg-card overflow-hidden",
        className
      )}
    >
      <div className="flex items-center justify-between px-6 py-4">
        <div className="flex items-center gap-3">
          <Icon className="h-5 w-5 text-muted-foreground" />
          <h3 className="text-base font-semibold">{title}</h3>
        </div>
        <div className="flex items-center gap-3">
          {headerAction}
          {onEnabledChange && (
            <Switch
              checked={enabled}
              onCheckedChange={onEnabledChange}
              className={accentSwitch}
              aria-label={`Enable ${title.toLowerCase()}`}
            />
          )}
        </div>
      </div>
      <div className="border-t border-border" />
      <div className="flex-1 flex flex-col">{children}</div>
      {footer && (
        <>
          <CardDivider busy={footerBusy} />
          <div className="flex items-center justify-between gap-4 px-6 py-3.5">
            {footer}
          </div>
        </>
      )}
    </div>
  );
}

export function SectionTitle({
  children,
  badge,
  action,
}: {
  children: ReactNode;
  badge?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between">
      <div className="flex items-center gap-2">
        <span className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">
          {children}
        </span>
        {badge && (
          <span className="rounded-full bg-indigo-500/10 px-2 py-0.5 text-[10px] font-semibold tracking-wider text-indigo-500">
            {badge}
          </span>
        )}
      </div>
      {action}
    </div>
  );
}

export function InfoHint({ content }: { content: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex cursor-help text-muted-foreground/50 hover:text-muted-foreground">
          <Info className="h-3.5 w-3.5" />
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{content}</TooltipContent>
    </Tooltip>
  );
}

interface OptionRowProps {
  icon?: IconComponent;
  label: string;
  description?: string;
  info?: ReactNode;
  badge?: string;
  /** Control rendered on the right (switch, pill, input...). */
  right?: ReactNode;
  /** Rendered under the description, e.g. a link that opens a sub-dialog. */
  subContent?: ReactNode;
  /** Rows whose control is a stack of fields (two inputs) sit top-aligned. */
  align?: "center" | "start";
  className?: string;
}

export function OptionRow({
  icon: Icon,
  label,
  description,
  info,
  badge,
  right,
  subContent,
  align,
  className,
}: OptionRowProps) {
  return (
    <div
      className={cn(
        "flex gap-4",
        align === "start" ? "items-start" : "items-center",
        className
      )}
    >
      <div className="flex-1 min-w-0 space-y-1">
        <div className="flex items-center gap-2">
          {Icon && <Icon className="h-3.5 w-3.5 text-muted-foreground" />}
          <span className="text-sm font-medium leading-none">{label}</span>
          {badge && (
            <span className="rounded-full bg-indigo-500/10 px-2 py-0.5 text-[10px] font-semibold tracking-wider text-indigo-500">
              {badge}
            </span>
          )}
          {info && <InfoHint content={info} />}
        </div>
        {description && (
          <p className="text-[13px] text-muted-foreground">{description}</p>
        )}
        {subContent}
      </div>
      {right}
    </div>
  );
}

/** Switch row shorthand used by most option lists. */
export function SwitchRow(
  props: Omit<OptionRowProps, "right"> & {
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
    disabled?: boolean;
    /** Extra element rendered between text and switch (e.g. "Latest 10"). */
    extra?: ReactNode;
  }
) {
  const { checked, onCheckedChange, disabled, extra, ...rest } = props;
  return (
    <OptionRow
      {...rest}
      right={
        <div className="flex items-center gap-3">
          {extra}
          <Switch
            checked={checked}
            onCheckedChange={onCheckedChange}
            disabled={disabled}
            className={accentSwitch}
            aria-label={rest.label}
          />
        </div>
      }
    />
  );
}

interface OptionTileProps {
  icon: IconComponent;
  label: string;
  description: string;
  selected: boolean;
  onSelect: () => void;
  info?: ReactNode;
  disabled?: boolean;
}

/** Selection tile ("variant C"): icon chip, label with info, description,
 *  and a check mark only on the selected tile. */
export function OptionTile({
  icon: Icon,
  label,
  description,
  selected,
  onSelect,
  info,
  disabled,
}: OptionTileProps) {
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={disabled}
      aria-pressed={selected}
      className={cn(
        "flex flex-1 items-start gap-3 rounded-lg border p-3.5 text-left transition-colors",
        selected
          ? "border-indigo-500 bg-indigo-500/10"
          : "border-border hover:border-muted-foreground/40",
        disabled && "opacity-50 cursor-not-allowed"
      )}
    >
      <span
        className={cn(
          "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg",
          selected
            ? "bg-indigo-500/20 text-indigo-400"
            : "bg-muted text-muted-foreground"
        )}
      >
        <Icon className="h-3.5 w-3.5" />
      </span>
      <span className="flex-1 min-w-0 space-y-1">
        <span className="flex items-center gap-1.5">
          <span
            className={cn(
              "text-[13px] font-medium leading-none",
              selected ? "text-foreground" : "text-muted-foreground"
            )}
          >
            {label}
          </span>
          {info && <InfoHint content={info} />}
        </span>
        <span className="block text-[11px] leading-relaxed text-muted-foreground">
          {description}
        </span>
      </span>
      {selected && (
        <CircleCheck className="h-4 w-4 shrink-0 text-indigo-500" />
      )}
    </button>
  );
}

interface SegmentedControlProps<T extends string> {
  options: { value: T; label: string; icon?: IconComponent }[];
  value: T;
  onChange: (value: T) => void;
  className?: string;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  className,
}: SegmentedControlProps<T>) {
  return (
    <div
      className={cn(
        "flex w-full gap-1 rounded-lg bg-muted p-1",
        className
      )}
      role="tablist"
    >
      {options.map((opt) => {
        const active = opt.value === value;
        const OptIcon = opt.icon;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(opt.value)}
            className={cn(
              "flex h-8 flex-1 items-center justify-center gap-1.5 rounded-md text-xs transition-colors",
              active
                ? "bg-background font-medium text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {OptIcon && <OptIcon className="h-3 w-3" />}
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function StatusFooterItem({
  icon: Icon,
  label,
  value,
  valueClassName,
}: {
  icon: IconComponent;
  label: string;
  value?: ReactNode;
  valueClassName?: string;
}) {
  // With a value ("Next run" and a date), the label and the value each stay
  // whole; where they do not fit side by side the value moves under the
  // label instead of breaking into pieces. A label alone is a sentence and
  // wraps normally.
  const hasValue = value !== undefined;
  return (
    <div
      className={cn(
        "flex items-center gap-2 text-xs text-muted-foreground/70",
        hasValue && "flex-wrap gap-y-0.5"
      )}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" />
      <span className={cn(hasValue && "whitespace-nowrap")}>{label}</span>
      {hasValue && (
        <span className={cn("whitespace-nowrap font-medium text-muted-foreground", valueClassName)}>
          {value}
        </span>
      )}
    </div>
  );
}

/**
 * Divider between sections inside a SettingsCard. While `busy`, the line
 * itself becomes a progress bar: a short indigo segment slides along it.
 */
export function CardDivider({ busy }: { busy?: boolean } = {}) {
  if (!busy) return <div className="border-t border-border" />;
  return (
    <div className="relative border-t border-border" role="progressbar" aria-label="Running">
      <div className="absolute inset-x-0 -top-px h-0.5 overflow-hidden bg-indigo-500/15">
        <div className="cleanup-progress-bar absolute inset-y-0 w-1/3 rounded-full bg-indigo-500" />
      </div>
    </div>
  );
}

/** Standard padded section body inside a SettingsCard. */
export function CardSection({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return <div className={cn("space-y-4 p-6", className)}>{children}</div>;
}
