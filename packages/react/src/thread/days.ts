// Day separators: a separator goes before the first message of each calendar day. "Day" means the
// viewer's local day, or the day in `timeZone` (an IANA name) when one is given.

const formats = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string | undefined): Intl.DateTimeFormat {
  const name = timeZone ?? "";
  let format = formats.get(name);
  if (format === undefined) {
    // en-CA prints the date as YYYY-MM-DD, which sorts and compares as a plain string.
    format = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", ...(timeZone === undefined ? {} : { timeZone }) });
    formats.set(name, format);
  }
  return format;
}

/** The calendar day of a time (milliseconds since the epoch) as `YYYY-MM-DD`. */
export function dayKey(at: number, timeZone?: string): string {
  return formatter(timeZone).format(at);
}

/** True when both times fall on the same calendar day. */
export function sameDay(a: number, b: number, timeZone?: string): boolean {
  return dayKey(a, timeZone) === dayKey(b, timeZone);
}

/** True when a message sent at `at` is the first of its day, `previous` being the time of the message before it (if any). */
export function startsDay(previous: number | undefined, at: number, timeZone?: string): boolean {
  return previous === undefined || !sameDay(previous, at, timeZone);
}
