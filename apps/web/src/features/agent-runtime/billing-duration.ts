export interface ArrearsParts {
  days: number;
  hours: number;
  minutes: number;
}

/** Whole days, hours and minutes between the start of the arrears and `now`. */
export function arrearsParts(since: string, now: number): ArrearsParts {
  const start = Date.parse(since);
  const totalMinutes = Number.isNaN(start) ? 0 : Math.floor(Math.max(0, now - start) / 60_000);
  return {
    days: Math.floor(totalMinutes / 1_440),
    hours: Math.floor((totalMinutes % 1_440) / 60),
    minutes: totalMinutes % 60,
  };
}
