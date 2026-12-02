// Repasse de carteira na fonte Omie (painel paralelo).
//
// Na Omie o vendedor fica gravado em cada pedido (codVend) e pedido faturado não pode ser alterado. Por isso o repasse
// não mexe na Omie: grava no banco do painel que o cliente agora é do novo vendedor (tabela omie_carteira). Daí em diante
// todos os pedidos desse cliente, antigos (inclusive faturados) e novos, contam para ele em todas as telas e no login
// do vendedor. Cada repasse fica registrado na tabela repasses (fonte = 'omie').
import { q } from './db.js';
import { garantirSchema } from './schema.js';
import { ErroUso } from './usuarios.js';
import { CLIENTE_SQL } from './dados_omie.js';

const FATURADO_SQL = `(NOT p.cancelado AND NOT p.devolvido AND (p.faturado OR p.etapa IN ('60', '70', '80')))`;
const chaveCliente = (c) => String(c || '').trim().toUpperCase();

function exigeAdmin(ator) {
  if (!ator || ator.perfil !== 'admin') throw new ErroUso('Só administradores podem repassar clientes entre carteiras.', 403);
}

/** Clientes da Omie com esse nome, pedidos por vendedor hoje e os vendedores da Omie. */
export async function previaOmie(ator, cliente) {
  exigeAdmin(ator);
  await garantirSchema();
  const chave = chaveCliente(cliente);
  if (!chave) throw new ErroUso('Informe o cliente.');
  const leads = await q(`
    SELECT p.codigo_cliente::text AS id, max(c.razao_social) AS nome, max(c.nome_fantasia) AS empresa, max(c.documento) AS documento,
           max(c.cidade) AS cidade, max(c.uf) AS uf, max(c.telefone) AS telefone, count(*)::int AS negocios
    FROM omie_pedidos p LEFT JOIN omie_clientes c ON c.codigo = p.codigo_cliente
    WHERE ${CLIENTE_SQL} = $1 AND p.codigo_cliente IS NOT NULL
    GROUP BY p.codigo_cliente ORDER BY count(*) DESC`, [chave]);
  if (!leads.length) throw new ErroUso('Cliente não encontrado nos pedidos da Omie.', 404);
  const porVendedor = await q(`
    SELECT p.codigo_cliente::text AS lead_id, coalesce(k.codigo_vendedor, p.codigo_vendedor)::text AS vendedor_id, coalesce(v.nome, 'Sem vendedor') AS vendedor,
           count(*)::int AS negocios, coalesce(sum(p.total) FILTER (WHERE ${FATURADO_SQL}), 0)::float8 AS faturado
    FROM omie_pedidos p LEFT JOIN omie_clientes c ON c.codigo = p.codigo_cliente
    LEFT JOIN omie_carteira k ON k.codigo_cliente = p.codigo_cliente LEFT JOIN omie_vendedores v ON v.codigo = coalesce(k.codigo_vendedor, p.codigo_vendedor)
    WHERE ${CLIENTE_SQL} = $1 AND p.codigo_cliente IS NOT NULL
    GROUP BY 1, 2, 3`, [chave]);
  // Usuários técnicos da Omie (ex.: "Enviado via API", dono dos pedidos criados pela integração) não recebem carteira.
  const ignorar = (process.env.OMIE_VENDEDORES_IGNORADOS || 'Enviado via API').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const vendedores = await q(`SELECT codigo::text AS id, nome, email FROM omie_vendedores
                              WHERE nome IS NOT NULL AND NOT coalesce(inativo, false) AND NOT (lower(trim(nome)) = ANY($1::text[])) ORDER BY nome`, [ignorar]);
  return { fonte: 'omie', cliente: chave, leads, por_vendedor: porVendedor, vendedores };
}

/** dados: { cliente, vendedor_id (código do vendedor na Omie), lead_ids? (códigos de cliente da Omie), motivo? } */
export async function repassarOmie(ator, dados) {
  exigeAdmin(ator);
  const p = await previaOmie(ator, dados.cliente);
  const paraId = String(dados.vendedor_id || '');
  const para = p.vendedores.find((v) => v.id === paraId);
  if (!para) throw new ErroUso('Escolha para qual vendedor o cliente vai.');
  const todos = p.leads.map((l) => l.id);
  const ids = Array.isArray(dados.lead_ids) && dados.lead_ids.length ? [...new Set(dados.lead_ids.map(String))] : todos;
  if (ids.some((id) => !todos.includes(id))) throw new ErroUso('Um dos cadastros escolhidos não pertence a esse cliente.');
  const motivo = String(dados.motivo || '').trim().slice(0, 500) || null;

  const escolhidos = p.por_vendedor.filter((r) => ids.includes(r.lead_id));
  const m = new Map();
  for (const r of escolhidos) {
    const o = m.get(r.vendedor_id || '') || { vendedor_id: r.vendedor_id, vendedor: r.vendedor, negocios: 0, faturado: 0 };
    o.negocios += r.negocios; o.faturado += r.faturado; m.set(r.vendedor_id || '', o);
  }
  const de = [...m.values()].sort((a, b) => b.negocios - a.negocios);
  const jaEstavam = escolhidos.filter((r) => r.vendedor_id === paraId).reduce((s, r) => s + r.negocios, 0);
  const movidos = escolhidos.reduce((s, r) => s + r.negocios, 0) - jaEstavam;
  const anteriores = await q('SELECT codigo_cliente::text AS codigo_cliente, codigo_vendedor::text AS codigo_vendedor FROM omie_carteira WHERE codigo_cliente = ANY($1::bigint[])', [ids]);

  const [reg] = await q(`INSERT INTO repasses (fonte, situacao, fim, por_email, por_nome, cliente, lead_ids, para_vendedor_id, para_vendedor, de_vendedores, trocar_lead, motivo, negocios_ok, detalhes)
                         VALUES ('omie', 'ok', now(), $1, $2, $3, $4, $5, $6, $7, false, $8, $9, $10) RETURNING id`,
    [ator.email, ator.nome || null, p.cliente, ids, paraId, para.nome, JSON.stringify(de), motivo, movidos,
      JSON.stringify({ ja_estavam: jaEstavam, carteira_anterior: anteriores, erros: [] })]);
  await q(`INSERT INTO omie_carteira (codigo_cliente, codigo_vendedor, desde, repasse_id) SELECT unnest($1::bigint[]), $2::bigint, now(), $3
           ON CONFLICT (codigo_cliente) DO UPDATE SET codigo_vendedor = excluded.codigo_vendedor, desde = excluded.desde, repasse_id = excluded.repasse_id`,
    [ids, paraId, reg.id]);

  return { fonte: 'omie', id: Number(reg.id), situacao: 'ok', cliente: p.cliente, para: para.nome, negocios_ok: movidos, negocios_erro: 0,
    ja_estavam: jaEstavam, leads_ok: 0, leads_erro: 0, erros: [], de };
}
