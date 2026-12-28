'use strict';

const authentication = require('./authentication');
const createDeal = require('./creates/create_deal');
const getReceipt = require('./searches/get_receipt');
const getDeal = require('./searches/get_deal');

module.exports = {
  version: require('./package.json').version,
  platformVersion: require('zapier-platform-core').version,
  authentication,
  creates: { [createDeal.key]: createDeal },
  searches: { [getReceipt.key]: getReceipt, [getDeal.key]: getDeal },
  // No triggers yet: Paylane has no webhook surface. Poll Get Deal /
  // Get Receipt from a Schedule trigger instead. A receipt trigger
  // becomes honest only when the worker can push settlement events.
  triggers: {},
};
