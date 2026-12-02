import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bancoEmMemoria } from './simulado.js';
import { aplicarSchema } from '../lib/schema.js';
import { montarDadosOmie } from '../lib/dados_omie.js';
import { q } from '../lib/db.js';
test('banco antigo sem a coluna encerrado: painel cria antes de ler', async () => {
  await bancoEmMemoria(); await aplicarSchema();
  await q('ALTER TABLE omie_pedidos DROP COLUMN encerrado');
  const d = await montarDadosOmie();
  assert.ok(Array.isArray(d.negocios));
});
