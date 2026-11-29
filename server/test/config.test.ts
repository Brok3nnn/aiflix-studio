import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';

describe('loadConfig', () => {
  it('defaults to mock providers, the in-memory store and a 15-minute render timeout', () => {
    expect(loadConfig({}, '/srv/studio')).toMatchObject({
      providers: 'mock',
      mongoUri: null,
      generatedDir: '/srv/studio/generated',
      maxConcurrentJobs: 1,
      maxClipsPerJob: 12,
      renderTimeoutSeconds: 900,
    });
  });

  it('reads the render timeout in seconds; an empty value means the default', () => {
    expect(loadConfig({ STUDIO_RENDER_TIMEOUT_SECONDS: '120' }).renderTimeoutSeconds).toBe(120);
    expect(loadConfig({ STUDIO_RENDER_TIMEOUT_SECONDS: '' }).renderTimeoutSeconds).toBe(900);
  });

  it('rejects a render timeout outside 1 to 3600 whole seconds and names the variable', () => {
    for (const value of ['0', '3601', '1.5', 'soon']) {
      const load = (): unknown => loadConfig({ STUDIO_RENDER_TIMEOUT_SECONDS: value });
      expect(load).toThrow(ConfigError);
      expect(load).toThrow(/STUDIO_RENDER_TIMEOUT_SECONDS/);
    }
  });
});
