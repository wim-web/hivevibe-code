import { Children, isValidElement, type ComponentProps, type ReactNode } from "react";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./select";
import { cn } from "./cn";

type FieldSelectProps = {
  id?: string;
  "aria-label"?: string;
  autoFocus?: boolean;
  title?: string;
  className?: string;
  required?: boolean;
  alignItemWithTrigger?: boolean;
  disabled?: boolean;
  value: string | number;
  valueLabel?: ReactNode;
  onValueChange: (value: string) => void;
  children: ReactNode;
};

export function FieldSelect({ value, valueLabel, onValueChange, required, disabled, children, className, alignItemWithTrigger = false, ...trigger }: FieldSelectProps) {
  const items = Children.toArray(children).flatMap(child => {
    if (!isValidElement<ComponentProps<typeof SelectItem>>(child) || child.type !== SelectItem) return [];
    return [{ value: String(child.props.value), label: child.props.children }];
  });
  return <Select<string> items={items} value={String(value)} required={required} disabled={disabled}
    onValueChange={next => { if (next !== null) onValueChange(next); }}>
    <SelectTrigger {...trigger} size="sm" className={cn("min-w-0 max-w-full", className)}>
      <SelectValue>{valueLabel}</SelectValue>
    </SelectTrigger>
    <SelectPopup align={alignItemWithTrigger ? "start" : "end"} alignItemWithTrigger={alignItemWithTrigger}>{children}</SelectPopup>
  </Select>;
}

export { SelectItem };
