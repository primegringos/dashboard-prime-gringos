// Conector Prime Gringos: busca no Mercado Pago a taxa REAL de cada venda
// e entrega para o DASHBOARD da Shopify.
//
// Configuração (Projeto → Configurações do projeto → Propriedades do script):
//   MP_TOKEN        = Access Token de PRODUÇÃO do Mercado Pago (APP_USR-...)
//   SHOPIFY_SECRET  = Chave secreta (client secret) do app DASHBOARD na Shopify
//   CORREIOS_USUARIO = usuário do Meu Correios (CNPJ)
//   CORREIOS_CODIGO  = código de acesso às APIs dos Correios (CWS)
//   CORREIOS_CARTAO  = número do cartão de postagem
//   CORREIOS_CEP     = CEP de origem (de onde você posta)
// Ninguém além de você vê esses valores.

const LOJA = 'https://93hecb-x2.myshopify.com';
const CLIENT_ID = '2c938254915d7ab5ac0d912c6ba8b5cb';

function doGet(e) {
  try {
    verificarSessao(e.parameter.t);
    if (e.parameter.acao === 'frete') return saida({ok: true, fretes: fretesCorreios(JSON.parse(e.parameter.lista || '[]'))});
    const ini = e.parameter.ini, fim = e.parameter.fim;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ini || '') || !/^\d{4}-\d{2}-\d{2}$/.test(fim || '')) throw new Error('período inválido');
    return saida({ok: true, pagamentos: pagamentosMP(ini, fim)});
  } catch (err) {
    return saida({ok: false, erro: String(err && err.message || err)});
  }
}

function saida(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function b64(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Utilities.newBlob(Utilities.base64Decode(s)).getDataAsString();
}

// Só aceita pedidos vindos do DASHBOARD aberto dentro da sua loja Shopify
function verificarSessao(t) {
  const segredo = String(PropertiesService.getScriptProperties().getProperty('SHOPIFY_SECRET') || '').trim();
  if (!segredo) throw new Error('SHOPIFY_SECRET não configurado');
  const partes = String(t || '').split('.');
  if (partes.length !== 3) throw new Error('sessão ausente');
  const assinatura = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(partes[0] + '.' + partes[1], segredo)).replace(/=+$/, '');
  if (assinatura !== partes[2]) throw new Error('sessão inválida (confira a SHOPIFY_SECRET: ' + segredo.length + ' caracteres)');
  const p = JSON.parse(b64(partes[1]));
  const agora = Date.now() / 1000;
  if (p.aud !== CLIENT_ID || p.dest !== LOJA || p.exp < agora - 30 || p.nbf > agora + 30) throw new Error('sessão expirada');
}

function pagamentosMP(ini, fim) {
  const token = String(PropertiesService.getScriptProperties().getProperty('MP_TOKEN') || '').trim();
  if (!token) throw new Error('MP_TOKEN não configurado');
  const out = [];
  for (let offset = 0; offset < 2000; offset += 100) {
    const url = 'https://api.mercadopago.com/v1/payments/search?sort=date_created&criteria=desc&range=date_created'
      + '&begin_date=' + encodeURIComponent(ini + 'T00:00:00.000-03:00')
      + '&end_date=' + encodeURIComponent(fim + 'T23:59:59.999-03:00')
      + '&limit=100&offset=' + offset;
    const r = UrlFetchApp.fetch(url, {headers: {Authorization: 'Bearer ' + token}, muteHttpExceptions: true});
    if (r.getResponseCode() !== 200) throw new Error('Mercado Pago respondeu ' + r.getResponseCode());
    const j = JSON.parse(r.getContentText());
    for (const p of (j.results || [])) {
      const taxa = (p.fee_details || []).filter((f) => f.fee_payer !== 'payer').reduce((a, f) => a + Number(f.amount || 0), 0);
      out.push({
        id: p.id, status: p.status, data: p.date_created, aprovado: p.date_approved,
        valor: p.transaction_amount, reembolsado: p.transaction_amount_refunded || 0,
        taxa: Math.round(taxa * 100) / 100,
        liquido: p.transaction_details ? p.transaction_details.net_received_amount : null,
        tipo: p.payment_type_id, metodo: p.payment_method_id, parcelas: p.installments,
        ref: p.external_reference || '', descricao: p.description || ''
      });
    }
    if (!j.results || j.results.length < 100) break;
  }
  return out;
}

// ---------- Correios: preço real do contrato (API Preço) ----------
function propC(k) { return String(PropertiesService.getScriptProperties().getProperty(k) || '').trim(); }

function tokenCorreios() {
  const cache = CacheService.getScriptCache();
  const c = cache.get('tk_correios');
  if (c) return c;
  const usuario = propC('CORREIOS_USUARIO'), codigo = propC('CORREIOS_CODIGO'), cartao = propC('CORREIOS_CARTAO');
  if (!usuario || !codigo || !cartao) throw new Error('dados dos Correios não configurados');
  const r = UrlFetchApp.fetch('https://api.correios.com.br/token/v1/autentica/cartaopostagem', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: {Authorization: 'Basic ' + Utilities.base64Encode(usuario + ':' + codigo)},
    payload: JSON.stringify({numero: cartao})
  });
  if (r.getResponseCode() !== 201 && r.getResponseCode() !== 200) throw new Error('Correios (token) respondeu ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 150));
  const tk = JSON.parse(r.getContentText()).token;
  cache.put('tk_correios', tk, 3000);
  return tk;
}

// lista: [{p:'#1003', s:'03220', cep:'15440216', g:150, c:16, l:11, a:6}]
function fretesCorreios(lista) {
  const props = PropertiesService.getScriptProperties();
  const origem = propC('CORREIOS_CEP').replace(/\D/g, '');
  const out = {};
  let tk = null;
  for (const x of lista.slice(0, 200)) {
    const chave = 'frete_' + x.p + '_' + x.s + '_' + x.g;
    const salvo = props.getProperty(chave);
    if (salvo) { out[x.p] = Number(salvo); continue; }
    if (!tk) tk = tokenCorreios();
    const q = 'cepOrigem=' + origem + '&cepDestino=' + String(x.cep).replace(/\D/g, '') + '&psObjeto=' + Math.max(1, Math.round(x.g))
      + '&tpObjeto=2&comprimento=' + Math.max(16, Math.round(x.c)) + '&largura=' + Math.max(11, Math.round(x.l)) + '&altura=' + Math.max(2, Math.round(x.a));
    const r = UrlFetchApp.fetch('https://api.correios.com.br/preco/v1/nacional/' + x.s + '?' + q, {headers: {Authorization: 'Bearer ' + tk}, muteHttpExceptions: true});
    if (r.getResponseCode() !== 200) throw new Error('Correios (preço) respondeu ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 150));
    const v = Number(String(JSON.parse(r.getContentText()).pcFinal).replace(/\./g, '').replace(',', '.'));
    if (isFinite(v)) { out[x.p] = v; props.setProperty(chave, String(v)); }
  }
  return out;
}

// Rode esta função no editor (Executar) para testar a conexão com os Correios
function testarCorreios() {
  Logger.log(JSON.stringify(fretesCorreios([{p: 'teste', s: '03220', cep: '15440216', g: 150, c: 16, l: 11, a: 6}])));
}

// ---------- Tabela de frete do site pelo contrato (rode no editor: Executar → tabelaFrete) ----------
function tabelaFrete() {
  const origem = propC('CORREIOS_CEP').replace(/\D/g, '');
  const tk = tokenCorreios();
  const ceps = {
    SP: ['01001000', '11010000', '13010000', '14010000', '15440216', '16010000', '17010000', '19010000', '18010000', '12010000'],
    RJ: ['20040002', '28010000', '27213000'], MG: ['30130010', '38400000', '39400001', '36010000', '35010000'],
    ES: ['29010000', '29900000'], PR: ['80010000', '85010000', '87010000'], SC: ['88010000', '89801000'],
    RS: ['90010000', '97010000', '99010000'], DF: ['70040010'], GO: ['74003010', '75900000'], MT: ['78005000', '78700000'], MS: ['79002000', '79800000'],
    BA: ['40020000', '45000000', '47800000'], PE: ['50010000', '56300000'], CE: ['60010000', '63000000'], MA: ['65010000', '65900000'],
    PI: ['64000000', '64600000'], RN: ['59010000', '59600000'], PB: ['58010000', '58700000'], AL: ['57020000', '57300000'], SE: ['49010000', '49500000'],
    AM: ['69005000', '69460000'], PA: ['66010000', '68000000', '68500000'], AC: ['69900000', '69980000'], RO: ['76801000', '76960000'],
    RR: ['69301000'], AP: ['68900000'], TO: ['77001000', '77800000']
  };
  const faixas = [[1000, 20, 15, 10], [2000, 25, 20, 15], [5000, 35, 30, 25], [11000, 50, 40, 30], [30000, 70, 50, 50]];
  const servs = {SEDEX: '03220', PAC: '03298'};
  const pedidos = [], chaves = [];
  for (const uf in ceps) for (const cep of ceps[uf]) for (const f of faixas) for (const s in servs) {
    pedidos.push({url: 'https://api.correios.com.br/preco/v1/nacional/' + servs[s] + '?cepOrigem=' + origem + '&cepDestino=' + cep + '&psObjeto=' + f[0] + '&tpObjeto=2&comprimento=' + f[1] + '&largura=' + f[2] + '&altura=' + f[3], headers: {Authorization: 'Bearer ' + tk}, muteHttpExceptions: true});
    chaves.push([uf, f[0], s]);
  }
  const res = {}, erros = [];
  for (let i = 0; i < pedidos.length; i += 50) {
    const rs = UrlFetchApp.fetchAll(pedidos.slice(i, i + 50));
    rs.forEach((r, k) => {
      const [uf, g, s] = chaves[i + k];
      if (r.getResponseCode() !== 200) { erros.push(uf + ' ' + g + ' ' + s + ': ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 80)); return; }
      const v = Number(String(JSON.parse(r.getContentText()).pcFinal).replace(/\./g, '').replace(',', '.'));
      const key = uf + '|' + g + '|' + s;
      res[key] = Math.max(res[key] || 0, v);
    });
  }
  PropertiesService.getScriptProperties().setProperty('tabela_frete', JSON.stringify(res));
  Logger.log('ERROS: ' + erros.slice(0, 10).join(' ; '));
  Logger.log(JSON.stringify(res));
}
