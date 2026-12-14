const assert = require('node:assert/strict');
const test = require('node:test');

const modelsPath = require.resolve('../app/models');
const notificationsPath = require.resolve('../app/helpers/notifications');
const calls = [];
require.cache[modelsPath] = {
  id: modelsPath,
  filename: modelsPath,
  loaded: true,
  exports: {
    Sequelize: { Op: {} },
    sequelize: {
      QueryTypes: { UPDATE: 'UPDATE' },
      query: async (sql, options) => calls.push({ sql, ...options }),
    },
  },
};
require.cache[notificationsPath] = {
  id: notificationsPath,
  filename: notificationsPath,
  loaded: true,
  exports: {},
};
const { _update_app_setting } = require('../app/controllers/booking.controller');

test('saves and clears the booking banner and its toggle', async () => {
  for (const [message, enabled] of [['Please call first', '1'], ['', '0']]) {
    calls.length = 0;
    let status;
    const response = {
      status(code) {
        status = code;
        return this;
      },
      json() {},
    };
    await _update_app_setting({
      body: { pkey: '7', booking_infor: message, booking_infor_enabled: enabled },
    }, response);

    assert.equal(status, 200);
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /booking_infor = \?, booking_infor_enabled = \?/);
    assert.deepEqual(calls[0].replacements, [message, enabled, '7']);
  }
});
