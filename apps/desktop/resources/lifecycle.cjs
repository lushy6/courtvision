// The IPC channel closes even if the desktop process crashes or is killed.
// The API has its own graceful SQLite shutdown handlers.
if (process.env.NBA_API_URL) {
  process.on('disconnect', () => process.exit(0));
  process.on('message', (message) => { if (message === 'shutdown') process.exit(0); });
}
