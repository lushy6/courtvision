/** Empty means no cash leg; all supplied values must be positive safe whole dollars. */
export function cashInputError(value: string): string | null {
  if (value === '') return null;
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0
    ? null : 'Enter a positive whole-dollar amount no greater than 9007199254740991, or leave blank.';
}
