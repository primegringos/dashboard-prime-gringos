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
