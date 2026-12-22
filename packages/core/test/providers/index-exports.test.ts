import { describe, expect, it } from 'vitest';
import { PodAccessInvalidError } from '../../src';

describe('core package exports', () => {
  it('exports PodAccessInvalidError for the worker activities', () => {
    expect(new PodAccessInvalidError()).toBeInstanceOf(Error);
    expect(new PodAccessInvalidError().name).toBe('PodAccessInvalidError');
  });
});
