// Reviewed public reference only. No provider session, customer input or network.
export const BITPLATFORM_HELP_VERIFIED_AT = '2026-12-26T13:03:12.768Z';
export const BITPLATFORM_HELP_ORIGIN = 'https://bitplatform.vip/';

const guides = [
  {id:'samsung',device:'Samsung',title:'Instalar na TV Samsung',apps:['SmartOne','IPTV Smarters Player','SS IPTV'],steps:[
    'Abra o Smart Hub e procure o aplicativo na loja da TV.',
    'Confira a compatibilidade com o modelo e a região antes de instalar.',
    'Abra o guia do player e use os dados da sua própria área Meu acesso.']},
  {id:'lg',device:'LG',title:'Instalar na TV LG',apps:['SmartOne','Smarters Pro Original','SS IPTV'],steps:[
    'Abra Apps ou LG Content Store e pesquise o player.',
    'Confira se a versão está disponível para o webOS da sua TV.',
    'Siga o cadastro de acesso descrito no guia do aplicativo.']},
  {id:'roku',device:'Roku',title:'Instalar no Roku',apps:['IBO Player Pro','Smart IPTV Player'],steps:[
    'Procure um player compatível na loja do Roku e confira seu desenvolvedor.',
    'Se o player usar MAC e Device Key, siga o portal indicado pelo próprio aplicativo.',
    'A presença no catálogo não garante disponibilidade na sua região.']},
  {id:'android',device:'Android',title:'Instalar no celular Android',apps:['BIT Player','IPTV Smarters Pro','Televizo'],steps:[
    'Procure o aplicativo compatível na loja do aparelho.',
    'Escolha o cadastro Xtream ou M3U conforme o player.',
    'Use os dados de Meu acesso apenas no aplicativo conferido.']},
  {id:'tvbox',device:'TV Box / Android TV',title:'Instalar na TV Box ou Android TV',apps:['BIT Player','TiviMate','IPTV Smarters Pro'],steps:[
    'Confira se o aplicativo foi feito para Android TV e controle remoto.',
    'Instale a versão compatível oferecida pela loja do aparelho.',
    'Cadastre o acesso no formato aceito pelo player.']},
  {id:'fire',device:'Fire Stick',title:'Instalar no Fire TV ou Fire Stick',apps:['BIT Player','TiviMate','IPTV Smarters Pro'],steps:[
    'Procure primeiro o player compatível na loja da Amazon.',
    'Confira a origem e a compatibilidade da versão antes de instalar.',
    'Depois de abrir, siga o modo de acesso descrito para o player.']},
  {id:'apple',device:'iPhone / iPad',title:'Guia para iPhone e iPad',apps:[],steps:[
    'Consulte no BIT Apps as opções para iPhone e iPad.',
    'Confira a disponibilidade e o desenvolvedor na loja do seu aparelho.',
    'Use os dados de Meu acesso no formato solicitado pelo aplicativo.']},
  {id:'pc',device:'Computador',title:'Assistir no computador',apps:['IPTV Smarters Pro','VLC','Kodi'],steps:[
    'Escolha um player adequado ao Windows ou macOS.',
    'Confira se ele aceita login Xtream ou uma lista M3U.',
    'No VLC, o cadastro de uma lista é feito como fluxo de rede.']},
  {id:'web',device:'Web Player',title:'Guia de Web Player',apps:[],steps:[
    'Consulte as instruções de Web Player para o seu acesso.',
    'Confirme com a equipe o endereço e a conexão apropriados antes de informar credenciais.',
    'O guia não comprova a validade da assinatura nem define o endereço do cliente.']},
  {id:'stb',device:'TV antiga (DNS)',title:'Ajuda para TVs antigas',apps:[],steps:[
    'Consulte a orientação específica para o modelo da sua TV.',
    'Peça à equipe os dados atuais e o procedimento adequado ao aparelho.',
    'O catálogo público não fornece o DNS individual do cliente.']}
];

const diagnostic = {title:'Meu app não funciona',url:`${BITPLATFORM_HELP_ORIGIN}#diagnostico`,steps:[
  'Confira se o problema aparece em um único conteúdo ou em vários.',
  'Se possível, compare a reprodução por cabo de rede em vez de Wi-Fi.',
  'Reinicie o aparelho e o roteador, aguardando a conexão voltar.',
  'Compare outro canal e, se disponível, outro player compatível.',
  'Se o aplicativo oferecer escolha de formato, consulte o guia para comparar TS e HLS.',
  'Se continuar, informe à equipe o aparelho, aplicativo e o que já foi testado.'
]};

export function getBitPlatformHelp({now = new Date()} = {}) {
  const observed = new Date(now);
  if (!Number.isFinite(observed.getTime()) || observed < new Date(BITPLATFORM_HELP_VERIFIED_AT)) return null;
  return {provider:'BIT Apps',sourceUrl:BITPLATFORM_HELP_ORIGIN,verifiedAt:BITPLATFORM_HELP_VERIFIED_AT,
    guides:guides.map(guide=>({...guide,url:`${BITPLATFORM_HELP_ORIGIN}#${guide.id}`,apps:[...guide.apps],steps:[...guide.steps]})),
    troubleshooting:{...diagnostic,steps:[...diagnostic.steps]},
    note:'Orientações de apoio do BIT Apps. Confira no guia original a disponibilidade para seu aparelho. A licença do aplicativo pode ser separada da assinatura do serviço.'};
}

export function bitPlatformDeviceGuide(device) {
  const text = String(device || '').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
  const ids = new Set();
  if (/\bsamsung\b/.test(text)) ids.add('samsung');
  if (/\blg\b/.test(text)) ids.add('lg');
  if (/\broku\b/.test(text)) ids.add('roku');
  if (/\b(?:fire\s*(?:stick|tv)|amazon)\b/.test(text)) ids.add('fire');
  if (/\b(?:tv\s*box|android\s*tv|google\s*tv)\b/.test(text)) ids.add('tvbox');
  else if (/\bandroid\b/.test(text)) ids.add('android');
  if (/\b(?:iphone|ipad|ios)\b/.test(text)) ids.add('apple');
  if (/\b(?:computador|windows|macos|mac|pc)\b/.test(text)) ids.add('pc');
  if (/\b(?:web\s*player|navegador)\b/.test(text)) ids.add('web');
  if (/\b(?:tv\s*antiga|stb)\b/.test(text)) ids.add('stb');
  if (ids.size !== 1) return null;
  const guide=guides.find(item=>item.id===[...ids][0]);
  return guide ? {id:guide.id,device:guide.device,url:`${BITPLATFORM_HELP_ORIGIN}#${guide.id}`} : null;
}

export function bitPlatformSupportReference({category,device} = {}) {
  if (category === 'installation') {
    const guide=bitPlatformDeviceGuide(device);
    return `Guia de instalação${guide ? ` para ${guide.device}` : ''} — BIT Apps:\n${guide?.url || `${BITPLATFORM_HELP_ORIGIN}#conectar`}`;
  }
  if (['buffering','audio_video','connection','login'].includes(category))
    return `Diagnóstico passo a passo — BIT Apps:\n${diagnostic.url}`;
  return '';
}
