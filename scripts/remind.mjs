import { closeStore } from '../lib/store.ts';
import { sweepMaterialReminders } from '../lib/remind.ts';

try {
  const result = await sweepMaterialReminders();
  console.log(`Material reminders scanned=${result.scanned} created=${result.created}`);
} catch (error) {
  console.error('Material reminder sweep failed', error instanceof Error ? error.name : 'Unknown');
  process.exitCode = 1;
} finally {
  await closeStore();
}
