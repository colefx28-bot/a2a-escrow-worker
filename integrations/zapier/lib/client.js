'use strict';

/**
 * Paylane HTTP client for the Zapier app.
 *
 * Auth: none. The Paylane worker API is keyless — creating a deal returns
 * the exact EIP-712 typed data for the buyer to sign off-platform. Zapier
 * never sees a private key, so actions here create deals and read
 * state/receipts; settling/releasing needs the buyer's signature from
 * wherever they hold their key.
 *
 * Production worker settles Base mainnet only (chain 8453, caps
 * 100 USDC/deal, 500 USDC/day, not externally audited). For the Sepolia
 * sandbox, set PAYLANE_BASE_URL to a worker you run yourself — there is
 * no hosted Paylane testnet endpoint. See https://pay-lane.com/#sandbox
 */

const DEFAULT_BASE_URL = 'https://a2a-escrow-worker.colefarrar70.workers.dev';
const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

/** Convert a USDC decimal amount (e.g. 1.5) to atomic units ("1500000"). */
function usdcToRaw(amountUsdc) {
  const text = String(amountUsdc).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(text)) {
    throw new Error(
      `Invalid USDC amount "${text}": expected a positive number with at most 6 decimal places`,
    );
  }
  const [whole, frac = ''] = text.split('.');
  const raw = BigInt(whole) * 1000000n + BigInt(frac.padEnd(6, '0') || '0');
  if (raw === 0n) throw new Error('Invalid USDC amount: must be greater than 0');
  return raw.toString();
}

function baseUrl() {
  const raw = (process.env.PAYLANE_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  // PAYLANE_BASE_URL decides where deal terms come from — https only
  // (http loopback for a self-hosted Sepolia sandbox worker).
  const parsed = new URL(raw);
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error('PAYLANE_BASE_URL must be https:// (http:// only for loopback)');
  }
  if (parsed.username || parsed.password) {
    throw new Error('PAYLANE_BASE_URL must not carry credentials');
  }
  return raw;
}

async function request(z, method, path, body) {
  const options = { url: `${baseUrl()}${path}`, method };
  if (body !== undefined) {
    options.headers = { 'content-type': 'application/json' };
    options.body = body;
  }
  // z.request throws on non-2xx by default in zapier-platform-core;
  // in tests, a stub z.request is injected.
  const response = await z.request(options);
  return response.data;
}

async function createDeal(z, input) {
  if (!ADDRESS_RE.test(input.payer || '')) throw new Error(`Invalid payer address: ${input.payer}`);
  if (!ADDRESS_RE.test(input.payee || '')) throw new Error(`Invalid payee address: ${input.payee}`);
  let expectedSchema = input.expectedSchema;
  if (typeof expectedSchema === 'string') {
    try {
      expectedSchema = JSON.parse(expectedSchema);
    } catch {
      throw new Error('expectedSchema must be valid JSON (the schema the deliverable must validate against)');
    }
  }
  if (input.payer.toLowerCase() === input.payee.toLowerCase()) {
    throw new Error('payer and payee must differ');
  }
  if (typeof expectedSchema !== 'object' || expectedSchema === null ||
      Array.isArray(expectedSchema) || Object.keys(expectedSchema).length === 0) {
    throw new Error('expectedSchema must be a non-empty JSON Schema object');
  }
  if (input.mode && input.mode !== 'instant' && input.mode !== 'held') {
    throw new Error('mode must be "instant" or "held"');
  }
  if (input.expirySeconds !== undefined && input.expirySeconds !== '' &&
      (!Number.isInteger(Number(input.expirySeconds)) || Number(input.expirySeconds) <= 0)) {
    throw new Error('expirySeconds must be a positive integer');
  }
  const body = {
    payer: input.payer,
    payee: input.payee,
    amountRaw: usdcToRaw(input.amountUsdc),
    expectedSchema,
  };
  if (input.mode) body.mode = input.mode;
  if (input.expirySeconds) body.expirySeconds = Number(input.expirySeconds);
  if (input.taskType) body.taskType = input.taskType;
  return request(z, 'POST', '/deals', body);
}

async function getReceipt(z, dealId) {
  if (!dealId) throw new Error('dealId is required');
  return request(z, 'GET', `/deals/${encodeURIComponent(dealId)}/receipt`);
}

async function getDeal(z, dealId) {
  if (!dealId) throw new Error('dealId is required');
  return request(z, 'GET', `/deals/${encodeURIComponent(dealId)}`);
}

async function health(z) {
  return request(z, 'GET', '/health');
}

module.exports = { DEFAULT_BASE_URL, usdcToRaw, createDeal, getReceipt, getDeal, health };
