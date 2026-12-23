import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const script = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const start = script.indexOf('function bitPanelWatchMessage(');
const end = script.indexOf('\nfunction renderBitPanelWatch(', start);
assert.ok(start >= 0 && end > start);
const message = runInNewContext(`(${script.slice(start, end)})`);

test('configured monitoring waits for a real first observation and does not equate credentials with access', () => {
  assert.match(message({ enabled: true, integrations: { bitpanelSession: true } }), /Aguardando a primeira consulta/);
  assert.doesNotMatch(message({ enabled: true }), /Consulta concluída|conectado|API liberada/);
  assert.match(message({ enabled: false, state: { status: 'API_DISABLED' } }), /desativado/);
});

test('monitoring UI distinguishes authentication and unverified access changes from financial activation', () => {
  const auth = message({ enabled: true, state: { status: 'SESSION_REQUIRED', checkedAt: '2026-12-23T17:54:00.000Z' } });
  assert.match(auth, /Atualize a sessão autenticada/);
  assert.match(auth, /23\/12\/2026, 14:54 \(Brasília\)/);
  const changed = message({ enabled: true, state: { status: 'API_ACCESS_CHANGED_UNVERIFIED' } });
  assert.match(changed, /liberação precisa ser validada/);
  assert.match(changed, /ativação de cadastros e renovações é validada separadamente/);
  assert.doesNotMatch(changed, /cadastros ativos|renovações ativas|API liberada/);
  assert.match(message({ enabled: true, state: { status: 'REPLY_RECEIVED' } }), /Há resposta em um dos chamados/);
});

test('unexpected persisted content and invalid timestamps never reach the monitoring notice', () => {
  const privateValue = 'synthetic-private-token-or-message';
  for (const status of ['toString', 'constructor', privateValue]) {
    const text = message({ enabled: true, state: { status, checkedAt: privateValue,
      body: privateValue, error: privateValue, token: privateValue } });
    assert.match(text, /não conseguiu conferir/);
    assert.doesNotMatch(text, /synthetic-private-token-or-message|function|Última consulta/);
  }
});
