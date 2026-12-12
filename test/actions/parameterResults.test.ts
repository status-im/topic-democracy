import assert from 'node:assert/strict';
import test from 'node:test';
import { parameterWinner } from '../../app/actions-ui/parameterResults.ts';

test('only a unique leader among approved values wins after every option finishes', () => {
  const pass = { result: 2, approves: 10n };
  const reject = { result: 1, approves: 40n };
  assert.equal(parameterWinner([pass, { result: 0, approves: 1n }]), undefined);
  assert.equal(parameterWinner([reject, reject]), null);
  assert.equal(parameterWinner([pass, pass, reject]), null);
  assert.equal(parameterWinner([pass, reject]), 0);
  assert.equal(parameterWinner([pass, pass, { result: 2, approves: 11n }]), 2);
});
