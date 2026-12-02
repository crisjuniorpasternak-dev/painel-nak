// Conferência pedido a pedido entre a Omie (ERP) e o CRM. Só para administrador e supervisor.
import { conferencia } from '../lib/dados_omie.js';
import { omieConfigurada, soOmie } from '../lib/omie.js';
import { q } from '../lib/db.js';
import { protegida, json } from '../lib/resposta.js';

export const GET = protegida(async () => {
  if (!omieConfigurada()) return json({ erro: 'A Omie não está configurada neste painel.' }, 404);
  // Só ERP: sem comparação com o CRM; a tela mostra apenas as sincronizações da Omie.
  if (soOmie()) {
    const sincronizacoes = await q(`SELECT tipo, inicio, fim, ok, negocios, leads, erro FROM sincronizacoes WHERE tipo LIKE 'omie-%' ORDER BY id DESC LIMIT 8`);
    return json({ so_omie: true, sincronizacoes, linhas: [] }, 200, { 'Cache-Control': 'private, no-store' });
  }
  return json(await conferencia(), 200, { 'Cache-Control': 'private, no-store' });
}, ['admin', 'supervisor']);
