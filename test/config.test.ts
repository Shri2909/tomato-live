import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';

const env = {
  DATABASE_URL: 'postgres://localhost/db',
  REDIS_URL: 'redis://localhost',
  JWT_SECRET: 'x'.repeat(32),
  // Same length as the organisers' secret (20 characters).
  WEBHOOK_SECRET: 'y'.repeat(20),
};

describe('loadConfig', () => {
  it('accepts a 20 character webhook secret', () => {
    expect(loadConfig(env).WEBHOOK_SECRET).toHaveLength(20);
  });

  it('keeps the eval hook off unless the value is exactly "true"', () => {
    expect(loadConfig(env).ENABLE_EVAL_HOOKS).toBe(false);
    expect(loadConfig({ ...env, ENABLE_EVAL_HOOKS: 'false' }).ENABLE_EVAL_HOOKS).toBe(false);
    expect(loadConfig({ ...env, ENABLE_EVAL_HOOKS: 'true' }).ENABLE_EVAL_HOOKS).toBe(true);
    expect(() => loadConfig({ ...env, ENABLE_EVAL_HOOKS: '1' })).toThrow('ENABLE_EVAL_HOOKS');
  });

  it('names the bad settings without printing their values', () => {
    const load = () => loadConfig({ ...env, DATABASE_URL: undefined, JWT_SECRET: 'short-secret' });
    expect(load).toThrow(/DATABASE_URL, JWT_SECRET/);
    expect(load).not.toThrow(/short-secret/);
  });
});
