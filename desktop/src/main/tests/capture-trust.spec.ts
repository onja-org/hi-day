import { describe, expect, it, vi } from 'vitest';
import { CaptureTrustWatch, urlCaptureWanted } from '../capture-trust';

describe('urlCaptureWanted', () => {
  it('runs URL capture only while the org asks for it, someone is signed in, and capture is trusted', () => {
    expect(urlCaptureWanted('apps_urls', true, true)).toBe(true);
  });

  it('stops URL capture past the offline cutoff, like screenshots and window tracking', () => {
    expect(urlCaptureWanted('apps_urls', true, false)).toBe(false);
  });

  it('never runs it for a lesser setting or with nobody signed in', () => {
    expect(urlCaptureWanted('apps', true, true)).toBe(false);
    expect(urlCaptureWanted('off', true, true)).toBe(false);
    expect(urlCaptureWanted('apps_urls', false, true)).toBe(false);
  });
});

describe('CaptureTrustWatch', () => {
  function watch(allowed: () => boolean) {
    const reapply = vi.fn();
    let tick: () => void = () => {};
    const subject = new CaptureTrustWatch({
      allowed,
      reapply,
      setInterval: (callback) => {
        tick = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      },
      clearInterval: vi.fn(),
    });
    subject.start();
    return { subject, reapply, tick: () => tick() };
  }

  it('re-applies the gates when seven days offline pass with nothing else changing', () => {
    let trusted = true;
    const { subject, reapply, tick } = watch(() => trusted);
    subject.applied(true);

    tick();
    expect(reapply).not.toHaveBeenCalled();

    trusted = false; // the seventh day passes, the settings poll still failing
    tick();
    expect(reapply).toHaveBeenCalledTimes(1);
  });

  it('re-applies them once contact comes back, which no settings change would', () => {
    let trusted = false;
    const { subject, reapply, tick } = watch(() => trusted);
    subject.applied(false);

    trusted = true;
    tick();

    expect(reapply).toHaveBeenCalledTimes(1);
  });

  it('leaves them alone once they have been applied for the new state', () => {
    let trusted = true;
    const { subject, reapply, tick } = watch(() => trusted);
    subject.applied(true);
    reapply.mockImplementation(() => subject.applied(trusted));

    trusted = false;
    tick();
    tick();
    tick();

    expect(reapply).toHaveBeenCalledTimes(1);
  });

  it('does nothing before startup has applied the gates itself', () => {
    const { reapply, tick } = watch(() => false);

    tick();

    expect(reapply).not.toHaveBeenCalled();
  });
});
