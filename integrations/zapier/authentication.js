'use strict';

const { health } = require('./lib/client');

// Auth: none. The Paylane API is keyless — there is no API key to
// collect, and signing keys never enter Zapier. Zapier still wants an
// authentication object, so this is a field-less custom auth whose test
// just proves the worker is reachable and ready.
module.exports = {
  type: 'custom',
  fields: [],
  test: async (z) => {
    const data = await health(z);
    if (data.ready !== true) {
      throw new Error(`Paylane worker not ready: ${JSON.stringify(data.problems || data)}`);
    }
    return data;
  },
  connectionLabel: 'Paylane (no auth — keyless API)',
};
