import { useState, type ComponentType, type ReactNode } from "react";
type IconComponent = ComponentType<{ className?: string }>;
import { ChevronDown, CircleCheck, Info, TriangleAlert } from "lucide-react";
import { useLocale, useTranslations } from "use-intl";
import { cn } from "@/lib/utils";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

/** A selected tile: a strong neutral border, a faint fill and a check mark. */
export const selectedTile = "border-primary bg-primary/[0.04] dark:bg-primary/[0.06]";
export const selectedTileIcon = "bg-primary text-primary-foreground";

interface SettingsCardProps {
  icon: IconComponent;
  title: string;
  /** Renders a switch in the header; the card is toggled as a whole. */
  enabled?: boolean;
  onEnabledChange?: (enabled: boolean) => void;
  /** Custom element on the right side of the header (e.g. a Test button). */
  /** Right after the title, away from the switch. */
  titleAction?: ReactNode;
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
  titleAction,
  headerAction,
  footer,
  footerBusy,
  className,
  children,
}: SettingsCardProps) {
  const t = useTranslations("config.ui");
  const locale = useLocale();
  // The title sits mid-sentence in the toggle's label. German keeps its
  // capitals there (nouns are always capitalized).
  const inlineTitle = locale === "de" ? title : title.toLocaleLowerCase(locale);
  return (
    <div
      className={cn(
        "flex flex-col rounded-xl border border-border bg-card overflow-hidden",
        className
      )}
    >
      <div className="flex items-center justify-between gap-3 px-6 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <Icon className="h-5 w-5 shrink-0 text-muted-foreground" />
          <h3 className="text-base font-semibold sm:shrink-0">{title}</h3>
          {titleAction}
        </div>
        <div className="flex shrink-0 items-center gap-3">
          {headerAction}
          {onEnabledChange && (
            <Switch
              checked={enabled}
              onCheckedChange={onEnabledChange}
              aria-label={t("enableTitle", { title: inlineTitle })}
            />
          )}
        </div>
      </div>
      <div className="border-t border-border" />
      <div className="flex min-h-0 flex-1 flex-col">{children}</div>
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
          <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-semibold tracking-wider text-secondary-foreground">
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
  /**
   * A control such as a dropdown, a number box or a button. It sits beside
   * the text where the row is wide enough and under it where it is not, so a
   * narrow card (a phone, or two cards side by side) does not squeeze the
   * label and description into a thin column. Size it with the row container,
   * e.g. `w-full @min-[24rem]/row:w-[150px]`.
   */
  right?: ReactNode;
  /** Kept on the right at every width: a switch or a small badge. */
  aside?: ReactNode;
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
  aside,
  subContent,
  align,
  className,
}: OptionRowProps) {
  const text = (
    <div className="min-w-0 space-y-1">
      <div className="flex items-center gap-2">
        {Icon && <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
        {/* Badge and info mark follow the label's last word when it wraps. */}
        <span className="text-sm font-medium leading-snug @min-[24rem]/row:leading-none">
          {label}
          {badge && (
            <span className="ml-2 inline-block rounded-full bg-secondary px-2 py-0.5 align-middle text-[10px] font-semibold leading-normal tracking-wider text-secondary-foreground">
              {badge}
            </span>
          )}
          {info && (
            <span className="ml-2 inline-flex align-[-2px]">
              <InfoHint content={info} />
            </span>
          )}
        </span>
      </div>
      {description && (
        <p className="text-[13px] text-muted-foreground">{description}</p>
      )}
      {subContent}
    </div>
  );
  const wideAlign = align === "start" ? "@min-[24rem]/row:items-start" : "@min-[24rem]/row:items-center";

  return (
    <div className={cn("@container/row", className)}>
      {right && aside ? (
        // Text and switch on the first line; the control joins them where it fits.
        <div
          className={cn(
            "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2.5",
            "@min-[24rem]/row:grid-cols-[minmax(0,1fr)_auto_auto]"
          )}
        >
          <div className="col-start-1 row-start-1">{text}</div>
          <div className="col-span-2 row-start-2 @min-[24rem]/row:col-span-1 @min-[24rem]/row:col-start-2 @min-[24rem]/row:row-start-1 @min-[24rem]/row:pl-1">
            {right}
          </div>
          <div className="col-start-2 row-start-1 flex @min-[24rem]/row:col-start-3">{aside}</div>
        </div>
      ) : right ? (
        <div className={cn("flex flex-col gap-2.5 @min-[24rem]/row:flex-row @min-[24rem]/row:gap-4", wideAlign)}>
          <div className="flex-1 min-w-0">{text}</div>
          <div className="flex min-w-0 @min-[24rem]/row:shrink-0">{right}</div>
        </div>
      ) : (
        <div className={cn("flex gap-4", align === "start" ? "items-start" : "items-center")}>
          <div className="flex-1 min-w-0">{text}</div>
          {aside}
        </div>
      )}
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
      right={extra}
      aside={
        <Switch
          checked={checked}
          onCheckedChange={onCheckedChange}
          disabled={disabled}
          aria-label={rest.label}
        />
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
        "relative flex flex-1 items-start gap-3 rounded-lg border p-3.5 text-left transition-colors",
        selected
          ? selectedTile
          : "border-border hover:border-muted-foreground/40",
        disabled && "opacity-50 cursor-not-allowed"
      )}
    >
      <span
        className={cn(
          "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg",
          selected
            ? selectedTileIcon
            : "bg-muted text-muted-foreground"
        )}
      >
        <Icon className="h-3.5 w-3.5" />
      </span>
      <span className="flex-1 min-w-0 space-y-1">
        {/* The check mark sits in the corner of this row, with its space always
            kept free, so picking a tile never rewraps the text. */}
        <span className="flex items-center gap-1.5 pr-6">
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
        <CircleCheck className="absolute top-3.5 right-3.5 h-4 w-4 text-foreground" />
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
 * itself becomes a progress bar: a short segment slides along it.
 */
export function CardDivider({ busy }: { busy?: boolean } = {}) {
  const t = useTranslations("config.ui");
  if (!busy) return <div className="border-t border-border" />;
  return (
    <div className="relative border-t border-border" role="progressbar" aria-label={t("running")}>
      <div className="absolute inset-x-0 -top-px h-0.5 overflow-hidden bg-primary/15">
        <div className="cleanup-progress-bar absolute inset-y-0 w-1/3 rounded-full bg-primary" />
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

interface SettingsFoldProps {
  /** What is set now, in a few words. The parts are joined into one line. */
  summary: (string | false | null | undefined)[];
  title?: string;
  /** Something the settings inside delete: it shows while folded too. */
  warning?: string | false;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  children: ReactNode;
}

/** Settings most people set once: folded, one line says what they are set to. */
export function SettingsFold({ summary, title, warning, open, onOpenChange, className, children }: SettingsFoldProps) {
  const locale = useLocale();
  const [ownOpen, setOwnOpen] = useState(false);
  return (
    <Collapsible
      open={open ?? ownOpen}
      onOpenChange={onOpenChange ?? setOwnOpen}
      className={cn("rounded-lg border border-border bg-muted/30", className)}
    >
      <CollapsibleTrigger className="group flex w-full items-center gap-3 rounded-lg px-4 py-2.5 text-left outline-none transition-colors hover:bg-muted/60 focus-visible:ring-[3px] focus-visible:ring-ring/50">
        <span className="min-w-0 flex-1 space-y-0.5">
          {title && <span className="block text-sm font-medium">{title}</span>}
          <span className="block break-words text-[13px] text-muted-foreground">
            {summary.filter(Boolean).join(locale === "zh-CN" ? "，" : locale === "ar" ? "، " : ", ")}
          </span>
          {warning && (
            <span className="flex items-center gap-1.5 text-[13px] text-amber-700 dark:text-amber-500">
              <TriangleAlert className="h-3.5 w-3.5 shrink-0" />
              {warning}
            </span>
          )}
        </span>
        <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180 motion-reduce:transition-none" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="@container/fold border-t border-border p-4">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}
