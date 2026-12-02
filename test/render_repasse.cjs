// Teste visual do repasse de carteira: node test/render_repasse.cjs <largura> <pasta> [crm|omie]
const http = require('http'), fs = require('fs'), path = require('path');
const { chromium } = require('playwright');
const pub = path.join(__dirname, '..', 'public');
const dados = JSON.parse(fs.readFileSync(path.join(__dirname, 'saida_dados.json')));
let perfil = 'admin';
const fonte = process.argv[4] || 'crm';
const historico = [];
const vendedores = [...new Set(dados.negocios.map((n) => n.vendedor))].map((n, i) => ({ id: 'v' + i, nome: n, negocios: 10 }));
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const js = (o, s = 200) => { res.statusCode = s; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
  if (u.pathname === '/api/dados') return js({ ...dados, fonte, fontes: { crm: true, omie: fonte === 'omie' }, usuario: { id: 1, nome: 'Cristiano', email: 'c@nak.test', perfil } });
  if (u.pathname === '/api/usuarios') return js({ usuarios: [], vendedores, perfis: ['admin', 'supervisor', 'vendedor'] });
  if (u.pathname === '/api/repasse') {
    if (req.method === 'GET' && u.searchParams.get('cliente')) {
      const c = u.searchParams.get('cliente');
      const negs = dados.negocios.filter((n) => n.cliente === c);
      const pv = new Map();
      for (const n of negs) { const o = pv.get(n.vendedor) || { lead_id: 'l1', vendedor: n.vendedor, negocios: 0, faturado: 0 }; o.negocios++; if (n.etapa === 'Faturado') o.faturado += n.valor; pv.set(n.vendedor, o); }
      if (u.searchParams.get('fonte') !== fonte) return js({ erro: 'fonte errada' }, 400);
      return js({ fonte, cliente: c, leads: [{ id: 'l1', nome: c, documento: '12.345.678/0001-90', cidade: 'Joinville', uf: 'SC', telefone: '47 99999-0000', negocios: negs.length - 1 }, { id: 'l2', nome: c, documento: null, cidade: null, telefone: '47 98888-1111', negocios: 1 }],
        por_vendedor: [...pv.values(), { lead_id: 'l2', vendedor: 'Vendedor WhatsApp', negocios: 1, faturado: 0 }], vendedores });
    }
    if (req.method === 'GET') return js({ repasses: historico });
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      const o = JSON.parse(b);
      const r = { situacao: 'parcial', cliente: o.cliente, para: vendedores.find((v) => v.id === o.vendedor_id).nome, negocios_ok: 11, negocios_erro: 1, ja_estavam: 2, leads_ok: 2, leads_erro: 0,
        erros: [{ negocio_id: 'x', codigo: 51234, erro: 'DataCrazy 400 em PATCH /api/v1/businesses/x: erro simulado' }] };
      historico.unshift({ fonte: o.fonte, em: new Date().toISOString(), situacao: r.situacao, cliente: o.cliente, para_vendedor: r.para, de_vendedores: [{ vendedor: 'Vendedor A' }], negocios_ok: 11, negocios_erro: 1, por_nome: 'Cristiano', motivo: o.motivo, erros: r.erros });
      setTimeout(() => js(r), 300);
    });
    return;
  }
  const f = path.join(pub, u.pathname === '/' ? 'index.html' : u.pathname);
  if (!fs.existsSync(f)) { res.statusCode = 404; return res.end(); }
  res.setHeader('content-type', f.endsWith('.html') ? 'text/html; charset=utf-8' : f.endsWith('.js') ? 'text/javascript' : 'image/png');
  res.end(fs.readFileSync(f));
}).listen(5079, async () => {
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: +(process.argv[2] || 1400), height: 900 } });
  const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  const out = process.argv[3] || '/tmp';
  const aba = async (t) => { if (p.viewportSize().width <= 900) { await p.click('#menu-botao'); await p.waitForTimeout(300); } await p.click('#aba-' + t); await p.waitForTimeout(400); };
  await p.goto('http://localhost:5079/'); await p.waitForTimeout(1200);
  await aba('carteira');
  await p.click('#t-carteira tbody tr[data-cliente]'); await p.waitForTimeout(400);
  console.log('botão repassar visível (admin):', await p.isVisible('#det-repassar'));
  await p.screenshot({ path: out + '/r_detalhe.png' });
  await p.click('#det-repassar'); await p.waitForTimeout(400);
  await p.selectOption('#rp-vend', 'v1'); await p.fill('#rp-motivo', 'Vendedor saiu');
  await p.uncheck('#rp-leads li:nth-child(2) input'); await p.waitForTimeout(100);
  console.log('hoje:', await p.$$eval('#rp-hoje li', (l) => l.map((x) => x.textContent).join(' | ')));
  await p.screenshot({ path: out + '/r_form.png' });
  await p.click('#rp-ok'); await p.waitForTimeout(800);
  console.log('resultado:', await p.textContent('#rp-corpo'), '|', await p.textContent('#rp-msg'));
  await p.screenshot({ path: out + '/r_resultado.png' });
  await p.keyboard.press('Escape'); await p.waitForTimeout(300);
  console.log('dialogo fechado:', await p.isHidden('#repasse'), '| detalhe ainda aberto:', await p.isVisible('#detalhe'));
  await p.click('#det-fechar'); await aba('acessos'); await p.waitForTimeout(400);
  console.log('historico:', await p.$$eval('#t-repasses tbody tr', (t) => t.map((x) => x.textContent).join(' | ')));
  await p.screenshot({ path: out + '/r_historico.png', fullPage: true });
  perfil = 'supervisor';
  await p.goto('http://localhost:5079/?v=2'); await p.waitForTimeout(1200);
  await aba('carteira'); await p.click('#t-carteira tbody tr[data-cliente]'); await p.waitForTimeout(300);
  console.log('supervisor: botão escondido', !(await p.isVisible('#det-repassar')));
  console.log('erros:', JSON.stringify(errs));
  await b.close(); srv.close();
});
