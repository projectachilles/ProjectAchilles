/** `fallback`, followed by the error's own message when it is a non-empty string. */
export function errorText(fallback: string, err: unknown): string {
  const message = (err as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' && message ? `${fallback} ${message}` : fallback;
}
