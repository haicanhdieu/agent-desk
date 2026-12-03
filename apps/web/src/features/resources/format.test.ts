import { describe, expect, it } from 'vitest';
import { formatCores, formatGb, parseCores, parseGb } from './format';

describe('resource unit formatting', () => {
  it('formats millicores as cores without trailing zeros', () => {
    expect(formatCores(0)).toBe('0');
    expect(formatCores(2000)).toBe('2');
    expect(formatCores(1500)).toBe('1.5');
    expect(formatCores(250)).toBe('0.25');
  });

  it('formats MiB as GB without trailing zeros', () => {
    expect(formatGb(0)).toBe('0');
    expect(formatGb(4096)).toBe('4');
    expect(formatGb(1536)).toBe('1.5');
  });

  it('parses cores to millicores', () => {
    expect(parseCores('2')).toBe(2000);
    expect(parseCores(' 0.5 ')).toBe(500);
    expect(parseCores('1.5')).toBe(1500);
  });

  it('parses GB to MiB', () => {
    expect(parseGb('4')).toBe(4096);
    expect(parseGb('0.5')).toBe(512);
  });

  it('returns null for text that is not a non-negative number', () => {
    for (const bad of ['', '  ', 'abc', '-1', '1e', 'NaN', 'Infinity']) {
      expect(parseCores(bad)).toBeNull();
      expect(parseGb(bad)).toBeNull();
    }
  });

  it('round-trips what it formats', () => {
    expect(parseCores(formatCores(1250))).toBe(1250);
    expect(parseGb(formatGb(3072))).toBe(3072);
  });
});
