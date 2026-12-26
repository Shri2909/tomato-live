import { buildApp } from './app.ts';
import { loadConfig, type Config } from './config.ts';
import { migrateWithRetry } from './db/migrate.ts';
import { createPool } from './db/pool.ts';
import { createLogger } from './logger.ts';
import { seedAccounts } from './modules/auth/seed.ts';
import { createRedis, waitForRedis } from './redis.ts';

let config: Config;
try {
  config = loadConfig(process.env);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

const log = createLogger(config.LOG_LEVEL);

// After an uncaught error the process state is unknown: log and let the host restart it.
for (const event of ['uncaughtException', 'unhandledRejection'] as const) {
  process.on(event, (err) => {
    log.fatal({ err }, event);
    process.exit(1);
  });
}

await migrateWithRetry(config.DATABASE_URL, log);
const pool = createPool(config.DATABASE_URL, log);
await seedAccounts(pool, config.ADMIN_PASSWORD);
const redis = createRedis(config.REDIS_URL, log);
await waitForRedis(redis, 3_000).catch(() => log.warn('redis not ready, starting anyway'));

const app = await buildApp({
  logger: log,
  jwtSecret: config.JWT_SECRET,
  webhookSecret: config.WEBHOOK_SECRET,
  db: pool,
  redis,
  evalHooks: config.ENABLE_EVAL_HOOKS,
  rateLimit: config.RATE_LIMIT_ENABLED ? { clientIpHeader: config.CLIENT_IP_HEADER } : undefined,
  support: {
    llm: {
      apiKey: config.LLM_API_KEY,
      baseUrl: config.LLM_BASE_URL,
      model: config.LLM_MODEL,
      timeoutMs: config.LLM_TIMEOUT_MS,
    },
  },
  dispatch: { radiusKm: config.DISPATCH_RADIUS_KM, maxAgeMinutes: config.DISPATCH_MAX_AGE_MINUTES },
  checks: { db: () => pool.query('SELECT 1'), redis: () => redis.ping() },
  close: async () => {
    await pool.end();
    redis.disconnect();
  },
});

let closing = false;
const shutdown = (signal: string) => {
  if (closing) return;
  closing = true;
  log.info({ signal }, 'shutting down');
  setTimeout(() => {
    log.error('shutdown timed out');
    process.exit(1);
  }, 10_000).unref();
  app.close().then(
    () => process.exit(0),
    (err: unknown) => {
      log.error({ err }, 'shutdown failed');
      process.exit(1);
    },
  );
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ host: config.HOST, port: config.PORT });
