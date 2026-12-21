// Separate from billing/renewal workers: one campaign attempt per interval.
export function startCampaignPump({
  createCampaigns,
  intervalMs = 5000,
  logger = console,
  setTimer = setInterval,
  clearTimer = clearInterval
}) {
  let stopped = false;
  let pending = null;
  const tick = () => {
    if (stopped || pending) return Promise.resolve({ processed: false, reason: 'idle' });
    pending = Promise.resolve()
      .then(createCampaigns)
      .then((campaigns) => campaigns.processNext())
      .catch((error) => {
        // Provider responses and credentials must never enter worker logs.
        const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(error?.code || '')
          ? error.code : 'CAMPAIGN_PROCESS_UNAVAILABLE';
        logger.warn?.({ code }, 'Processamento da campanha indisponível.');
        return { processed: false, reason: code };
      })
      .finally(() => { pending = null; });
    return pending;
  };
  const timer = setTimer(() => { void tick(); }, intervalMs);
  timer.unref?.();
  return {
    tick,
    async stop() {
      stopped = true;
      clearTimer(timer);
      await pending;
    }
  };
}
