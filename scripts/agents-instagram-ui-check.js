import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { chromium } from 'playwright';

if (process.env.NODE_ENV !== 'test') throw new Error('Use NODE_ENV=test. Synthetic local UI fixtures only.');
const output = resolve('artifacts'), publicDirectory = resolve('public');
await mkdir(output, { recursive: true });
const html = await readFile(resolve(publicDirectory, 'index.html'), 'utf8');
assert.ok(html.includes('src="/app.js"'), 'Expected the existing app module entry point.');
const app = Fastify();
await app.register(fastifyStatic, { root: publicDirectory, index: false });
app.get('/', async (_request, reply) => reply.type('text/html').send(html.replace('src="/app.js"', 'src="/agents-instagram-fixture.js"')));
app.get('/agents-instagram-fixture.js', async (_request, reply) => reply.type('text/javascript').send(`
  import { createAutomation } from '/automation.js';
  import { createInstagram } from '/instagram.js';
  import { createNavigation } from '/navigation.js';
  const access = { read: true, manage: true };
  const calls = [];
  const image = new URL('/synthetic-preview.jpg', location.href); image.protocol='https:';
  const post = { id:'synthetic-post',name:'Atendimento próximo · exemplo fictício',status:'DRAFT',
    caption:'Olá! Conte com o atendimento do GATE para entender seus planos e acompanhar a renovação. Esta é uma prévia fictícia, sem publicação.',
    imageUrl:image.href,altText:'Logotipo do GATE usado apenas nesta demonstração local.',isAiGenerated:false };
  const blocked = { enabled:false,ready:false,missing:['INSTAGRAM_PUBLISHING_DISABLED'] };
  const agents = [
    {id:'service',title:'Atendimento e suporte',enabled:true,ready:true,description:'Responde com contexto, uma pergunta por vez, e encaminha solicitações à equipe.',blockers:[]},
    {id:'growth',title:'Captação e qualificação',enabled:true,ready:true,description:'Recebe interessados, identifica o dispositivo e o plano e acompanha o funil.',blockers:[]},
    {id:'renewal',title:'Renovação após pagamento',enabled:true,ready:false,description:'Usa pagamento conciliado e política validada; cada cliente passa pelas verificações do executor.',blockers:['RENEWAL_POLICY_REVIEW_REQUIRED']},
    {id:'campaigns',title:'Relacionamento no WhatsApp',enabled:false,ready:false,description:'Envia campanhas aprovadas apenas para números com consentimento específico.',blockers:['CAMPAIGNS_DISABLED']},
    {id:'instagram',title:'Instagram e calendário',enabled:false,ready:false,description:'Publica imagens e legendas revisadas no horário aprovado.',blockers:['INSTAGRAM_PUBLISHING_DISABLED']}
  ];
  const api = async (path, options={}) => {
    calls.push({path,method:options.method || 'GET'});
    if (options.method && options.method !== 'GET') throw new Error('SYNTHETIC_UI_MUTATIONS_BLOCKED');
    if(path==='/api/admin/agents') return {paused:false,agents,funnel:{qualified:2},metrics:{conversations:12,human_requests:3,renewals:4}};
    if(path==='/api/admin/agents/leads?limit=100') return {items:[
      {id:'synthetic-lead-1',name:'Pessoa A · fictícia',whatsapp_masked:'•••• 1234',device:'Smart TV',desired_plan:'monthly',stage:'QUALIFIED'},
      {id:'synthetic-lead-2',name:'Pessoa B · fictícia',whatsapp_masked:'•••• 5678',device:null,desired_plan:null,stage:'HUMAN_REQUESTED'}]};
    if(path==='/api/admin/instagram/posts') return {items:[post,{...post,id:'synthetic-scheduled',name:'Dicas de atendimento · exemplo fictício',status:'QUEUED',scheduledAt:'2027-04-12T12:00:00Z'}],readiness:blocked};
    if(path==='/api/admin/instagram/posts/synthetic-post/preview') return {post,preview:{...post,hash:'a'.repeat(64),account:{id:'111',username:'gate.exemplo_ficticio'}},readiness:blocked};
    throw new Error('UNEXPECTED_SYNTHETIC_UI_REQUEST');
  };
  document.getElementById('loginShell').classList.add('hidden');
  document.getElementById('appShell').classList.remove('hidden');
  document.getElementById('safetyBadge').textContent='EXEMPLO LOCAL · SEM ENVIOS';
  document.getElementById('pageEyebrow').textContent='SIMULAÇÃO LOCAL · DADOS FICTÍCIOS';
  const navigation=createNavigation();
  const agentUi=createAutomation({api,canRead:()=>access.read,canManage:()=>access.manage});
  const instagramUi=createInstagram({api,canRead:()=>access.read,canManage:()=>access.manage});
  const show = async name => {
    document.querySelectorAll('.page').forEach(node=>node.classList.toggle('active',node.dataset.pagePanel===name));
    document.querySelectorAll('.nav-item').forEach(node=>node.classList.toggle('active',node.dataset.page===name));
    document.getElementById('pageTitle').textContent=name==='agents'?'Agentes e resultados':'Instagram';
    navigation.close({restoreFocus:false});
    await (name==='agents'?agentUi:instagramUi).load();
    scrollTo(0,0);
  };
  agentUi.updateAccess();instagramUi.updateAccess();
  document.querySelectorAll('[data-page="agents"],[data-page="instagram"]').forEach(button=>button.addEventListener('click',()=>void show(button.dataset.page)));
  await show('agents');
  window.agentsInstagramFixture={access,calls,agentUi,instagramUi,show,ready:true};
`));

const base = await app.listen({ port: 0, host: '127.0.0.1' });
const origin = new URL(base).origin, fixtureImage = new URL('/synthetic-preview.jpg', base);
fixtureImage.protocol = 'https:';
const logo = await readFile(resolve(publicDirectory, 'assets/gate-one-pro-logo.png'));
let browser, assertions = 0;
const scenarios = [];
function check(condition, message) { assert.ok(condition, message); assertions++; }
try {
  browser = await chromium.launch({ headless: true });
  for (const [viewport, width, height] of [['desktop',1440,1000],['mobile',390,844]]) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    const errors = [], externalRequests = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', entry => { if (entry.type() === 'error') errors.push(entry.text()); });
    await page.route('**/*', route => {
      const url = route.request().url();
      // The logo fixture is fulfilled in memory. Its virtual HTTPS URL is
      // necessary for the real preview's HTTPS guard; no HTTPS request is sent.
      if (url === fixtureImage.href) return route.fulfill({ status: 200, contentType: 'image/png', body: logo });
      if (new URL(url).origin !== origin) { externalRequests.push(url); return route.abort('blockedbyclient'); }
      return route.continue();
    });
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.agentsInstagramFixture?.ready === true);
    check(await page.locator('[data-page-panel="agents"]').isVisible(), `${viewport}: agents panel visible`);
    check(await page.locator('#agentsCards .agent-card').count() === 5, 'Five agents are rendered');
    check((await page.locator('#agentsMetrics strong').allTextContents()).join(',') === '12,3,4,2', 'Synthetic metrics are exact');
    check((await page.locator('#agentLeads').textContent()).includes('•••• 1234'), 'Lead destination is masked');
    check((await page.locator('#agentsCards').textContent()).includes('Validar a política de renovação'), 'Renewal blocker is readable');
    check(await page.locator('#agentLeads select').count() === 2, 'Managers see stage controls');
    const agentOverflow = await page.evaluate(() => ({ width:innerWidth,document:document.documentElement.scrollWidth }));
    check(agentOverflow.document <= agentOverflow.width, `${viewport}: agents document has no horizontal overflow`);
    await page.screenshot({ path: resolve(output,`agents-${viewport}.png`), fullPage:true });
    await page.evaluate(async () => {
      const f=window.agentsInstagramFixture;f.access.manage=false;f.agentUi.updateAccess();await f.agentUi.load();
    });
    check(await page.locator('#agentLeads select').count() === 0, 'Read-only viewers have no stage controls');
    const unread = await page.evaluate(async () => {
      const f=window.agentsInstagramFixture;f.access.read=false;f.agentUi.updateAccess();
      const before=f.calls.length;await f.agentUi.load();return{before,after:f.calls.length,hidden:document.querySelector('[data-page="agents"]').hidden};
    });
    check(unread.hidden && unread.before === unread.after, 'Unauthorized viewers do not request data');
    await page.evaluate(() => {
      const f=window.agentsInstagramFixture;f.access.read=true;f.access.manage=true;f.agentUi.updateAccess();f.instagramUi.updateAccess();
    });
    if (viewport === 'mobile') {
      await page.locator('#menuButton').click();
      check(await page.locator('#sidebar').evaluate(node=>node.classList.contains('open')), 'Mobile menu opens');
    }
    await page.locator('[data-page="instagram"]').click();
    await page.locator('[data-social-preview="synthetic-post"]').waitFor({ state:'visible' });
    check(await page.locator('[data-page-panel="instagram"]').isVisible(), 'Instagram panel visible after navigation');
    await page.locator('[data-social-preview="synthetic-post"]').click();
    await page.locator('#instagramApprovalForm').waitFor({ state:'visible' });
    await page.waitForFunction(() => document.querySelector('#instagramPreview img')?.naturalWidth > 0);
    check((await page.locator('#instagramPreview').textContent()).includes('gate.exemplo_ficticio'), 'Preview names the exact synthetic account');
    check((await page.locator('#instagramPreview').textContent()).includes('Esta é uma prévia fictícia'), 'Preview shows exact reviewed caption');
    await page.locator('#instagramApproved').check();
    check(await page.locator('#instagramApprove').isDisabled(), 'Unready preview stays unapprovable after checkbox');
    check((await page.locator('#instagramList').textContent()).includes('Agendada'), 'Scheduled posts remain visible');
    check(await page.evaluate(() => window.agentsInstagramFixture.calls.every(call=>call.method==='GET')), 'No write, message, or publication was attempted');
    const instagramOverflow = await page.evaluate(() => ({ width:innerWidth,document:document.documentElement.scrollWidth,
      panel:document.querySelector('[data-page-panel="instagram"]').scrollWidth,panelWidth:document.querySelector('[data-page-panel="instagram"]').clientWidth }));
    check(instagramOverflow.document <= instagramOverflow.width, `${viewport}: Instagram document has no horizontal overflow`);
    check(instagramOverflow.panel <= instagramOverflow.panelWidth, `${viewport}: Instagram panel has no horizontal overflow`);
    if (viewport === 'mobile') await page.waitForFunction(() => document.getElementById('sidebar').getBoundingClientRect().right <= 1);
    await page.evaluate(() => scrollTo(0,0));
    await page.screenshot({ path:resolve(output,`instagram-${viewport}.png`),fullPage:true });
    check(!errors.length, `${viewport}: no JS or console errors: ${JSON.stringify(errors)}`);
    check(!externalRequests.length, `${viewport}: no external request: ${JSON.stringify(externalRequests)}`);
    scenarios.push({ viewport,width,height,agentsScreenshot:resolve(output,`agents-${viewport}.png`),
      instagramScreenshot:resolve(output,`instagram-${viewport}.png`),agentOverflow,instagramOverflow,status:'PASS' });
    await page.close();
  }
  const report={ status:'PASS',assertions,scenarios,externalNetworkRequests:0,mutations:0,messages:0,publishedPosts:0,
    environment:'local synthetic fixtures; production was not accessed',image:'Existing logo fulfilled in memory; no publishing-media validation is claimed' };
  await writeFile(resolve(output,'agents-instagram-ui-report.json'),JSON.stringify(report,null,2)+'\n');
  console.log(`Agents + Instagram UI PASS: ${assertions} assertions; desktop1440/mobile390; no JS errors, horizontal document overflow, external network, writes or publication.`);
} finally { await browser?.close(); await app.close(); }
