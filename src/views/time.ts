// In UTC: the server doesn't know the reader's time zone, and there's no i18n.
export function formatTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}
