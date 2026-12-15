import { describe, expect, it } from 'vitest';
import { defaultConfig } from './config.js';

describe('defaultConfig', () => {
  it('provides the documented defaults', () => {
    expect(defaultConfig()).toEqual({
      publicBaseUrl: 'http://localhost:8787',
      apiBaseUrl: '',
      adminKey: '',
      pollIntervalSeconds: 15,
      summarize: { minChars: 400, maxWaitSeconds: 45 },
      lifecycle: { maxDurationSeconds: 14400, idleTimeoutSeconds: 1800, settleSeconds: 60, endGraceSeconds: 900 },
      recentlyEndedWindowSeconds: 1800,
      contextSegments: 3,
      tickLeaseSeconds: 150,
      maxSummarizeFailures: 3,
      maxCharsPerSummarize: 12000,
    });
  });

  it('lets callers override single settings', () => {
    expect(defaultConfig({ adminKey: 'k', pollIntervalSeconds: 5 })).toMatchObject({
      adminKey: 'k',
      pollIntervalSeconds: 5,
      contextSegments: 3,
    });
  });
});
