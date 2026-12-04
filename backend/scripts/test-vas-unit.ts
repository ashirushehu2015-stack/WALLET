import dotenv from 'dotenv';
import path from 'path';
dotenv.config({ path: path.resolve(__dirname, '../.env') });

import { VASService } from '../src/modules/vas/services/vas.service';
import { VASPricingService } from '../src/modules/vas/services/pricing.service';
import { VTPassProvider } from '../src/modules/vas/providers/vtpass.provider';
import { VASTransactionService } from '../src/modules/vas/services/vas.transaction.service';
import { VASWebhookController } from '../src/modules/vas/webhooks/vas.webhook.controller';
import { sanitizeForLogs } from '../src/config/logger';
import crypto from 'crypto';

async function runOfflineVASUnitTests() {
  console.log('=====================================================================');
  console.log('🧪 RUNNING VAS UNIT TEST SUITE (OFFLINE & ENGINE SPECIFICATION)');
  console.log('=====================================================================\n');

  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, desc: string) {
    if (condition) {
      console.log(`  ✅ [PASS] ${desc}`);
      passed++;
    } else {
      console.error(`  ❌ [FAIL] ${desc}`);
      failed++;
    }
  }

  // 1. Phone Normalization
  console.log('--- 1. Phone Normalization Tests ---');
  assert(VASService.normalizePhoneNumber('08031234567') === '08031234567', 'Standard 11-digit local format');
  assert(VASService.normalizePhoneNumber('+2348031234567') === '08031234567', 'E.164 +234 international format');
  assert(VASService.normalizePhoneNumber('2348031234567') === '08031234567', '234 without + prefix');
  assert(VASService.normalizePhoneNumber('0803-123-4567') === '08031234567', 'Dashes stripped correctly');
  assert(VASService.normalizePhoneNumber('0803 123 4567') === '08031234567', 'Spaces stripped correctly');

  let invalidCaught = false;
  try {
    VASService.normalizePhoneNumber('12345');
  } catch (e) {
    invalidCaught = true;
  }
  assert(invalidCaught, 'Rejects invalid short numbers');

  // 2. Telecom Prefix Auto-Detection
  console.log('\n--- 2. Telecom Prefix Detection Tests ---');
  assert(VASService.detectNetwork('08030000000') === 'MTN', 'MTN prefix 0803');
  assert(VASService.detectNetwork('08060000000') === 'MTN', 'MTN prefix 0806');
  assert(VASService.detectNetwork('07030000000') === 'MTN', 'MTN prefix 0703');
  assert(VASService.detectNetwork('08020000000') === 'AIRTEL', 'Airtel prefix 0802');
  assert(VASService.detectNetwork('08080000000') === 'AIRTEL', 'Airtel prefix 0808');
  assert(VASService.detectNetwork('08050000000') === 'GLO', 'Glo prefix 0805');
  assert(VASService.detectNetwork('07050000000') === 'GLO', 'Glo prefix 0705');
  assert(VASService.detectNetwork('08090000000') === '9MOBILE', '9mobile prefix 0809');
  assert(VASService.detectNetwork('08180000000') === '9MOBILE', '9mobile prefix 0818');

  // 3. VTpass Request ID Format Requirement (Africa/Lagos GMT+1)
  console.log('\n--- 3. VTpass Specification (request_id Format in Africa/Lagos) ---');
  const provider = new VTPassProvider();
  const reqId = provider.generateRequestId();
  const reqIdRegex = /^\d{12}[a-zA-Z0-9]{8,}$/;
  const lagosParts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Lagos',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value])
  );
  const expectedLagosPrefix = `${lagosParts.year}${lagosParts.month}${lagosParts.day}${lagosParts.hour}${lagosParts.minute}`;
  assert(reqIdRegex.test(reqId), `Generated request_id matches VTpass format: ${reqId}`);
  assert(reqId.startsWith(expectedLagosPrefix), `request_id starts with Africa/Lagos YYYYMMDDHHmm: ${expectedLagosPrefix}`);

  // 4. Authoritative Pricing & Commission Breakdown
  console.log('\n--- 4. Authoritative Wholesale Accounting Math ---');
  const mtn = VASPricingService.quoteAirtime('MTN', 5000);
  assert(mtn.sellingPrice === 5000, 'MTN Selling Price is ₦5,000');
  assert(mtn.providerCost === 4900, 'MTN Provider Cost is ₦4,900 (2% wholesale discount)');
  assert(mtn.profitAmount === 100, 'MTN Platform Margin is ₦100');
  assert(mtn.sellingPrice === mtn.providerCost + mtn.profitAmount, 'Sum Invariant: 4900 + 100 === 5000');

  const glo = VASPricingService.quoteAirtime('GLO', 10000);
  assert(glo.sellingPrice === 10000, 'Glo Selling Price is ₦10,000');
  assert(glo.providerCost === 9750, 'Glo Provider Cost is ₦9,750 (2.5% wholesale discount)');
  assert(glo.profitAmount === 250, 'Glo Platform Margin is ₦250');
  assert(glo.sellingPrice === glo.providerCost + glo.profitAmount, 'Sum Invariant: 9750 + 250 === 10000');

  const dataQuote = VASPricingService.quoteData(1500);
  assert(dataQuote.sellingPrice === 1500, 'Data selling price equals bundle cost');
  assert(dataQuote.providerCost === 1500, 'Data wholesale provider cost tracked');
  assert(dataQuote.serviceFee === 0, 'No extra hidden transaction fee on data');

  // 5. Five VTpass Environment Variables, Auth Header Separation & Production Endpoint Lock
  console.log('\n--- 5. Five VTpass Env Vars, Auth Headers & Sandbox Lock ---');
  const prodGuard1 = VTPassProvider.resolveSandboxConfig('https://vtpass.com/api', 'production');
  assert(prodGuard1.blockedProductionAttempt === true, 'Production URL https://vtpass.com/api is blocked');
  assert(prodGuard1.baseUrl === 'https://sandbox.vtpass.com/api', 'Blocked production URL forced to https://sandbox.vtpass.com/api');
  assert(prodGuard1.environment === 'sandbox', 'Blocked production environment forced to sandbox');

  const prodGuard2 = VTPassProvider.resolveSandboxConfig('https://sandbox.vtpass.com/api/', 'sandbox');
  assert(prodGuard2.blockedProductionAttempt === false, 'Genuine sandbox URL https://sandbox.vtpass.com/api/ is accepted');
  assert(prodGuard2.baseUrl === 'https://sandbox.vtpass.com/api', 'Trailing slash normalized cleanly');

  const origApi = process.env.VTPASS_API_KEY;
  const origPub = process.env.VTPASS_PUBLIC_KEY;
  const origSec = process.env.VTPASS_SECRET_KEY;

  process.env.VTPASS_API_KEY = 'unit_test_api_key_val';
  process.env.VTPASS_PUBLIC_KEY = 'unit_test_pub_key_val';
  process.env.VTPASS_SECRET_KEY = 'unit_test_sec_key_val';

  const envVerify = provider.verifyEnvironmentConfig();
  assert(envVerify.productionEndpointsDisabled === true, 'Production endpoints strictly disabled');
  assert(envVerify.getHeadersReady === true, 'GET headers ready (api-key + public-key only)');
  assert(envVerify.postHeadersReady === true, 'POST headers ready (api-key + secret-key only)');

  // 6. Log Redaction Safeguards
  console.log('\n--- 6. Credential Log Redaction Safeguards ---');
  const scrubbedObj = sanitizeForLogs({
    headers: {
      'api-key': 'unit_test_api_key_val',
      'public-key': 'unit_test_pub_key_val',
      'secret-key': 'unit_test_sec_key_val',
    },
    msg: 'Error with key unit_test_sec_key_val in message',
  });
  assert(scrubbedObj.headers['api-key'] === '[REDACTED]', 'api-key header redacted from logs');
  assert(scrubbedObj.headers['public-key'] === '[REDACTED]', 'public-key header redacted from logs');
  assert(scrubbedObj.headers['secret-key'] === '[REDACTED]', 'secret-key header redacted from logs');
  assert(!scrubbedObj.msg.includes('unit_test_sec_key_val'), 'Raw secret env value scrubbed from log message strings');

  if (origApi === undefined) delete process.env.VTPASS_API_KEY; else process.env.VTPASS_API_KEY = origApi;
  if (origPub === undefined) delete process.env.VTPASS_PUBLIC_KEY; else process.env.VTPASS_PUBLIC_KEY = origPub;
  if (origSec === undefined) delete process.env.VTPASS_SECRET_KEY; else process.env.VTPASS_SECRET_KEY = origSec;

  // 7. Pre-RizPay Hardening: Fail-Closed Simulation & Production Guard
  console.log('\n--- 7. Fail-Closed Missing Credentials & Zero Production Simulation ---');
  const origNodeEnv = process.env.NODE_ENV;
  const origAllowMock = process.env.VTPASS_ALLOW_MOCK_SIMULATION;
  const origStrictLive = process.env.VTPASS_STRICT_LIVE;
  const origAllowProd = process.env.VTPASS_ALLOW_PRODUCTION;

  process.env.NODE_ENV = 'production';
  process.env.VTPASS_ALLOW_MOCK_SIMULATION = 'true';
  delete process.env.VTPASS_STRICT_LIVE;
  assert(
    VTPassProvider.isMockSimulationAllowed() === false,
    'Production NEVER allows mock simulation even if VTPASS_ALLOW_MOCK_SIMULATION=true'
  );

  process.env.NODE_ENV = 'development';
  delete process.env.VTPASS_ALLOW_MOCK_SIMULATION;
  assert(
    VTPassProvider.isMockSimulationAllowed() === false,
    'Development does NOT silently simulate unless explicitly opted in'
  );

  // Fail-closed purchase when credentials are missing
  const savedApi = process.env.VTPASS_API_KEY;
  const savedSec = process.env.VTPASS_SECRET_KEY;
  delete process.env.VTPASS_API_KEY;
  delete process.env.VTPASS_SECRET_KEY;
  const failClosedRes = await provider.purchaseAirtime({
    network: 'MTN',
    recipientPhone: '08011111111',
    amount: 100,
    internalReference: 'AIR-TEST-FAILCLOSED',
    requestId: provider.generateRequestId(),
  });
  assert(failClosedRes.status === 'FAILED', 'Missing credentials fail closed with FAILED status (never fake SUCCESSFUL)');
  assert(
    failClosedRes.responseCode === 'MISSING_PROVIDER_CREDENTIALS',
    'Missing credentials return MISSING_PROVIDER_CREDENTIALS response code'
  );

  // Production endpoint opt-in guard
  process.env.VTPASS_ALLOW_PRODUCTION = 'true';
  const prodOptIn = VTPassProvider.resolveSandboxConfig('https://vtpass.com/api', 'production');
  assert(prodOptIn.blockedProductionAttempt === false && prodOptIn.environment === 'production', 'Production allowed only with explicit VTPASS_ALLOW_PRODUCTION=true');

  // Restore env
  if (origNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = origNodeEnv;
  if (origAllowMock === undefined) delete process.env.VTPASS_ALLOW_MOCK_SIMULATION; else process.env.VTPASS_ALLOW_MOCK_SIMULATION = origAllowMock;
  if (origStrictLive === undefined) delete process.env.VTPASS_STRICT_LIVE; else process.env.VTPASS_STRICT_LIVE = origStrictLive;
  if (origAllowProd === undefined) delete process.env.VTPASS_ALLOW_PRODUCTION; else process.env.VTPASS_ALLOW_PRODUCTION = origAllowProd;
  if (savedApi === undefined) delete process.env.VTPASS_API_KEY; else process.env.VTPASS_API_KEY = savedApi;
  if (savedSec === undefined) delete process.env.VTPASS_SECRET_KEY; else process.env.VTPASS_SECRET_KEY = savedSec;

  // 8. Multi-Provider Clearing Account Resolver
  console.log('\n--- 8. Provider-Scoped Clearing Asset Resolution ---');
  assert(
    VASTransactionService.resolveProviderClearingAccountName('VTPASS') === 'VTPASS_CLEARING_ASSET',
    'VTPASS resolves to VTPASS_CLEARING_ASSET'
  );
  assert(
    VASTransactionService.resolveProviderClearingAccountName(null) === 'VTPASS_CLEARING_ASSET',
    'Legacy null provider resolves safely to VTPASS_CLEARING_ASSET'
  );
  assert(
    VASTransactionService.resolveProviderClearingAccountName('RIZPAY') === 'RIZPAY_CLEARING_ASSET',
    'RIZPAY resolves to RIZPAY_CLEARING_ASSET'
  );

  // 9. Webhook Lifecycle-Safe Deduplication
  console.log('\n--- 9. Webhook Lifecycle-Safe Event Reference ---');
  const pendingPayload = JSON.stringify({ request_id: '202611101340abc', content: { transactions: { status: 'pending' } } });
  const deliveredPayload = JSON.stringify({ request_id: '202611101340abc', content: { transactions: { status: 'delivered' } } });
  const hPending = crypto.createHash('sha256').update(pendingPayload).digest('hex');
  const hDelivered = crypto.createHash('sha256').update(deliveredPayload).digest('hex');
  const refPending1 = VASWebhookController.buildEventReference('202611101340abc', hPending);
  const refPending2 = VASWebhookController.buildEventReference('202611101340abc', hPending);
  const refDelivered = VASWebhookController.buildEventReference('202611101340abc', hDelivered);
  assert(refPending1 === refPending2, 'Identical webhook replay produces identical eventReference');
  assert(refPending1 !== refDelivered, 'PENDING and DELIVERED webhooks for same request_id produce distinct eventReferences');

  console.log('\n=====================================================================');
  console.log(`🏁 UNIT SUITE COMPLETE: ${passed} PASSED, ${failed} FAILED`);
  console.log('=====================================================================\n');
  if (failed > 0) process.exit(1);
}

runOfflineVASUnitTests();
