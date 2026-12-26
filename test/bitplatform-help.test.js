import test from 'node:test';
import assert from 'node:assert/strict';
import {getBitPlatformHelp,bitPlatformDeviceGuide,bitPlatformSupportReference,BITPLATFORM_HELP_VERIFIED_AT} from '../src/services/bitplatform-help.js';
import {buildCustomerHelp} from '../src/services/customer-help-content.js';

const now = new Date('2026-12-26T14:00:00Z');

test('reviewed public help uses only source routes without account data or arbitrary catalogue overrides',()=>{
  const help=buildCustomerHelp({now,catalog:{externalHelp:{sourceUrl:'https://outside.invalid/?password=synthetic-secret'}}}).externalHelp;
  assert.equal(help.provider,'BIT Apps');assert.equal(help.verifiedAt,BITPLATFORM_HELP_VERIFIED_AT);
  assert.deepEqual(help.guides.map(item=>item.id),['samsung','lg','roku','android','tvbox','fire','apple','pc','web','stb']);
  for (const guide of help.guides) {
    const url=new URL(guide.url);assert.equal(url.origin,'https://bitplatform.vip');assert.equal(url.pathname,'/');
    assert.equal(url.hash,`#${guide.id}`);assert.equal(url.search,'');assert.equal(url.username,'');assert.ok(guide.steps.length);
  }
  assert.equal(help.troubleshooting.url,'https://bitplatform.vip/#diagnostico');
  assert.match(help.troubleshooting.steps.join(' '),/cabo de rede/);
  assert.equal(JSON.stringify(help).includes('synthetic-secret'),false);
  assert.equal(JSON.stringify(help).includes('web1.bitplayer'),false);
});

test('review dates cannot become future proof and callers cannot alter the reviewed source',()=>{
  assert.equal(getBitPlatformHelp({now:'not-a-date'}),null);
  assert.equal(getBitPlatformHelp({now:'2026-10-12T00:00:00Z'}),null);
  const first=getBitPlatformHelp({now});first.guides[0].url='https://outside.invalid/';
  first.guides[0].steps.push('synthetic untrusted text');first.troubleshooting.steps.length=0;
  const second=getBitPlatformHelp({now});assert.equal(second.guides[0].url,'https://bitplatform.vip/#samsung');
  assert.equal(JSON.stringify(second).includes('synthetic untrusted text'),false);assert.ok(second.troubleshooting.steps.length);
});

test('device matching returns fixed public links and ambiguous or unrecognized devices stay generic',()=>{
  for (const [input,id] of [['TV Samsung Q60','samsung'],['LG webOS','lg'],['Roku','roku'],['TV Box Android TV','tvbox'],
    ['celular Android','android'],['Fire Stick','fire'],['iPhone','apple'],['Windows PC','pc'],['Web Player','web'],['TV antiga','stb']])
    assert.equal(bitPlatformDeviceGuide(input)?.id,id);
  assert.equal(bitPlatformDeviceGuide('Samsung ou LG'),null);
  assert.equal(bitPlatformDeviceGuide('https://outside.invalid/?password=synthetic-secret'),null);
  assert.equal(bitPlatformDeviceGuide('aparelho desconhecido'),null);
  assert.match(bitPlatformSupportReference({category:'installation',device:'Samsung LG'}),/#conectar$/);
  assert.match(bitPlatformSupportReference({category:'installation',device:'LG'}),/#lg$/);
});

test('technical references are read only and financial states do not turn into help links',()=>{
  for (const category of ['buffering','audio_video','connection','login'])
    assert.match(bitPlatformSupportReference({category,device:'Samsung'}),/#diagnostico$/);
  for (const category of ['payment','renewal','CONFIRMED',null]) assert.equal(bitPlatformSupportReference({category}), '');
});
