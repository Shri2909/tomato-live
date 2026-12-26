import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32),
  // Chosen by the organisers, so no minimum length here.
  // Trimmed: a line break pasted into a host's settings page would fail every signature.
  WEBHOOK_SECRET: z.string().trim().min(1),
  // Seeded at boot. No default: a missing value must stop the server. Login accepts at most 128.
  ADMIN_PASSWORD: z.string().min(15).max(128),
  // How far from the restaurant a rider is looked for, and how long a READY order is offered.
  DISPATCH_RADIUS_KM: z.coerce.number().positive().max(100).default(5),
  DISPATCH_MAX_AGE_MINUTES: z.coerce.number().int().positive().default(15),
  // The model that picks a support lookup. Optional: without a key, support answers from templates.
  LLM_API_KEY: z
    .string()
    .trim()
    .optional()
    .transform((value) => value || undefined),
  LLM_BASE_URL: z.url().default('https://api.groq.com/openai/v1'),
  LLM_MODEL: z.string().trim().min(1).default('openai/gpt-oss-20b'),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(100).max(8000).default(4000),
  // Per-caller request limits. See plugins/rate-limit.ts.
  RATE_LIMIT_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  // The header the host's proxy puts the caller's address in (on Render: cf-connecting-ip). Only name
  // one that a caller cannot set. Without it, login is not limited per address.
  CLIENT_IP_HEADER: z
    .string()
    .trim()
    .toLowerCase()
    .optional()
    .transform((value) => value || undefined),
  // Compared as text: z.coerce.boolean('false') would be true.
  ENABLE_EVAL_HOOKS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
})
  // One key, one purpose: a leaked webhook secret must not let anyone sign tokens.
  .refine((env) => env.JWT_SECRET !== env.WEBHOOK_SECRET, {
    path: ['JWT_SECRET'],
    message: 'must differ from WEBHOOK_SECRET',
  });

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    // Name the bad settings only; never print their values.
    const names = [...new Set(result.error.issues.map((issue) => issue.path.join('.')))];
    throw new Error(`Missing or invalid settings: ${names.join(', ')}`);
  }
  return result.data;
}
