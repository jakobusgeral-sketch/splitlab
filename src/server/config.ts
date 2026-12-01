import path from 'node:path';

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Environment variable ${name} must be a number, got "${v}"`);
  return n;
}

export interface ServerConfig {
  port: number;
  host: string;
  databasePath: string;
  /** Bearer token required for the admin API and dashboard. Empty = auth disabled (dev only). */
  adminToken: string;
  /** Public client key for SDKs. Empty = generate one and persist it in the database. */
  sdkClientKey: string;
  /** Origins allowed to call the SDK endpoints ("*" = any). */
  corsOrigins: string[] | '*';
  /** Minutes between automatic result snapshots for running experiments (0 = disabled). */
  analysisIntervalMinutes: number;
  /** Directory with the built dashboard (vite build output). */
  webDir: string;
  /** Directory with the built browser SDK. */
  sdkDir: string;
  logLevel: string;
}

export function loadConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const root = process.cwd();
  const cors = process.env.CORS_ORIGINS?.trim();
  return {
    port: num('PORT', 3000),
    host: process.env.HOST ?? '0.0.0.0',
    databasePath: process.env.DATABASE_PATH ?? path.join(root, 'data', 'splitlab.db'),
    adminToken: process.env.ADMIN_TOKEN ?? '',
    sdkClientKey: process.env.SDK_CLIENT_KEY ?? '',
    corsOrigins: !cors || cors === '*' ? '*' : cors.split(',').map((s) => s.trim()).filter(Boolean),
    analysisIntervalMinutes: num('ANALYSIS_INTERVAL_MINUTES', 60),
    webDir: process.env.WEB_DIR ?? path.join(root, 'dist', 'web'),
    sdkDir: process.env.SDK_DIR ?? path.join(root, 'dist', 'sdk'),
    logLevel: process.env.LOG_LEVEL ?? 'info',
    ...overrides,
  };
}
