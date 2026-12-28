'use strict';

const { getReceipt } = require('../lib/client');

module.exports = {
  key: 'get_receipt',
  noun: 'Receipt',
  display: {
    label: 'Get Receipt',
    description:
      'Gets the validation receipt for a settled/released Paylane deal (schema/deliverable hashes, settlement tx). Errors with RECEIPT_NOT_AVAILABLE until the deal settles.',
  },
  operation: {
    inputFields: [
      { key: 'dealId', label: 'Deal ID', type: 'string', required: true },
    ],
    // Zapier searches return an array; a receipt is a single object.
    perform: async (z, bundle) => [await getReceipt(z, bundle.inputData.dealId)],
    sample: {
      dealId: '0x0000000000000000000000000000000000000000000000000000000000000000',
      receiptHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
    },
    outputFields: [
      { key: 'dealId', label: 'Deal ID', type: 'string' },
      { key: 'receiptHash', label: 'Receipt Hash', type: 'string' },
    ],
  },
};
