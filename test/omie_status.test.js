import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bancoEmMemoria } from './simulado.js';
import { aplicarSchema } from '../lib/schema.js';
import { sincronizarOmie } from '../lib/sync_omie.js';
import { q } from '../lib/db.js';
import { montarDadosOmie } from '../lib/dados_omie.js';

process.env.OMIE_APP_KEY = 'chave-teste';
process.env.OMIE_APP_SECRET = 'segredo-teste';

const ord = (br) => (br || '00/00/0000').split('/').reverse().join('');

/** Omie falsa que só entende os filtros de data que a API real documenta. */
function omieFetch(dados, chamadas) {
  return async (url, opt) => {
    const b = JSON.parse(opt.body), p = b.param[0];
    chamadas.push({ call: b.call, ...p });
    const pag = (lista, chave) => (lista.length
      ? Response.json({ pagina: 1, total_de_paginas: 1, registros: lista.length, total_de_registros: lista.length, [chave]: lista })
      : Response.json({ faultstring: 'ERROR: Não existem registros para a página [1]!', faultcode: 'SOAP-ENV:Client-5113' }, { status: 500 }));
    if (b.call === 'ListarVendedores') return pag(dados.vend, 'cadastro');
    if (b.call === 'ListarClientes') return pag(p.filtrar_por_data_de ? [] : dados.cli, 'clientes_cadastro');
    if (b.call !== 'ListarPedidos') return Response.json({ faultstring: 'método desconhecido' }, { status: 500 });
    let l = dados.pedidos;
    const entre = (campo, de) => l.filter((x) => campo(x) && ord(campo(x)) >= ord(de));
    if (p.filtrar_por_data_de) l = l.filter((x) => ord(x.infoCadastro.dAlt) >= ord(p.filtrar_por_data_de) || ord(x.infoCadastro.dInc) >= ord(p.filtrar_por_data_de));
    if (p.data_faturamento_de) l = entre((x) => x.infoCadastro.dFat, p.data_faturamento_de);
    if (p.data_cancelamento_de) l = entre((x) => x.infoCadastro.dCanc, p.data_cancelamento_de);
    return pag(l, 'pedido_venda_produto');
  };
}

const pedido = (codigo, etapa, info) => ({
  cabecalho: { codigo_pedido: codigo, numero_pedido: String(codigo), codigo_cliente: 7000, etapa, quantidade_itens: 0 },
  det: [], total_pedido: { valor_total_pedido: 100 }, informacoes_adicionais: {},
  infoCadastro: { faturado: 'N', cancelado: 'N', dInc: '05/11/2026', hInc: '09:00:00', dAlt: '05/11/2026', hAlt: '09:00:00', ...info },
});

test('incremental pega pedido faturado ou cancelado mesmo sem mudar a data de alteração', async () => {
  await bancoEmMemoria();
  await aplicarSchema();
  const dados = {
    vend: [{ codigo: 1, nome: 'Vendedor', email: 'v@x.test', inativo: 'N' }],
    cli: [{ codigo_cliente_omie: 7000, razao_social: 'Cliente Teste' }],
    pedidos: [pedido(1, '10'), pedido(2, '20'), pedido(3, '10')],
  };
  const chamadas = [];
  globalThis.fetch = omieFetch(dados, chamadas);

  assert.equal((await sincronizarOmie('completa', { agora: new Date('2026-11-06T10:00:00Z') })).ok, true);
  const etapas = async () => Object.fromEntries((await q('SELECT codigo_pedido, etapa, faturado, cancelado FROM omie_pedidos ORDER BY 1'))
    .map((r) => [Number(r.codigo_pedido), r.cancelado ? 'cancelado' : r.faturado ? 'faturado' : r.etapa]));
  assert.deepEqual(await etapas(), { 1: '10', 2: '20', 3: '10' });

  // Na Omie: o 1 foi faturado e o 2 cancelado semanas depois, sem a data de alteração mudar. O 3 segue em aberto.
  dados.pedidos[0] = pedido(1, '60', { faturado: 'S', dFat: '28/11/2026', hFat: '15:00:00' });
  dados.pedidos[1] = pedido(2, '20', { cancelado: 'S', dCanc: '29/11/2026' });

  // Datas das sincronizações: carga completa em 06/11 e uma incremental ok em 01/12.
  await q("UPDATE sincronizacoes SET inicio = '2026-11-06T10:00:00Z'");
  await q("INSERT INTO sincronizacoes (tipo, inicio, fim, ok) VALUES ('omie-incremental', '2026-12-01T10:00:00Z', '2026-12-01T10:01:00Z', true)");
  chamadas.length = 0;
  const r = await sincronizarOmie('incremental', { agora: new Date('2026-12-02T10:00:00Z') });
  assert.equal(r.ok, true, r.erro);
  assert.deepEqual(await etapas(), { 1: 'faturado', 2: 'cancelado', 3: '10' });
  const ped = chamadas.filter((c) => c.call === 'ListarPedidos');
  assert.ok(ped.some((c) => c.filtrar_por_data_de), 'continua buscando incluídos/alterados');
  assert.ok(ped.some((c) => c.data_faturamento_de), 'busca faturados');
  assert.ok(ped.some((c) => c.data_cancelamento_de), 'busca cancelados');
  // primeira vez com a regra: faturados/cancelados desde a primeira carga (06/11, menos um dia de folga)
  assert.equal(ped.find((c) => c.data_faturamento_de).data_faturamento_de, '05/11/2026');

  assert.equal(ped.find((c) => c.filtrar_por_data_de).filtrar_por_data_de, '29/11/2026', 'alterados: só a janela normal');

  // nas próximas, faturados/cancelados também só na janela normal (desde a última sincronização ok, mín. 3 dias)
  await q("UPDATE sincronizacoes SET inicio = '2026-12-02T10:00:00Z' WHERE inicio > '2026-12-01T12:00:00Z'");
  chamadas.length = 0;
  assert.equal((await sincronizarOmie('incremental', { agora: new Date('2026-12-03T10:00:00Z') })).ok, true);
  assert.equal(chamadas.find((c) => c.data_faturamento_de).data_faturamento_de, '30/11/2026');
});

test('pedido encerrado na Omie (sem faturar) não conta como em aberto', async () => {
  await bancoEmMemoria();
  await aplicarSchema();
  process.env.SINCRONIZAR_DESDE = '2024-01-01T00:00:00Z';
  const enc = pedido(10, '10'); enc.cabecalho.encerrado = 'S';
  const fat = pedido(11, '60', { faturado: 'S', dFat: '06/11/2026' }); fat.cabecalho.encerrado = 'S';
  const dados = { vend: [], cli: [{ codigo_cliente_omie: 7000, razao_social: 'Cliente Teste' }], pedidos: [enc, fat, pedido(12, '20')] };
  globalThis.fetch = omieFetch(dados, []);
  assert.equal((await sincronizarOmie('completa', { agora: new Date('2026-11-06T10:00:00Z') })).ok, true);
  const d = await montarDadosOmie();
  const por = Object.fromEntries(d.negocios.map((r) => [r.negocio, [r.etapa, r.status]]));
  assert.deepEqual(por, { 10: ['Encerrado', 'lost'], 11: ['Faturado', 'won'], 12: ['Separação de Estoque', 'in_process'] });
});
