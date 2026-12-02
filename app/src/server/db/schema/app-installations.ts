import { sql } from 'drizzle-orm';
import { boolean, check, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import type { AppManifest } from '../../../../../sdk/src/app-manifest';
import { computers } from './computers';

export const appInstallations = pgTable('ezil_app_installations', {
    computerId: uuid('computer_id').notNull().references(() => computers.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull(),
    appId: text('app_id').notNull(),
    version: text('version').notNull(),
    manifest: jsonb('manifest').$type<AppManifest>().notNull(),
    reviewed: boolean('reviewed').notNull(),
    state: text('state', { enum: ['installing', 'installed', 'failed', 'removing'] }).notNull(),
    error: text('error'),
    operationId: uuid('operation_id').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
    primaryKey({ columns: [t.computerId, t.appId, t.version] }),
    unique().on(t.computerId, t.appId),
    check('ezil_app_installations_state_check', sql`${t.state} IN ('installing', 'installed', 'failed', 'removing')`),
]).enableRLS();
