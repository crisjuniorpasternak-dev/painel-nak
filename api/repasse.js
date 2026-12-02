// Repasse de carteira (só administrador).
//  GET  /api/repasse?cliente=NOME  → prévia: leads do cliente, negócios por vendedor hoje e vendedores do CRM
//  GET  /api/repasse               → histórico dos repasses
//  POST /api/repasse               → { cliente, vendedor_id, lead_ids?, trocar_lead?, motivo? } troca o responsável no CRM
import { protegida, json } from '../lib/resposta.js';
import { previa, repassar, historico } from '../lib/repasse.js';

export const GET = protegida(async (u, request) => {
  const cliente = new URL(request.url).searchParams.get('cliente');
  return json(cliente ? await previa(u, cliente) : { repasses: await historico(u) });
}, ['admin']);

export const POST = protegida(async (u, request) => json(await repassar(u, await request.json())), ['admin']);
