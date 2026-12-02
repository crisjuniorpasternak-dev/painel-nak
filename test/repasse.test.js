import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { bancoEmMemoria, crmFalso, apiFalsa } from './simulado.js';
import { aplicarSchema } from '../lib/schema.js';
import { sincronizar } from '../lib/sync.js';
import { montarDados } from '../lib/dados.js';
import { q } from '../lib/db.js';
import { criarCookie } from '../lib/sessao.js';
import { criar, autenticar, ADMIN_EMERGENCIA } from '../lib/usuarios.js';
import { previa, repassar, historico } from '../lib/repasse.js';
import { GET as getRepasse, POST as postRepasse } from '../api/repasse.js';

process.env.SESSAO_SEGREDO = 'um-segredo-de-teste-bem-longo';
process.env.PAINEL_SENHA = 'nak2026';
process.env.DATACRAZY_TOKEN = 'token-teste';
process.env.SINCRONIZAR_DESDE = '2025-01-01T00:00:00Z';

const linhas = JSON.parse(fs.readFileSync(new URL('./amostra_negocios.json', import.meta.url)));
const comCookie = async (u, init = {}) => new Request('https://x/api/repasse' + (init.qs || ''), { ...init, headers: { ...(init.headers || {}), cookie: (await criarCookie(u.id, u.sessao_versao)).split(';')[0] } });

test('repasse de carteira: troca o responsável no CRM, registra e resiste à sincronização', async () => {
  await bancoEmMemoria();
  await aplicarSchema();
  const crm = crmFalso(linhas);
  const chamadas = apiFalsa(crm);
  assert.equal((await sincronizar('completa', { agora: new Date('2026-11-12T20:00:00Z') })).ok, true);

  // um cliente com negócios de mais de um vendedor, se houver; senão o maior
  const porCli = new Map();
  for (const l of linhas) (porCli.get(l.cliente) || porCli.set(l.cliente, new Set()).get(l.cliente)).add(l.vendedor);
  const nomeCli = [...porCli.entries()].sort((a, b) => b[1].size - a[1].size)[0][0];
  const lead = crm.leads.find((l) => l.name === nomeCli);
  const negsLead = crm.negocios.filter((b) => b.leadId === lead.id);
  const destino = crm.vendedores.find((v) => !negsLead.every((b) => b.attendantId === v.id) && v.id !== negsLead[0].attendantId) || crm.vendedores[0];

  // só administrador
  const sup = await criar(ADMIN_EMERGENCIA, { nome: 'Sup', email: 'sup@nak.test', perfil: 'supervisor', senha: 'senha-sup-1' });
  const supU = await autenticar('sup@nak.test', 'senha-sup-1');
  await assert.rejects(previa(supU, nomeCli), /Só administradores/);
  assert.equal((await getRepasse(await comCookie(supU, { qs: '?cliente=x' }))).status, 403);

  const p = await previa(ADMIN_EMERGENCIA, '  ' + nomeCli.toLowerCase() + ' ');
  assert.equal(p.cliente, nomeCli.toUpperCase());
  assert.deepEqual(p.leads.map((l) => l.id), [lead.id]);
  assert.equal(p.leads[0].negocios, negsLead.length);
  await assert.rejects(previa(ADMIN_EMERGENCIA, 'Sem nome'), /sem nome/i);
  await assert.rejects(repassar(ADMIN_EMERGENCIA, { cliente: nomeCli, vendedor_id: 'nao-existe' }), /Escolha para qual vendedor/);
  await assert.rejects(repassar(ADMIN_EMERGENCIA, { cliente: nomeCli, vendedor_id: destino.id, lead_ids: ['l-de-outro'] }), /não pertence/);

  // um negócio criado no CRM depois da sincronização também é movido
  crm.negocios.push({ ...negsLead[0], id: 'novo-depois-da-sync', code: 777777, attendantId: negsLead[0].attendantId });
  const antes = chamadas.length;
  const r = await repassar(ADMIN_EMERGENCIA, { cliente: nomeCli, vendedor_id: destino.id, motivo: 'vendedor saiu' });
  assert.equal(r.situacao, 'ok', JSON.stringify(r.erros));
  const total = negsLead.length + 1;
  assert.equal(r.negocios_ok + r.ja_estavam, total);
  assert.ok(r.negocios_ok > 0);
  assert.equal(r.leads_ok, 1);
  assert.ok(crm.negocios.filter((b) => b.leadId === lead.id).every((b) => b.attendantId === destino.id), 'CRM atualizado');
  assert.equal(lead.attendant.id, destino.id, 'responsável do lead trocado');
  assert.ok(chamadas.slice(antes).some((c) => c.startsWith('/api/v1/leads/' + lead.id + '/businesses')));

  // painel mostra já, antes da sincronização
  const d = await montarDados();
  const doCli = d.negocios.filter((n) => n.cliente === nomeCli.toUpperCase());
  assert.ok(doCli.length && doCli.every((n) => n.vendedor === destino.name));

  // e a sincronização completa mantém (o CRM é a fonte)
  assert.equal((await sincronizar('completa', { agora: new Date('2026-11-13T20:00:00Z') })).ok, true);
  const [{ n }] = await q('SELECT count(*)::int AS n FROM negocios WHERE lead_id = $1 AND vendedor_id IS DISTINCT FROM $2', [lead.id, destino.id]);
  assert.equal(n, 0);

  // repetir não refaz nada
  const r2 = await repassar(ADMIN_EMERGENCIA, { cliente: nomeCli, vendedor_id: destino.id });
  assert.equal(r2.negocios_ok, 0);
  assert.equal(r2.ja_estavam, total);

  // falha parcial fica registrada
  const outro = crm.vendedores.find((v) => v.id !== destino.id);
  const falha = negsLead[0].id;
  crm.falharPatch = (c) => c === '/businesses/' + falha;
  const r3 = await repassar(ADMIN_EMERGENCIA, { cliente: nomeCli, vendedor_id: outro.id, trocar_lead: false });
  crm.falharPatch = null;
  assert.equal(r3.situacao, 'parcial');
  assert.equal(r3.negocios_erro, 1);
  assert.equal(r3.leads_ok, 0);
  assert.equal(crm.negocios.find((b) => b.id === falha).attendantId, destino.id);
  assert.equal(lead.attendant.id, destino.id, 'lead não mexido quando trocar_lead = false');

  // histórico e rota HTTP
  const h = await historico(ADMIN_EMERGENCIA);
  assert.equal(h.length, 3);
  assert.equal(h[0].situacao, 'parcial');
  assert.equal(h[2].motivo, 'vendedor saiu');
  assert.equal(h[2].por_email, 'admin');
  assert.ok(h[2].de_vendedores.length >= 1);
  const adm = await criar(ADMIN_EMERGENCIA, { nome: 'Adm', email: 'adm@nak.test', perfil: 'admin', senha: 'senha-adm-1' });
  const admU = await autenticar('adm@nak.test', 'senha-adm-1');
  const resp = await postRepasse(await comCookie(admU, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cliente: nomeCli, vendedor_id: destino.id }) }));
  assert.equal(resp.status, 200);
  const j = await resp.json();
  assert.equal(j.situacao, 'ok');
  const hist = await (await getRepasse(await comCookie(admU))).json();
  assert.equal(hist.repasses[0].por_email, 'adm@nak.test');
  assert.ok(sup);
});
