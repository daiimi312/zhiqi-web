export async function register() {
  if (
    process.env.NEXT_RUNTIME === 'nodejs' &&
    (process.env.DATABASE_URL || process.env.NODE_ENV !== 'production')
  ) {
    const { startDeletionSweeper } = await import('./lib/account-deletion.ts');
    startDeletionSweeper();
  }
}
