import { setDefaultResultOrder } from 'node:dns';
import { setDefaultAutoSelectFamily } from 'node:net';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { json, raw, urlencoded } from 'express';
import { AppModule } from './app.module';
import { trustProxyHops } from './common/trust-proxy.util';
import { isBillingEnabled } from './entitlements/billing-enabled';

setDefaultResultOrder('ipv4first');
setDefaultAutoSelectFamily(false);

const REQUEST_BODY_SIZE_LIMIT = '5mb';

/**
 * Stripe signs the exact bytes it sent, so this one route must see the body
 * unparsed. Mounted before `json()`, which would otherwise consume it and
 * leave nothing to verify the signature against.
 */
const STRIPE_WEBHOOK_PATH = '/billing/webhook';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
  });
  // Only where there is a webhook controller to receive it. With billing off
  // the route does not exist, and leaving the middleware mounted would hand
  // an unparsed body to a 404 — harmless, but it advertises a billing
  // endpoint on an install that has none.
  if (isBillingEnabled()) {
    app.use(STRIPE_WEBHOOK_PATH, raw({ type: 'application/json' }));
  }
  app.use(json({ limit: REQUEST_BODY_SIZE_LIMIT }));
  app.use(urlencoded({ limit: REQUEST_BODY_SIZE_LIMIT, extended: true }));
  const configService = app.get(ConfigService);
  // Before any request: rate limits key on `req.ip`, which this decides.
  app.set('trust proxy', trustProxyHops(configService));

  app.enableCors({
    origin: configService.get<string>('CORS_ORIGIN', 'http://localhost:3000'),
    credentials: true,
    // Timesheet paging (see TimeEntriesController.list). Only lets the
    // already-allowed origin read this header; no new origin is allowed.
    exposedHeaders: ['X-Next-Cursor'],
  });

  // On SIGTERM, stop taking requests, let running ones and any scheduled
  // job finish (see CronShutdownService), then close the database pool —
  // rather than dying mid-transaction on every deploy.
  app.enableShutdownHooks();

  await app.listen(configService.get<number>('PORT', 3001));
}
void bootstrap();
