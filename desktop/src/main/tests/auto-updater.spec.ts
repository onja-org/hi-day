import { describe, expect, it, vi } from 'vitest';
import { runUpdateCheck, supportsSilentAutoUpdate, withoutStaleUpdate } from '../auto-updater';

describe('supportsSilentAutoUpdate', () => {
  it('is true on Windows, Linux and macOS', () => {
    expect(supportsSilentAutoUpdate('win32')).toBe(true);
    expect(supportsSilentAutoUpdate('linux')).toBe(true);
    expect(supportsSilentAutoUpdate('darwin')).toBe(true);
  });

  it('is false on platforms there are no installers for', () => {
    expect(supportsSilentAutoUpdate('freebsd')).toBe(false);
  });
});

describe('withoutStaleUpdate', () => {
  it('hides a downloaded update for the version already running', () => {
    expect(
      withoutStaleUpdate({ phase: 'downloaded', latestVersion: '0.2.6' }, '0.2.6'),
    ).toEqual({ phase: 'idle' });
  });

  it('hides an in-flight download of an older version', () => {
    expect(
      withoutStaleUpdate(
        { phase: 'downloading', latestVersion: '0.2.4', progressPercent: 40 },
        '0.2.6',
      ),
    ).toEqual({ phase: 'idle' });
  });

  it('keeps a newer version', () => {
    const state = { phase: 'downloaded' as const, latestVersion: '0.2.7' };
    expect(withoutStaleUpdate(state, '0.2.6')).toBe(state);
  });

  it('keeps a download whose version is not known yet', () => {
    const state = { phase: 'downloading' as const, progressPercent: 10 };
    expect(withoutStaleUpdate(state, '0.2.6')).toBe(state);
  });
});

describe('runUpdateCheck', () => {
  it('reports a failed download instead of leaving its rejection unhandled', async () => {
    const readOnly = new Error('Cannot update while running on a read-only volume.');
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const onFailure = vi.fn();
      await runUpdateCheck(() => Promise.resolve({ downloadPromise: Promise.reject(readOnly) }), onFailure);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(onFailure).toHaveBeenCalledWith(readOnly);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('reports a failed check', async () => {
    const offline = new Error('net::ERR_INTERNET_DISCONNECTED');
    const onFailure = vi.fn();
    await runUpdateCheck(() => Promise.reject(offline), onFailure);
    expect(onFailure).toHaveBeenCalledWith(offline);
  });

  it('reports nothing when the check and the download succeed', async () => {
    const onFailure = vi.fn();
    await runUpdateCheck(() => Promise.resolve({ downloadPromise: Promise.resolve(['update.zip']) }), onFailure);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('copes with no update to download', async () => {
    const onFailure = vi.fn();
    await runUpdateCheck(() => Promise.resolve(null), onFailure);
    await runUpdateCheck(() => Promise.resolve({ downloadPromise: null }), onFailure);
    expect(onFailure).not.toHaveBeenCalled();
  });
});
