// Repasse de carteira (só administrador).
//  GET  /api/repasse?cliente=NOME&fonte=crm|omie → prévia: cadastros do cliente, negócios/pedidos por vendedor hoje e vendedores
//  GET  /api/repasse                              → histórico dos repasses (das duas fontes)
//  POST /api/repasse                              → { fonte, cliente, vendedor_id, lead_ids?, trocar_lead?, motivo? }
// fonte crm: troca o responsável no CRM DataCrazy. fonte omie: grava o novo dono no painel (a Omie não é alterada).
import { protegida, json } from '../lib/resposta.js';
import { previa, repassar, historico } from '../lib/repasse.js';
import { previaOmie, repassarOmie } from '../lib/repasse_omie.js';
import { omieConfigurada } from '../lib/omie.js';

// Com PAINEL_FONTE=omie o painel é só da Omie: o repasse nunca escreve no CRM, mesmo se pedirem fonte=crm.
const ehOmie = (pedida) => omieConfigurada() && (process.env.PAINEL_FONTE === 'omie' || pedida === 'omie');

export const GET = protegida(async (u, request) => {
  const sp = new URL(request.url).searchParams;
  const cliente = sp.get('cliente');
  if (!cliente) return json({ repasses: await historico(u) });
  return json(ehOmie(sp.get('fonte')) ? await previaOmie(u, cliente) : await previa(u, cliente));
}, ['admin']);

export const POST = protegida(async (u, request) => {
  const dados = await request.json();
  return json(ehOmie(dados.fonte) ? await repassarOmie(u, dados) : await repassar(u, dados));
}, ['admin']);
