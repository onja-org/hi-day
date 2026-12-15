import { ConfigService } from '@nestjs/config';
import { trustProxyHops } from '../trust-proxy.util';

function config(values: Record<string, string>): ConfigService {
  return new ConfigService(values);
}

describe('trustProxyHops', () => {
  it('trusts no proxy when unset', () => {
    expect(trustProxyHops(config({}))).toBe(0);
    expect(trustProxyHops(config({ TRUST_PROXY_HOPS: '' }))).toBe(0);
  });

  it('takes the hop count from the environment', () => {
    expect(trustProxyHops(config({ TRUST_PROXY_HOPS: '0' }))).toBe(0);
    expect(trustProxyHops(config({ TRUST_PROXY_HOPS: '2' }))).toBe(2);
  });

  it.each(['true', '-1', '1.5', 'one'])(
    'refuses "%s" rather than guess',
    (value) => {
      expect(() => trustProxyHops(config({ TRUST_PROXY_HOPS: value }))).toThrow(
        /TRUST_PROXY_HOPS/,
      );
    },
  );
});
