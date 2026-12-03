import { describe, it, expect } from 'vitest';
import { errorText } from '../errorText';

describe('errorText', () => {
  it('appends the error message when it is a string', () => {
    expect(errorText('Could not update the agents.', new Error('Agent not found'))).toBe('Could not update the agents. Agent not found');
  });
  it('keeps the sentence alone when there is no usable message', () => {
    expect(errorText('Could not update the agents.', undefined)).toBe('Could not update the agents.');
    expect(errorText('Could not update the agents.', { message: 5 })).toBe('Could not update the agents.');
    expect(errorText('Could not update the agents.', new Error(''))).toBe('Could not update the agents.');
  });
});
