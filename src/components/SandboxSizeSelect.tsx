import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { SizeChoice, SizeSelectItem } from "@/lib/sandboxSizes";

const TRIGGER_CLASS =
  "min-h-11 w-full bg-[var(--core-paper)] text-[14px] sm:min-h-9";

export interface SandboxSizeSelectProps {
  id?: string;
  items: SizeSelectItem[];
  value: SizeChoice;
  onValueChange: (value: SizeChoice) => void;
  ariaLabel: string;
  disabled?: boolean;
  /** Extra trigger classes a screen needs on top of the paper-fill default. */
  triggerClassName?: string;
}

/** Sandbox Size dropdown for the Run forms, the Race Playground and the demo Session launcher. */
export function SandboxSizeSelect({
  id,
  items,
  value,
  onValueChange,
  ariaLabel,
  disabled,
  triggerClassName,
}: SandboxSizeSelectProps) {
  return (
    <Select
      items={items}
      value={value}
      onValueChange={(next) => {
        if (next) onValueChange(next);
      }}
      disabled={disabled}
    >
      <SelectTrigger
        id={id}
        aria-label={ariaLabel}
        className={
          triggerClassName
            ? `${TRIGGER_CLASS} ${triggerClassName}`
            : TRIGGER_CLASS
        }
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false}>
        <SelectGroup>
          {items.map((item) => (
            <SelectItem
              key={item.value}
              value={item.value}
              disabled={item.disabled}
            >
              {item.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}
