/** No third-party portraits ship with the public copy. */
export const COACH_PORTRAITS: Readonly<Record<string, { headshotUrl: string; sourceUrl: string }>> = {};

export function coachHeadshot(name: string): string | undefined {
  return COACH_PORTRAITS[name]?.headshotUrl;
}
