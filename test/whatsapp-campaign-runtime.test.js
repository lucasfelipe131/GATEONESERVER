import test from 'node:test';
import assert from 'node:assert/strict';
import { startCampaignPump } from '../src/services/whatsapp-campaign-runtime.js';

test('campaign pump serializes ticks and waits for the pending delivery on shutdown', async () => {
  let release;
  let calls = 0;
  let cleared = false;
  const wait = new Promise((resolve) => { release = resolve; });
  const pump = startCampaignPump({
    createCampaigns: () => ({ processNext: async () => { calls++; await wait; return { processed: true }; } }),
    setTimer: () => 1,
    clearTimer: () => { cleared = true; }
  });
  const first = pump.tick();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal((await pump.tick()).processed, false);
  const shutdown = pump.stop();
  assert.equal(cleared, true);
  assert.equal(calls, 1);
  release();
  await shutdown;
  assert.equal((await first).processed, true);
  assert.equal((await pump.tick()).processed, false);
  assert.equal(calls, 1);
});

test('campaign pump redacts a failed provider call and resumes only on a later tick', async () => {
  const warnings = [];
  let calls = 0;
  const pump = startCampaignPump({
    createCampaigns: () => ({ processNext: async () => {
      if (++calls === 1) throw new Error('Bearer private-token provider-payload');
      return { processed: true };
    } }),
    logger: { warn: (...args) => warnings.push(args) },
    setTimer: () => 1, clearTimer: () => {}
  });
  assert.deepEqual(await pump.tick(), { processed: false, reason: 'CAMPAIGN_PROCESS_UNAVAILABLE' });
  assert.doesNotMatch(JSON.stringify(warnings), /private-token|provider-payload/);
  assert.equal((await pump.tick()).processed, true);
  assert.equal(calls, 2);
  await pump.stop();
});
