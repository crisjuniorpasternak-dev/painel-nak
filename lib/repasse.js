// Repasse de carteira: o administrador passa um cliente de um vendedor para outro.
//
// O painel não guarda um "dono" à parte: o vendedor de cada negócio é o responsável (atendente) no CRM DataCrazy.
// Por isso o repasse troca o responsável no próprio CRM (todos os negócios dos leads do cliente e, se pedido, o lead),
// e a sincronização seguinte já confirma a mudança. Nada é apagado. Cada repasse fica registrado na tabela repasses.
import { q } from './db.js';
import { garantirSchema } from './schema.js';
import { api as apiPadrao } from './datacrazy.js';
import { ErroUso } from './usuarios.js';

const chaveCliente = (c) => String(c || '').trim().toUpperCase();
const LIMITE_MS = () => Number(process.env.REPASSE_LIMITE_MS || 240000); // a função da Vercel pode rodar até 300 s

function exigeAdmin(ator) {
  if (!ator || ator.perfil !== 'admin') throw new ErroUso('Só administradores podem repassar clientes entre carteiras.', 403);
}

/** O que seria movido: leads com esse nome de cliente, negócios por vendedor hoje e os vendedores do CRM. */
export async function previa(ator, cliente) {
  exigeAdmin(ator);
  await garantirSchema();
  const chave = chaveCliente(cliente);
  if (!chave) throw new ErroUso('Informe o cliente.');
  if (chave === 'SEM NOME') throw new ErroUso('Clientes sem nome no CRM não podem ser repassados pelo painel: corrija o nome do lead no CRM primeiro.');
  const leads = await q(`
    SELECT n.lead_id AS id, max(l.nome) AS nome, max(l.empresa) AS empresa, max(l.documento) AS documento, max(l.cidade) AS cidade, max(l.uf) AS uf,
           max(l.telefone) AS telefone, count(n.id)::int AS negocios
    FROM vw_negocios n LEFT JOIN leads l ON l.id = n.lead_id
    WHERE upper(trim(n.cliente)) = $1 AND n.lead_id IS NOT NULL
    GROUP BY n.lead_id ORDER BY count(n.id) DESC`, [chave]);
  if (!leads.length) throw new ErroUso('Cliente não encontrado no banco do painel.', 404);
  const porVendedor = await q(`
    SELECT n.lead_id, n.vendedor_id, n.vendedor, count(*)::int AS negocios,
           coalesce(sum(n.total) FILTER (WHERE n.etapa = 'Faturado' AND n.status <> 'lost'), 0)::float8 AS faturado
    FROM vw_negocios n WHERE upper(trim(n.cliente)) = $1 AND n.lead_id IS NOT NULL
    GROUP BY n.lead_id, n.vendedor_id, n.vendedor`, [chave]);
  const vendedores = await q(`SELECT v.id, v.nome, v.email, count(n.id)::int AS negocios FROM vendedores v LEFT JOIN negocios n ON n.vendedor_id = v.id
                              GROUP BY v.id, v.nome, v.email ORDER BY v.nome`);
  return { cliente: chave, leads, por_vendedor: porVendedor, vendedores };
}

/** Resumo por vendedor dos leads escolhidos (para o registro e para a tela). */
function resumoVendedores(porVendedor, leadIds) {
  const m = new Map();
  for (const r of porVendedor) {
    if (!leadIds.includes(r.lead_id)) continue;
    const k = r.vendedor_id || '';
    const o = m.get(k) || { vendedor_id: r.vendedor_id || null, vendedor: r.vendedor, negocios: 0, faturado: 0 };
    o.negocios += r.negocios; o.faturado += Number(r.faturado) || 0;
    m.set(k, o);
  }
  return [...m.values()].sort((a, b) => b.negocios - a.negocios);
}

/**
 * Faz o repasse. dados: { cliente, vendedor_id, lead_ids?, trocar_lead? (padrão true), motivo? }.
 * Pode rodar de novo com os mesmos dados: negócios que já estão com o novo vendedor são pulados.
 */
export async function repassar(ator, dados, { api = apiPadrao, agora = () => Date.now() } = {}) {
  exigeAdmin(ator);
  const p = await previa(ator, dados.cliente);
  const paraId = String(dados.vendedor_id || '');
  const para = p.vendedores.find((v) => v.id === paraId);
  if (!para) throw new ErroUso('Escolha para qual vendedor o cliente vai.');
  const todos = p.leads.map((l) => l.id);
  const leadIds = Array.isArray(dados.lead_ids) && dados.lead_ids.length ? [...new Set(dados.lead_ids.map(String))] : todos;
  const estranho = leadIds.find((id) => !todos.includes(id));
  if (estranho) throw new ErroUso('Um dos leads escolhidos não pertence a esse cliente.');
  const trocarLead = dados.trocar_lead !== false;
  const motivo = String(dados.motivo || '').trim().slice(0, 500) || null;
  const de = resumoVendedores(p.por_vendedor, leadIds);
  const [{ user_id: paraUserId } = {}] = await q('SELECT user_id FROM vendedores WHERE id = $1', [paraId]);

  const [reg] = await q(`INSERT INTO repasses (por_email, por_nome, cliente, lead_ids, para_vendedor_id, para_vendedor, de_vendedores, trocar_lead, motivo)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [ator.email, ator.nome || null, p.cliente, leadIds, paraId, para.nome, JSON.stringify(de), trocarLead, motivo]);

  const inicio = agora();
  const alterados = [], erros = [];
  let jaEstavam = 0, leadsOk = 0, leadsErro = 0, interrompido = false;
  const nomeVend = new Map(p.vendedores.map((v) => [v.id, v.nome]));

  for (const leadId of leadIds) {
    // Lista atual do CRM (pega negócios criados depois da última sincronização) mais os que o banco conhece.
    const negs = new Map();
    try {
      for (const b of await api.negociosDoLead(leadId)) if (b && b.id) negs.set(b.id, { id: b.id, codigo: b.code ?? null, de: b.attendantId || null });
    } catch (e) {
      erros.push({ lead_id: leadId, erro: 'Não consegui ler os negócios do lead no CRM; usei a cópia do painel. ' + String(e.message || e).slice(0, 200) });
    }
    for (const n of await q('SELECT id, codigo, vendedor_id FROM negocios WHERE lead_id = $1', [leadId])) {
      if (!negs.has(n.id)) negs.set(n.id, { id: n.id, codigo: n.codigo, de: n.vendedor_id || null });
    }
    for (const n of negs.values()) {
      if (n.de === paraId) { jaEstavam += 1; continue; }
      if (agora() - inicio > LIMITE_MS()) { interrompido = true; break; }
      try {
        await api.trocarResponsavelNegocio(n.id, paraId);
        alterados.push({ ...n, de_nome: nomeVend.get(n.de) || null });
      } catch (e) {
        erros.push({ negocio_id: n.id, codigo: n.codigo, erro: String(e.message || e).slice(0, 300) });
      }
    }
    if (interrompido) break;
    if (trocarLead) {
      try {
        const r = await api.trocarResponsavelLead(leadId, paraId);
        const lead = r && r.data && !Array.isArray(r.data) ? r.data : r;
        const at = lead && lead.attendant;
        if (at && at.id !== paraId && (!paraUserId || at.userId !== paraUserId)) throw new Error('o CRM respondeu, mas o lead continuou com outro responsável.');
        leadsOk += 1;
      } catch (e) {
        leadsErro += 1;
        erros.push({ lead_id: leadId, erro: 'Responsável do lead: ' + String(e.message || e).slice(0, 300) });
      }
    }
  }

  // O painel já mostra o novo vendedor sem esperar a próxima sincronização.
  if (alterados.length) await q('UPDATE negocios SET vendedor_id = $1 WHERE id = ANY($2::text[])', [paraId, alterados.map((n) => n.id)]);

  const falhasNeg = erros.filter((e) => e.negocio_id).length;
  const situacao = interrompido || erros.length ? (alterados.length || leadsOk ? 'parcial' : 'erro') : 'ok';
  if (interrompido) erros.push({ erro: 'Tempo esgotado antes de terminar. Repita o repasse para concluir: o que já foi movido é pulado.' });
  await q(`UPDATE repasses SET fim = now(), situacao = $2, negocios_ok = $3, negocios_erro = $4, leads_ok = $5, leads_erro = $6, detalhes = $7 WHERE id = $1`,
    [reg.id, situacao, alterados.length, falhasNeg, leadsOk, leadsErro, JSON.stringify({ alterados, erros, ja_estavam: jaEstavam })]);

  return { id: Number(reg.id), situacao, cliente: p.cliente, para: para.nome, negocios_ok: alterados.length, negocios_erro: falhasNeg,
    ja_estavam: jaEstavam, leads_ok: leadsOk, leads_erro: leadsErro, erros, de };
}

/** Últimos repasses, do mais recente para o mais antigo. */
export async function historico(ator, limite = 100) {
  exigeAdmin(ator);
  await garantirSchema();
  const rows = await q(`SELECT id, fonte, em, fim, situacao, por_email, por_nome, cliente, lead_ids, para_vendedor, de_vendedores, trocar_lead, motivo,
                               negocios_ok, negocios_erro, leads_ok, leads_erro, detalhes->'erros' AS erros
                        FROM repasses ORDER BY em DESC LIMIT $1`, [Math.min(500, Number(limite) || 100)]);
  return rows.map((r) => ({ ...r, id: Number(r.id), erros: (r.erros || []).slice(0, 5) }));
}
