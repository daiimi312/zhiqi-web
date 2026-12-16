import {
  completeLegacyCompetitionCutover,
  migrateLegacyClasses,
} from '../lib/competition-migration.ts';
import { closeStore } from '../lib/store.ts';

try {
  const result = await migrateLegacyClasses();
  await completeLegacyCompetitionCutover();
  console.log(JSON.stringify(result));
} finally {
  await closeStore();
}
