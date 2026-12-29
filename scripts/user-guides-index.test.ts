import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '..');
const indexDir = resolve(root, 'docs/user-guides');

/** The files the index links to with a relative path, resolved against the index folder. */
function indexTargets(): string[] {
  const text = readFileSync(resolve(indexDir, 'README.md'), 'utf8');
  return [...text.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((match) => match[1] ?? '')
    .filter((target) => !/^([a-z]+:|#)/i.test(target))
    .map((target) => resolve(indexDir, target.replace(/#.*$/, '')));
}

function pluginGuides(): string[] {
  return readdirSync(resolve(root, 'plugins')).flatMap((plugin) => {
    const folder = resolve(root, 'plugins', plugin, 'docs/user-guides');
    if (!existsSync(folder)) return [];
    return readdirSync(folder)
      .filter((file) => file.endsWith('.md'))
      .map((file) => resolve(folder, file));
  });
}

describe('user guide index', () => {
  it('every index link resolves', () => {
    const targets = indexTargets();
    expect(targets.length).toBeGreaterThan(0);
    expect(targets.filter((target) => !existsSync(target))).toEqual([]);
  });

  it('every plugin guide is listed', () => {
    const guides = pluginGuides();
    const listed = new Set(indexTargets());
    expect(guides.length).toBeGreaterThan(0);
    expect(guides.filter((guide) => !listed.has(guide))).toEqual([]);
  });
});
