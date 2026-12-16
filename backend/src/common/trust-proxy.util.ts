import { ConfigService } from '@nestjs/config';

/**
 * How many proxies in front of the backend to trust for the client's address,
 * from TRUST_PROXY_HOPS. Express then takes `req.ip` that many entries in
 * from the right of X-Forwarded-For, so per-IP rate limits key on each
 * caller instead of on the proxy every web request arrives through.
 *
 * Always an exact count, never `true`: trusting every hop lets a caller pick
 * their own address by sending the header. Unset or 0 trusts none, and
 * `req.ip` is the connecting address, as without this setting.
 */
export function trustProxyHops(configService: ConfigService): number {
  const raw = configService.get<string | number>('TRUST_PROXY_HOPS');
  if (raw === undefined || raw === '') return 0;
  const value = Number(raw);
  // A typo must not quietly become "trust nothing" or "trust everything".
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(
      `TRUST_PROXY_HOPS must be a whole number of proxies, got "${raw}".`,
    );
  }
  return value;
}
