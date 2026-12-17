import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  dbCredentials: {
    // only used by drizzle-kit push/pull commands; generate works offline.
    url: process.env['DATABASE_URL'] ?? '',
  },
});
