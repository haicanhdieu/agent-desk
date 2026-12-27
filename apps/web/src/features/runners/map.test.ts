import { describe, expect, it } from 'vitest';
import { runnerFixtures, runnerIds } from '@/mocks/dto/runners';
import { runnerHref, runnerListItems, runnerWhereOptions } from '@/mocks/runners';
import {
  runnerSizeText,
  runnerUseText,
  toNetworkDraft,
  toRunnerGeneral,
  toRunnerListItem,
  toRunnerWhereOptions,
} from './map';

const byId = (id: string) => {
  const found = runnerFixtures.find((r) => r.id === id);
  if (!found) throw new Error(`no runner ${id}`);
  return found;
};

describe('runnerUseText', () => {
  it('says "Used by N spawners", "Used by 1 spawner" and "Not used yet"', () => {
    expect(runnerUseText(5)).toBe('Used by 5 spawners');
    expect(runnerUseText(1)).toBe('Used by 1 spawner');
    expect(runnerUseText(0)).toBe('Not used yet');
  });
});

describe('runnerSizeText', () => {
  it('writes cores and GB as drawn', () => {
    expect(runnerSizeText({ cpuMillicores: 4000, memoryMiB: 8192 })).toBe('4 cores · 8 GB');
    expect(runnerSizeText({ cpuMillicores: 1000, memoryMiB: 2048 })).toBe('1 core · 2 GB');
    expect(runnerSizeText({ cpuMillicores: 500, memoryMiB: 1024 })).toBe('0.5 cores · 1 GB');
  });
});

describe('toRunnerListItem', () => {
  it('maps every drawn runner to its list row (BR-4, BR-12)', () => {
    const items = runnerFixtures.map((r) => toRunnerListItem(r, runnerHref(r.id)));
    expect(items).toEqual(runnerListItems);
  });

  it('BR-4: Default is used by 5 spawners, Large build by 1, Nightly dependency check by none', () => {
    const use = (id: string) => toRunnerListItem(byId(id), '#').usage;
    expect(use(runnerIds.default)).toBe('Used by 5 spawners');
    expect(use(runnerIds.largeBuild)).toBe('Used by 1 spawner');
    expect(use(runnerIds.nightly)).toBe('Not used yet');
  });

  it('BR-12: GPU experiments is above the maximum and Large build is not', () => {
    expect(toRunnerListItem(byId(runnerIds.gpu), '#').aboveMaximum).toBe(true);
    expect(toRunnerListItem(byId(runnerIds.largeBuild), '#').aboveMaximum).toBe(false);
  });
});

describe('toRunnerGeneral', () => {
  it('carries the fields General shows, the same use text as the list row, and no maximum', () => {
    const view = toRunnerGeneral(byId(runnerIds.largeBuild));
    expect(view).toEqual({
      id: runnerIds.largeBuild,
      name: 'Large build',
      description: 'Full .NET build and the e2e suite.',
      isDefault: false,
      size: { cpuMillicores: 4000, memoryMiB: 8192 },
      maximum: null,
      usage: 'Used by 1 spawner',
    });
  });

  it('a runner with no description reads as an empty text, and no own size shows the size it runs with', () => {
    const view = toRunnerGeneral(byId(runnerIds.nightly));
    expect(view.description).toBe('');
    expect(view.size).toEqual({ cpuMillicores: 1000, memoryMiB: 2048 });
  });
});

describe('toRunnerWhereOptions', () => {
  it('maps the runners as Where offers them, in the order given', () => {
    const withoutHref = (o: { href?: string }) => ({ ...o, href: undefined });
    const options = toRunnerWhereOptions(runnerFixtures).map(withoutHref);
    expect(options).toEqual(runnerWhereOptions.map(withoutHref));
  });
});

describe('toNetworkDraft', () => {
  it('joins the rules with line breaks', () => {
    expect(
      toNetworkDraft({ level: 'limited', allowedRules: ['example.com', '*.example.org'], allowPackageManagers: false }),
    ).toEqual({ level: 'limited', rules: 'example.com\n*.example.org', packageManagers: false });
  });
});
