import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
/**
 * Additive v10 (GATE-8): small, frequently rewritten hook documents (weekly chemistry, star-demand
 * attempts) kept out of the >1 MB `save_meta.settings` document so a weekly write does not
 * re-serialize and re-parse every offseason ledger. Raw JSON TEXT; readers validate it.
 */
export const saveNamespace=sqliteTable('save_namespace',{key:text('key').primaryKey(),doc:text('doc').notNull()});
