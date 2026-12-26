import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const readme = read('README.md');
const architecture = read('ARCHITECTURE.md');

/** Every path a module registers. */
const paths = readdirSync(new URL('../src/modules/', import.meta.url), { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('routes.ts'))
  .flatMap((file) => [...read(`src/modules/${file}`).matchAll(/app\.(?:get|post)\(\s*'([^']+)'/g)].map((m) => m[1]!));

const section = (text: string, heading: string) => text.split(`\n## ${heading}`)[1]!.split('\n## ')[0]!;

describe('the written docs', () => {
  it('list every route', () => {
    expect(paths.length).toBeGreaterThan(10);
    const api = section(readme, 'API');
    const who = section(architecture, 'Who may call what');
    expect(paths.filter((path) => !api.includes(path))).toEqual([]);
    expect(paths.filter((path) => !who.includes(path))).toEqual([]);
  });

  it('call nothing planned or untested that is built and measured', () => {
    expect(architecture).not.toMatch(/\(target\)|\| planned \|/);
    expect(architecture).toMatch(/Built so far:[^\n]*AI support[^\n]*rate limit/);
    expect(readme).not.toContain('Tracking has not been load tested');
    expect(section(readme, 'AI usage log')).toContain('rate limiting');
  });
});
