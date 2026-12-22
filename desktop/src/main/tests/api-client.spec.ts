import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClient, isTransportFailure, serverVerdict } from '../api-client';

const BASE_URL = 'https://api.example.com';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ApiClient#heartbeat', () => {
  it('POSTs to /devices/heartbeat with the bearer token and appVersion, returning true on success', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new ApiClient(BASE_URL);
    const result = await client.heartbeat('device-token-123', '1.2.3');

    expect(result).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      `${BASE_URL}/devices/heartbeat`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ appVersion: '1.2.3' }),
      }),
    );
    const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(requestInit.headers).toEqual(
      expect.objectContaining({ Authorization: 'Bearer device-token-123' }),
    );
  });

  it('carries app-capture health and the display session when known', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new ApiClient(BASE_URL);
    await client.heartbeat('device-token-123', '1.2.3', {
      appCapture: { status: 'unavailable', detail: 'No X display.' },
      urlCapture: { status: 'degraded', detail: 'Chrome is running without website tracking.' },
      displaySession: 'x11 · ubuntu:GNOME',
    });

    const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(requestInit.body as string)).toEqual({
      appVersion: '1.2.3',
      appCaptureStatus: 'unavailable',
      appCaptureDetail: 'No X display.',
      urlCaptureStatus: 'degraded',
      urlCaptureDetail: 'Chrome is running without website tracking.',
      displaySession: 'x11 · ubuntu:GNOME',
    });
  });

  it('retries with the version alone when an older backend rejects the capture fields', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new ApiClient(BASE_URL);
    const result = await client.heartbeat('device-token-123', '1.2.3', {
      appCapture: { status: 'ok', detail: null },
      displaySession: 'wayland · ubuntu:GNOME',
    });

    expect(result).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, retryInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(retryInit.body as string)).toEqual({ appVersion: '1.2.3' });
  });

  it('does not retry a 400 when there were no capture fields to blame', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new ApiClient(BASE_URL);
    const result = await client.heartbeat('device-token-123', '1.2.3');

    expect(result).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns false when the server responds with a non-ok status', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 401 })));

    const client = new ApiClient(BASE_URL);
    const result = await client.heartbeat('stale-token', '1.2.3');

    expect(result).toBe(false);
  });

  it('returns false (never throws) when the network request itself fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));

    const client = new ApiClient(BASE_URL);
    const result = await client.heartbeat('device-token-123', '1.2.3');

    expect(result).toBe(false);
  });
});

describe('ApiClient device requests — HTTP status is surfaced for classification', () => {
  it('reports the status on a 400 so a caller can tell a rejected payload from an outage', () => {
    // The distinction this exists for: a 400 will fail identically on every
    // retry, while an unreachable server will not. Without the status they
    // are indistinguishable, which is how a validation bug hid behind a
    // silent retry loop.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ message: ['activeMs must be an integer number'] }), { status: 400 }),
      ),
    );

    return new ApiClient(BASE_URL).syncUrlSessions('token', []).then((result) => {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(400);
        expect(result.unauthorized).toBe(false);
        expect(result.message).toBe('activeMs must be an integer number');
      }
    });
  });

  it('leaves status undefined when the request never reached the server', () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));

    return new ApiClient(BASE_URL).syncUrlSessions('token', []).then((result) => {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.status).toBeUndefined();
    });
  });
});

describe('ApiClient device requests — unauthorized detection', () => {
  it('flags unauthorized: true only for a real 401 (e.g. an admin-revoked session)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ message: "You've been signed out — please log in to continue." }), {
          status: 401,
        }),
      ),
    );

    const client = new ApiClient(BASE_URL);
    const result = await client.getCurrentTimer('revoked-token');

    expect(result).toEqual({
      ok: false,
      message: "You've been signed out — please log in to continue.",
      runningEntry: undefined,
      unauthorized: true,
      status: 401,
    });
  });

  it('does not flag unauthorized for an ordinary error status (e.g. 400/500)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: 'Something went wrong.' }), { status: 500 })),
    );

    const client = new ApiClient(BASE_URL);
    const result = await client.getCurrentTimer('device-token-123');

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.unauthorized).toBe(false);
    }
  });

  it('leaves unauthorized undefined/false on a successful request', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ entry: null, now: '2024-01-01T00:00:00.000Z' }), { status: 200 })),
    );

    const client = new ApiClient(BASE_URL);
    const result = await client.getCurrentTimer('device-token-123');

    expect(result.ok).toBe(true);
  });

  // What main learns the machine's clock offset from — see ServerClock.
  it("reports the server's now, with when the request left and returned", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ entry: null, now: '2024-01-01T00:00:00.000Z' }), { status: 200 })),
    );
    const client = new ApiClient(BASE_URL);
    const heard = vi.fn();
    client.onServerTime(heard);
    const before = Date.now();

    await client.getCurrentTimer('device-token-123');

    expect(heard).toHaveBeenCalledTimes(1);
    const [now, sentAtMs, receivedAtMs] = heard.mock.calls[0] as [string, number, number];
    expect(now).toBe('2024-01-01T00:00:00.000Z');
    expect(sentAtMs).toBeGreaterThanOrEqual(before);
    expect(receivedAtMs).toBeGreaterThanOrEqual(sentAtMs);
  });

  it('reports nothing when the server did not answer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    const client = new ApiClient(BASE_URL);
    const heard = vi.fn();
    client.onServerTime(heard);

    await client.getCurrentTimer('device-token-123');

    expect(heard).not.toHaveBeenCalled();
  });
});

describe('ApiClient timers without a project', () => {
  function stubOk() {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ id: 'e1' }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('starts on the project-less route when no project is given', async () => {
    const fetchMock = stubOk();

    await new ApiClient(BASE_URL).startTimer('t', null, null);

    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/device/time-entries/start`);
  });

  it('still starts on the project route when one is given', async () => {
    const fetchMock = stubOk();

    await new ApiClient(BASE_URL).startTimer('t', 'p1', null);

    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/device/projects/p1/time-entries/start`);
  });

  it('leaves the project out of a switch body when there is none', async () => {
    const fetchMock = stubOk();

    await new ApiClient(BASE_URL).switchTimer('t', null, null);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.body).toBe(JSON.stringify({}));
  });

  it('reads the projects setting from its own endpoint', async () => {
    const fetchMock = stubOk();

    await new ApiClient(BASE_URL).getProjectsSetting('t');

    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/device/projects-setting`);
  });
});

// In front of every request, so what it produces is the real thing: a
// transport failure, with no HTTP status (docs/adr/0025-...).
describe('ApiClient when offline is simulated', () => {
  const offlineClient = () => new ApiClient(BASE_URL, () => true);

  it('never reaches the network at all', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await offlineClient().listProjects('t');

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails the way an unreachable server does, with no status', async () => {
    vi.stubGlobal('fetch', vi.fn());

    const result = await offlineClient().listProjects('t');

    // The absence of a status is load-bearing: it is how callers tell
    // "try again later" from "the server refused this and always will".
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.status).toBeUndefined();
    expect(result.ok === false && result.unauthorized).toBeUndefined();
  });

  it('refuses to start a pairing, saying what the person can act on', async () => {
    vi.stubGlobal('fetch', vi.fn());

    const result = await offlineClient().startPairing({
      deviceFingerprint: 'f',
      platform: 'linux',
      osVersion: '1',
      hostname: 'h',
      appVersion: '1.0.0',
    });

    expect(result.ok).toBe(false);
    // Logging in genuinely cannot work offline, and a server URL is not
    // something anyone reading the login screen can do anything with.
    expect(result.ok === false && result.message).not.toContain(BASE_URL);
    expect(result.ok === false && result.message).toContain('internet');
  });

  it('reports a failed heartbeat rather than pretending one landed', async () => {
    vi.stubGlobal('fetch', vi.fn());

    expect(await offlineClient().heartbeat('t', '1.0.0')).toBe(false);
  });
});

describe('isTransportFailure', () => {
  it('is true only when nothing reached the server', () => {
    expect(isTransportFailure({ ok: false, message: 'unreachable' })).toBe(true);
  });

  it('is false for a refusal, which repeating cannot change', () => {
    expect(
      isTransportFailure({ ok: false, message: 'too old', status: 400 }),
    ).toBe(false);
  });

  it('is false for a sign-out, which is an answer', () => {
    expect(
      isTransportFailure({
        ok: false,
        message: 'signed out',
        unauthorized: true,
      }),
    ).toBe(false);
  });

  it('is false for a success', () => {
    expect(isTransportFailure({ ok: true, data: null })).toBe(false);
  });
});

// A refused connection rejects at once; a network that has gone never
// refuses anything, so without a deadline the socket waits minutes — and
// the cached answer only arrives once the request returns.
describe('ApiClient request deadline', () => {
  it('gives every device request a deadline', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([]), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await new ApiClient(BASE_URL).listProjects('t');

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('treats a request that ran out of time as unreachable, not as a refusal', async () => {
    // What `AbortSignal.timeout` throws once it fires.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(
        Object.assign(new Error('The operation was aborted'), {
          name: 'TimeoutError',
        }),
      ),
    );

    const result = await new ApiClient(BASE_URL).listProjects('t');

    // No status, so callers retry and the cache may answer — the whole
    // point of failing fast rather than hanging.
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.status).toBeUndefined();
  });

  it('leaves pairing without one — somebody is waiting on it, and no cache can answer', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ code: 'c', approvalUrl: 'https://x' }), {
        status: 200,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await new ApiClient(BASE_URL).startPairing({
      deviceFingerprint: 'f',
      platform: 'linux',
      osVersion: '1',
      hostname: 'h',
      appVersion: '1.0.0',
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeUndefined();
  });
});

describe('serverVerdict', () => {
  const failed = (extra: Record<string, unknown> = {}) =>
    ({ ok: false as const, message: 'no', ...extra });

  it('calls a request that landed accepted', () => {
    expect(serverVerdict({ ok: true, data: 1 })).toBe('accepted');
  });

  it('calls an unreached server undecided — nothing was decided', () => {
    expect(serverVerdict(failed())).toBe('undecided');
  });

  // The whole point: these used to count as the server's answer, and the
  // hours behind them were deleted on the strength of it.
  it.each([500, 502, 503, 504, 429, 408])(
    'calls %i undecided, so the queue keeps its place',
    (status) => {
      expect(serverVerdict(failed({ status }))).toBe('undecided');
    },
  );

  it.each([400, 403, 404, 409, 410, 422])(
    'calls %i a rejection the server would repeat',
    (status) => {
      expect(serverVerdict(failed({ status }))).toBe('rejected');
    },
  );

  // A self-hoster's proxy, WAF or captive portal can answer anything on
  // the way to the backend, and a stray 4xx must not cost somebody a day.
  it.each([418, 451, 499])('retries the unrecognised %i rather than dropping it', (status) => {
    expect(serverVerdict(failed({ status }))).toBe('undecided');
  });

  it('separates a dead session from both', () => {
    expect(serverVerdict(failed({ status: 401, unauthorized: true }))).toBe('signedOut');
  });
});
