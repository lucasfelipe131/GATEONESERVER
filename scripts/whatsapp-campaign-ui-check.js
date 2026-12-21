import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { chromium } from 'playwright';

if (process.env.NODE_ENV !== 'test') {
  throw new Error('Campaign UI checks require NODE_ENV=test; synthetic local fixtures only.');
}

const output = resolve('artifacts');
await mkdir(output, { recursive: true });
const publicDirectory = resolve('public');
const app = Fastify();
await app.register(fastifyStatic, { root: publicDirectory, index: false });
app.get('/', async (_, reply) => reply.type('text/html').send(
  (await readFile(resolve(publicDirectory, 'index.html'), 'utf8')).replace(
    'src="/app.js"', 'src="/campaign-preview-fixture.js"'
  )
));
app.get('/campaign-preview-fixture.js', async (_, reply) => reply.type('text/javascript').send(`
  import { createCampaigns } from '/campaigns.js';
  import { createNavigation } from '/navigation.js';
  const campaign = {
    id: 'synthetic-campaign', name: 'Novidades de verão · exemplo fictício', status: 'DRAFT',
    templateName: 'novidades_gate_exemplo', language: 'pt_BR', segment: 'active',
    bodyParameters: ['{{nome}}', 'Acompanhe as novidades e dicas no canal do GATE.'],
    created_at: '2031-01-01T12:00:00Z', counts: { SENT: 0, REVIEW: 0 }
  };
  const readiness = {
    enabled: false, ready: false, missing: ['CAMPAIGNS_DISABLED'],
    templateStatus: 'EXEMPLO_LOCAL', templateCategory: 'MARKETING'
  };
  const calls = [];
  const api = async (path, options = {}) => {
    calls.push({ path, method: options.method || 'GET' });
    if (options.method && options.method !== 'GET') throw new Error('LOCAL_FIXTURE_MUTATIONS_DISABLED');
    if (path === '/api/admin/campaigns') return { campaigns: [campaign], readiness };
    if (path === '/api/admin/campaigns/synthetic-campaign/preview') return {
      campaign, readiness,
      preview: {
        hash: 'synthetic-local-preview', eligible: 24, excluded: 8,
        templateText: 'Olá {{1}}! {{2}}',
        reasons: { MARKETING_CONSENT_REQUIRED: 5, CONSENT_PHONE_CHANGED: 2, GLOBAL_OPT_OUT: 1 },
        samples: [
          { name: 'Marina · cliente fictício', phone: '•••• 1234', message: 'Olá Marina! Acompanhe as novidades e dicas no canal do GATE.' },
          { name: 'Rafael · cliente fictício', phone: '•••• 5678', message: 'Olá Rafael! Acompanhe as novidades e dicas no canal do GATE.' }
        ]
      }
    };
    throw new Error('UNEXPECTED_LOCAL_FIXTURE_REQUEST');
  };
  document.getElementById('loginShell').classList.add('hidden');
  document.getElementById('appShell').classList.remove('hidden');
  document.getElementById('pageEyebrow').textContent = 'SIMULAÇÃO LOCAL · DADOS FICTÍCIOS';
  document.getElementById('pageTitle').textContent = 'Campanhas';
  document.getElementById('safetyBadge').textContent = 'EXEMPLO · SEM ENVIOS';
  document.querySelectorAll('.page').forEach(element => element.classList.toggle('active', element.dataset.pagePanel === 'campaigns'));
  document.querySelectorAll('.nav-item').forEach(element => element.classList.toggle('active', element.dataset.page === 'campaigns'));
  document.getElementById('campaignName').value = campaign.name;
  document.getElementById('campaignTemplate').value = campaign.templateName;
  document.getElementById('campaignSegment').value = campaign.segment;
  document.getElementById('campaignParameters').value = campaign.bodyParameters.join('\\n');
  const navigation = createNavigation();
  const ui = createCampaigns({ api, canRead: () => true, canManage: () => true, confirm: () => false });
  await ui.load();
  await ui.preview(campaign.id);
  window.campaignUiFixture = { ui, calls, navigation, ready: true };
`));

const base = await app.listen({ port: 0, host: '127.0.0.1' });
const origin = new URL(base).origin;
let browser;
let checks = 0;
const summary = [];
try {
  browser = await chromium.launch({ headless: true });
  for (const [name, width, height] of [['desktop', 1440, 1000], ['mobile', 390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    const pageErrors = [], externalRequests = [], consoleErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    await page.route('**/*', route => {
      if (new URL(route.request().url()).origin !== origin) {
        externalRequests.push(route.request().url());
        return route.abort('blockedbyclient');
      }
      return route.continue();
    });
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.campaignUiFixture?.ready === true);
    assert.equal(await page.locator('[data-page-panel="campaigns"]').isVisible(), true); checks++;
    assert.equal(await page.locator('#campaignPreview .campaign-counts strong').first().textContent(), '24'); checks++;
    assert.equal(await page.locator('#campaignPreview .campaign-counts strong').nth(1).textContent(), '8'); checks++;
    assert.match(await page.locator('#campaignPreview').textContent(), /cliente fictício/); checks++;
    assert.match(await page.locator('#campaignPreview').textContent(), /Sem autorização para marketing/); checks++;
    assert.match(await page.locator('#campaignReadiness').textContent(), /Envios de campanhas desativados/); checks++;
    await page.locator('#campaignApprovalConfirmed').check();
    assert.equal(await page.locator('#campaignApprove').isDisabled(), true); checks++;
    assert.equal(await page.evaluate(() => window.campaignUiFixture.calls.some(call => call.method !== 'GET')), false); checks++;
    const overflow = await page.evaluate(() => ({
      viewport: innerWidth,
      document: document.documentElement.scrollWidth,
      panel: document.querySelector('[data-page-panel="campaigns"]').scrollWidth,
      panelWidth: document.querySelector('[data-page-panel="campaigns"]').clientWidth
    }));
    assert.ok(overflow.document <= overflow.viewport, `${name} horizontal document overflow: ${JSON.stringify(overflow)}`); checks++;
    assert.ok(overflow.panel <= overflow.panelWidth, `${name} campaign panel overflow: ${JSON.stringify(overflow)}`); checks++;
    if (name === 'mobile') {
      await page.locator('#menuButton').click();
      assert.equal(await page.locator('#sidebar').evaluate(element => element.classList.contains('open')), true); checks++;
      await page.locator('#menuClose').click();
      assert.equal(await page.locator('#sidebar').evaluate(element => element.classList.contains('open')), false); checks++;
      await page.waitForFunction(() => document.getElementById('sidebar').getBoundingClientRect().right <= 1);
    }
    await page.evaluate(() => scrollTo(0, 0));
    const screenshot = resolve(output, `campaigns-${name}.png`);
    await page.screenshot({ path: screenshot, fullPage: true });
    assert.deepEqual(pageErrors, []); checks++;
    assert.deepEqual(consoleErrors, []); checks++;
    assert.deepEqual(externalRequests, []); checks++;
    summary.push({ viewport: name, width, height, screenshot, overflow, checks: 'PASS', requests: 'local fixtures only' });
    await page.close();
  }
  const report = { status: 'PASS', assertions: checks, scenarios: summary, sends: 0, production: 'not accessed' };
  await writeFile(resolve(output, 'campaigns-ui-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`Campaign UI PASS: ${checks} assertions; desktop1440/mobile390; no JS errors, no overflow, no sends, no external requests.`);
} finally {
  await browser?.close();
  await app.close();
}
