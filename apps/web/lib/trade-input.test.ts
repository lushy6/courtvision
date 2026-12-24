import { describe, expect, it } from 'vitest';
import { cashInputError } from './trade-input';

describe('whole-dollar cash entry', () => {
  it.each(['', '1', '1000', '9007199254740991'])('permits blank or safe positive integer %s', value => expect(cashInputError(value)).toBeNull());
  it.each(['0', '-5', '1.5', '1e3', 'Infinity', 'NaN', '9007199254740992', ' 1'])('rejects invalid cash %s', value => {
    expect(cashInputError(value)).toContain('positive whole-dollar');
  });
});
