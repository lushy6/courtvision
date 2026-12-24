/** Request boundary for acceptance instrumentation; aggregate measurements live outside spy history. */
export async function measuredRequest<T>(run: () => Promise<T>, releaseHistory: () => void): Promise<T> {
  try { return await run(); } finally { releaseHistory(); }
}
