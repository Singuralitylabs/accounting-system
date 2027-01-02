// A saved value that is no longer an active option stays visible and selectable.
export const withCurrent = (
  options: string[],
  current: string | null | undefined,
) => (current && !options.includes(current) ? [...options, current] : options);
