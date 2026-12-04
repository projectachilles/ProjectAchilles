import { describe, it, expect } from 'vitest';
import { normalizeRepo, redactRepoUrl, repoHost } from '../repoCredentials.js';

describe('repoCredentials', () => {
  it('normalizes equivalent URLs', () => {
    expect(normalizeRepo('https://user:pw@GitHub.com/Org/Lib.git/', 'main'))
      .toBe(normalizeRepo('https://github.com/Org/Lib', 'main'));
    expect(normalizeRepo('https://github.com/Org/Lib', 'main'))
      .not.toBe(normalizeRepo('https://github.com/Org/Lib', 'dev'));
  });

  it('redacts userinfo and query', () => {
    expect(redactRepoUrl('https://u:t@gitlab.example.com/a/b.git?x=1')).toBe('https://gitlab.example.com/a/b.git');
  });

  it('extracts the host', () => {
    expect(repoHost('https://GitHub.com/a/b')).toBe('github.com');
    expect(repoHost('git@github.com:a/b')).toBeNull();
  });
});
