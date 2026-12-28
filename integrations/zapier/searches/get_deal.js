'use strict';

const { getDeal } = require('../lib/client');

module.exports = {
  key: 'get_deal',
  noun: 'Deal',
  display: {
    label: 'Get Deal',
    description: 'Gets the current state of a Paylane escrow deal.',
  },
  operation: {
    inputFields: [
      { key: 'dealId', label: 'Deal ID', type: 'string', required: true },
    ],
    perform: async (z, bundle) => [await getDeal(z, bundle.inputData.dealId)],
    sample: {
      status: 'OK',
      deal: { dealId: '0x0000000000000000000000000000000000000000000000000000000000000000', status: 'CREATED' },
    },
    outputFields: [{ key: 'status', label: 'Status', type: 'string' }],
  },
};
