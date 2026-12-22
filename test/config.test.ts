import { describe, expect, it } from 'vitest';
import { AnthropicProvider, RuleBasedProvider, providerFromEnv } from '../src/ai/provider.js';
import { intFromEnv, parseApiKeys } from '../src/config.js';

describe('configuration', () => {
  it('parses API_KEYS and trims spaces around entries', () => {
    expect(parseApiKeys('k1:acme, k2:beta')).toEqual({ k1: 'acme', k2: 'beta' });
  });

  it('rejects malformed or missing API_KEYS', () => {
    for (const bad of [undefined, '', 'k1', 'k1:', ':acme', 'k1:a:b']) {
      expect(() => parseApiKeys(bad)).toThrow(/API_KEYS/);
    }
  });

  it('uses the offline model unless ANTHROPIC_API_KEY is set', () => {
    expect(providerFromEnv({})).toBeInstanceOf(RuleBasedProvider);
    expect(providerFromEnv({ ANTHROPIC_API_KEY: '' })).toBeInstanceOf(RuleBasedProvider);
    expect(providerFromEnv({ ANTHROPIC_API_KEY: 'x', ANTHROPIC_MODEL: '' })).toBeInstanceOf(
      AnthropicProvider,
    );
  });

  it('reads positive integers from the environment', () => {
    expect(intFromEnv('PORT', 3000, {})).toBe(3000);
    expect(intFromEnv('PORT', 3000, { PORT: ' ' })).toBe(3000);
    expect(intFromEnv('PORT', 3000, { PORT: '8080' })).toBe(8080);
    for (const bad of ['abc', '0', '-1', '1.5']) {
      expect(() => intFromEnv('WORKER_CONCURRENCY', 4, { WORKER_CONCURRENCY: bad })).toThrow(
        /WORKER_CONCURRENCY must be a positive integer/,
      );
    }
  });
});
