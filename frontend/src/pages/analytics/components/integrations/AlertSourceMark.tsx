import type { IntegrationVendor } from './vendorConfig';

interface Props {
  vendor: IntegrationVendor;
  sourceType: string | undefined;
}

/** Marks an alert whose source counts differently (`vendor.sourceMarks`); nothing for every other alert. */
export default function AlertSourceMark({ vendor, sourceType }: Props) {
  const mark = sourceType ? vendor.sourceMarks?.[sourceType] : undefined;
  if (!mark) return null;
  return (
    <span
      className="inline-flex shrink-0 items-center whitespace-nowrap rounded border border-border px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
      title={mark.title}
    >
      {mark.label}
    </span>
  );
}
