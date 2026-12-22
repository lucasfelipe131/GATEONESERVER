import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

test('todos os IDs usados pelo painel existem no HTML e não se repetem', async () => {
  const [html, script] = await Promise.all([
    readFile(new URL('../public/index.html', import.meta.url), 'utf8'),
    readFile(new URL('../public/app.js', import.meta.url), 'utf8')
  ]);
  const htmlIds = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  const referencedIds = [...script.matchAll(/\$\('#([A-Za-z][\w-]*)'\)/g)].map(
    (match) => match[1]
  );
  const missing = [...new Set(referencedIds)].filter((id) => !htmlIds.includes(id));
  const duplicated = htmlIds.filter((id, index) => htmlIds.indexOf(id) !== index);
  assert.deepEqual(missing, []);
  assert.deepEqual([...new Set(duplicated)], []);
});

test('dashboard contém gráficos e o assistente possui aviso de segurança', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="revenueChart"/);
  assert.match(html, /id="chargeChart"/);
  assert.match(html, /id="expirationChart"/);
  assert.match(html, /A IA não aprova pagamentos nem executa renovações/);
});

test('painel mostra prioridades, prontidão e central de atendimentos', async () => {
  const [html, script] = await Promise.all([
    readFile(new URL('../public/index.html', import.meta.url), 'utf8'),
    readFile(new URL('../public/app.js', import.meta.url), 'utf8')
  ]);
  assert.match(html, /id="operationPriorities"/);
  assert.match(html, /id="automationReadinessDashboard"/);
  assert.match(html, /data-page-panel="conversations"/);
  assert.match(script, /async function loadConversations/);
  const start = script.indexOf('function automationReadiness(');
  const end = script.indexOf('\nfunction renderAutomationReadiness(', start);
  assert.ok(start >= 0 && end > start);
  const readiness = runInNewContext(`(${script.slice(start, end)})`);
  for (const approval of [true, false]) {
    const rows = readiness({settings:{global_pause:true,renewal_requires_approval:approval},
      integrations:{whatsapp:true,whatsappQr:true}});
    const renewal = rows.find(row => row.label === 'Proteção das renovações');
    assert.equal(renewal.ready, approval);
    assert.match(renewal.note, /política.*Agentes/);
    assert.doesNotMatch(renewal.note, /Cada renovação.*manual|automaticamente na fila/);
    const whatsapp = rows.find(row => row.label === 'WhatsApp configurado');
    assert.equal(whatsapp.ready, true);
    assert.match(whatsapp.note, /Confirme a sessão/);
    assert.doesNotMatch(whatsapp.note, /conectado por QR/);
  }
  assert.equal(readiness({settings:{},integrations:{}}).find(row => row.label === 'WhatsApp configurado').ready,false);
});
