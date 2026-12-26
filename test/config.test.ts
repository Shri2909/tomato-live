import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';

const env = {
  DATABASE_URL: 'postgres://localhost/db',
  REDIS_URL: 'redis://localhost',
  JWT_SECRET: 'x'.repeat(32),
  // Same length as the organisers' secret (20 characters).
  WEBHOOK_SECRET: 'y'.repeat(20),
  ADMIN_PASSWORD: 'p'.repeat(15),
};

describe('loadConfig', () => {
  it('accepts a 20 character webhook secret', () => {
    expect(loadConfig(env).WEBHOOK_SECRET).toHaveLength(20);
  });

  it('trims the webhook secret, keeps its prefix and refuses a blank one', () => {
    // A stripped prefix would fail every real signature; an empty key would let anyone forge one.
    expect(loadConfig({ ...env, WEBHOOK_SECRET: ' whsec_dummy\n' }).WEBHOOK_SECRET).toBe('whsec_dummy');
    for (const WEBHOOK_SECRET of [undefined, '', '  \n']) {
      expect(() => loadConfig({ ...env, WEBHOOK_SECRET })).toThrow('WEBHOOK_SECRET');
    }
  });

  it('keeps the eval hook off unless the value is exactly "true"', () => {
    expect(loadConfig(env).ENABLE_EVAL_HOOKS).toBe(false);
    expect(loadConfig({ ...env, ENABLE_EVAL_HOOKS: 'false' }).ENABLE_EVAL_HOOKS).toBe(false);
    expect(loadConfig({ ...env, ENABLE_EVAL_HOOKS: 'true' }).ENABLE_EVAL_HOOKS).toBe(true);
    expect(() => loadConfig({ ...env, ENABLE_EVAL_HOOKS: '1' })).toThrow('ENABLE_EVAL_HOOKS');
  });

  it('limits rates unless switched off, and takes the client IP only from a named header', () => {
    expect(loadConfig(env).RATE_LIMIT_ENABLED).toBe(true);
    expect(loadConfig({ ...env, RATE_LIMIT_ENABLED: 'false' }).RATE_LIMIT_ENABLED).toBe(false);
    expect(() => loadConfig({ ...env, RATE_LIMIT_ENABLED: '0' })).toThrow('RATE_LIMIT_ENABLED');
    expect(loadConfig(env).CLIENT_IP_HEADER).toBeUndefined();
    expect(loadConfig({ ...env, CLIENT_IP_HEADER: '  ' }).CLIENT_IP_HEADER).toBeUndefined();
    expect(loadConfig({ ...env, CLIENT_IP_HEADER: ' CF-Connecting-IP\n' }).CLIENT_IP_HEADER).toBe('cf-connecting-ip');
  });

  it('requires an admin password that can be used to log in', () => {
    for (const ADMIN_PASSWORD of [undefined, 'p'.repeat(14), 'p'.repeat(129)]) {
      expect(() => loadConfig({ ...env, ADMIN_PASSWORD })).toThrow('ADMIN_PASSWORD');
    }
    expect(loadConfig({ ...env, ADMIN_PASSWORD: 'p'.repeat(128) }).ADMIN_PASSWORD).toHaveLength(128);
  });

  it('refuses one key for two purposes', () => {
    expect(() => loadConfig({ ...env, WEBHOOK_SECRET: env.JWT_SECRET })).toThrow('JWT_SECRET');
  });

  it('names the bad settings without printing their values', () => {
    const load = () => loadConfig({ ...env, DATABASE_URL: undefined, JWT_SECRET: 'short-secret' });
    expect(load).toThrow(/DATABASE_URL, JWT_SECRET/);
    expect(load).not.toThrow(/short-secret/);
  });
});
