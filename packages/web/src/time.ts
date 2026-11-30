/** Local wall time for an ISO timestamp. Invalid input is returned unchanged. */
export function formatLocalTime(
  iso: string,
  options?: { timeZone?: string; locales?: Intl.LocalesArgument },
): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(options?.locales, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
    timeZone: options?.timeZone,
  }).format(date);
}
