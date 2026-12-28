'use strict';

const { createDeal } = require('../lib/client');

module.exports = {
  key: 'create_deal',
  noun: 'Deal',
  display: {
    label: 'Create Deal',
    description:
      'Creates a Paylane escrow deal and returns the deal ID plus the EIP-712 typed data the buyer signs to fund/settle. No API key; signing happens off-Zapier.',
  },
  operation: {
    inputFields: [
      { key: 'payer', label: 'Payer (Buyer) Address', type: 'string', required: true, helpText: 'EVM address of the buyer agent (0x…).' },
      { key: 'payee', label: 'Payee (Provider) Address', type: 'string', required: true, helpText: 'EVM address of the provider agent (0x…).' },
      {
        key: 'amountUsdc',
        label: 'Amount (USDC)',
        type: 'number',
        required: true,
        helpText: 'Deal size in USDC. Caps: 100/deal, 500/day. Instant mode is under 25 USDC only.',
      },
      {
        key: 'expectedSchema',
        label: 'Expected Schema (JSON)',
        type: 'text',
        required: true,
        helpText: 'JSON Schema the deliverable must validate against before funds release.',
      },
      {
        key: 'mode',
        label: 'Mode',
        type: 'string',
        required: false,
        choices: { instant: 'Instant (1.5%, under 25 USDC)', held: 'Held escrow (2% under 100, 1.5% at/above)' },
        helpText: 'Leave blank for the default: instant under 25 USDC, held at/above.',
      },
      { key: 'expirySeconds', label: 'Expiry (Seconds)', type: 'integer', required: false, default: '3600' },
      { key: 'taskType', label: 'Task Type', type: 'string', required: false },
    ],
    perform: async (z, bundle) => createDeal(z, bundle.inputData),
    // Sample shape only (illustrative values, not a real deal).
    sample: {
      dealId: '0x0000000000000000000000000000000000000000000000000000000000000000',
      status: 'CREATED',
    },
    outputFields: [
      { key: 'dealId', label: 'Deal ID', type: 'string' },
      { key: 'status', label: 'Status', type: 'string' },
    ],
  },
};
