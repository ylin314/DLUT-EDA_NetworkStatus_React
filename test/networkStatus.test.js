import test from 'node:test';
import assert from 'node:assert/strict';
import { formatNetworkStatus, unavailableNetworkStatus } from '../src/services/networkStatus.js';

test('unreachable gateway is unknown and has no offline result', () => {
  assert.deepEqual(unavailableNetworkStatus(), {
    result: null, networkState: 'unknown', onlineStatus: '暂时无法确认',
  });
});

test('local disconnection remains distinct from a confirmed gateway logout', () => {
  const state = unavailableNetworkStatus({ disconnected: true });
  assert.equal(state.networkState, 'disconnected');
  assert.equal(state.result, null);
});

test('gateway string result is normalized for UI and operation decisions', () => {
  const state = formatNetworkStatus({ result: '1', uid: 'student', fee: 0, v4ip: '192.0.2.8' });
  assert.equal(state.result, 1);
  assert.equal(state.networkState, 'online');
  assert.equal(state.onlineStatus, '在线');
  assert.equal(state.ipAddress, '192.0.2.8');
});

test('unrecognized payload cannot be formatted as offline', () => {
  assert.equal(formatNetworkStatus({ result: 4 }).networkState, 'unknown');
  assert.equal(formatNetworkStatus({}).result, null);
});
