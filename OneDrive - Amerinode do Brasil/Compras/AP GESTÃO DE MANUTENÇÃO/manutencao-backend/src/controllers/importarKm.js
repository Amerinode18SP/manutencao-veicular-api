const supabase  = require('../supabase')
const ticketlog = require('../services/ticketlog')

// Normaliza placa p/ casar independente de hífen/caixa (BRA-2025 == bra2025)
function normPlaca(p) {
  return String(p || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
}

// dd/mm/yyyy -> yyyy-mm-dd
function dataIso(d) {
  const p = String(d || '').trim().split('/')
  if (p.length !== 3) return null
  const [dd, mm, yy] = p
  if (!yy || yy.length !== 4) return null
  return `${yy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`
}

// Km em PT-BR ("208.232") -> 208232 (odômetro é inteiro; ponto é separador de milhar)
function parseKm(v) {
  const digits = String(v || '').replace(/\D/g, '')
  if (!digits) return null
  return parseInt(digits, 10)
}

// Chave ordenável (yyyymmddHHMM) pra achar a leitura mais recente
function chaveOrdem(iso, hora) {
  return (iso || '').replace(/-/g, '') + String(hora || '').replace(/\D/g, '').padEnd(4, '0')
}

const KM_INVALIDO = 999999 // placeholder digitado errado no posto/bomba

// Parseia o relatório "Últimas Quilometragens/Horas" (HTML disfarçado de .xls)
// e retorna a leitura de km MAIS RECENTE por placa. Quando a leitura mais recente
// é o placeholder 999.999 (erro digitado no posto), cai para a leitura VÁLIDA
// anterior mais recente da mesma placa ("penúltima com valor real"), se existir.
function parseRelatorio(buffer) {
  const text = buffer.toString('latin1')
  const rowRe  = /<tr class="Linha(?:Impar|Par)">([\s\S]*?)<\/tr>/g
  const cellRe = /<td[^>]*>([\s\S]*?)<\/td>/g
  const latest   = {} // leitura mais recente (qualquer valor)
  const latestOk = {} // leitura mais recente com km VÁLIDO (< 999.999)
  let m
  while ((m = rowRe.exec(text))) {
    const cells = []
    let c
    while ((c = cellRe.exec(m[1]))) {
      cells.push(c[1].replace(/&nbsp;/g, ' ').replace(/<[^>]*>/g, '').trim())
    }
    // colunas: [0]placa [1]tipo frota [2]data [3]hora [4]quilometragem ...
    if (cells.length < 5) continue
    const placa = cells[0].trim()
    const km    = parseKm(cells[4])
    if (!placa || km === null) continue // pula frota de horímetro / linhas sem km
    const iso  = dataIso(cells[2])
    const hora = cells[3].trim()
    const key  = chaveOrdem(iso, hora)
    const norm = normPlaca(placa)
    const rec  = { placa, norm, km, data_leitura: iso, hora, key }
    if (!latest[norm]   || key > latest[norm].key)                     latest[norm]   = rec
    if (km < KM_INVALIDO && (!latestOk[norm] || key > latestOk[norm].key)) latestOk[norm] = rec
  }
  return Object.keys(latest).map(norm => {
    const top = latest[norm]
    const ok  = latestOk[norm]
    // topo inválido mas existe leitura válida anterior → usa a válida
    if (top.km >= KM_INVALIDO && ok) return { ...ok, invalido_ignorado: true }
    return top
  })
}

// Casa as leituras do relatório com os veículos do banco e classifica cada uma
// (ok | invalido | nao_encontrado | regressao). Usado pelo preview (import manual)
// e pelo sync online — mesma regra em ambos.
async function montarItens(leituras) {
  const { data: veiculos, error } = await supabase
    .from('veiculos')
    .select('id, placa, km_atual')
  if (error) throw error

  const porPlaca = {}
  for (const v of (veiculos || [])) porPlaca[normPlaca(v.placa)] = v

  return leituras.map(l => {
    const v = porPlaca[l.norm]
    let status = 'ok'
    if (l.km >= KM_INVALIDO)                                status = 'invalido'
    else if (!v)                                           status = 'nao_encontrado'
    else if (v.km_atual != null && l.km < v.km_atual)      status = 'regressao'
    return {
      placa:        l.placa,
      veiculo_id:   v ? v.id : null,
      km_sistema:   v ? v.km_atual : null,
      km_novo:      l.km,
      diff:         (v && v.km_atual != null) ? l.km - v.km_atual : null,
      data_leitura: l.data_leitura,
      hora:         l.hora,
      status,
      invalido_ignorado: l.invalido_ignorado || false // caiu p/ leitura válida anterior (topo era 999.999)
    }
  }).sort((a, b) => a.placa.localeCompare(b.placa))
}

function resumoItens(itens) {
  return {
    total:          itens.length,
    ok:             itens.filter(i => i.status === 'ok').length,
    regressao:      itens.filter(i => i.status === 'regressao').length,
    invalido:       itens.filter(i => i.status === 'invalido').length,
    nao_encontrado: itens.filter(i => i.status === 'nao_encontrado').length
  }
}

// POST /api/km/preview — lê o arquivo, compara com o banco e devolve o preview (não grava)
async function preview(req, res) {
  try {
    if (!req.file) return res.status(400).json({ error: 'Nenhum arquivo enviado.' })

    const leituras = parseRelatorio(req.file.buffer)
    if (!leituras.length) {
      return res.status(400).json({
        error: 'Não encontrei linhas de quilometragem no arquivo. Confira se é o relatório "Últimas Quilometragens/Horas" baixado do portal TicketLog.'
      })
    }

    const itens = await montarItens(leituras)
    res.json({ ...resumoItens(itens), itens })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

// Grava a km dos veículos e registra no histórico.
// Reutilizada pelo import manual (aplicar) e pelo futuro sync online.
// `atualizacoes`: [{ veiculo_id, km, data_leitura, placa? }]
async function gravarKm(atualizacoes, origem = 'import') {
  const lista = Array.isArray(atualizacoes) ? atualizacoes : []
  let atualizados = 0
  const erros = []

  for (const it of lista) {
    if (!it.veiculo_id || it.km == null) continue
    const km = parseInt(it.km, 10)
    const dataLeitura = it.data_leitura || null

    const payload = {
      km_atual:         km,
      km_atualizado_em: dataLeitura,
      updated_at:       new Date().toISOString()
    }
    // Resiliente: se a coluna km_atualizado_em ainda não existir no schema, refaz sem ela.
    let { error } = await supabase.from('veiculos').update(payload).eq('id', it.veiculo_id)
    if (error && /km_atualizado_em/.test(error.message)) {
      delete payload.km_atualizado_em
      ;({ error } = await supabase.from('veiculos').update(payload).eq('id', it.veiculo_id))
    }
    if (error) { erros.push({ veiculo_id: it.veiculo_id, erro: error.message }); continue }
    atualizados++

    // Histórico (append-only, idempotente). Não deve derrubar o update se a tabela
    // ainda não existir — só loga. UNIQUE(veiculo_id, data_leitura, km) evita duplicar.
    try {
      const { error: eh } = await supabase
        .from('veiculo_km_historico')
        .upsert(
          { veiculo_id: it.veiculo_id, placa: it.placa || null, km, data_leitura: dataLeitura, origem },
          { onConflict: 'veiculo_id,data_leitura,km', ignoreDuplicates: true }
        )
      if (eh) console.warn('[km-historico] ignorado:', eh.message)
    } catch (e) {
      console.warn('[km-historico] falhou:', e.message)
    }
  }

  return { atualizados, erros }
}

// Salva o snapshot completo do relatório (TODAS as placas, mesmo as não cadastradas)
// na tabela km_ticketlog — é o que alimenta a subaba Quilometragem.
// Resiliente: se a tabela ainda não existir, só loga (não quebra o import).
async function salvarSnapshotRelatorio(relatorio) {
  const lista = Array.isArray(relatorio) ? relatorio : []
  if (!lista.length) return
  const nowIso = new Date().toISOString()
  const rows = lista.filter(it => it && it.placa).map(it => {
    const kmRaw = it.km_novo != null ? it.km_novo : it.km
    return {
      placa:        String(it.placa).toUpperCase().trim(),
      km:           kmRaw != null ? parseInt(kmRaw, 10) : null,
      data_leitura: it.data_leitura || null,
      hora:         it.hora || null,
      status:       it.status || null,
      veiculo_id:   it.veiculo_id || null,
      importado_em: nowIso
    }
  })
  try {
    const { error } = await supabase.from('km_ticketlog').upsert(rows, { onConflict: 'placa' })
    if (error) console.warn('[km_ticketlog] ignorado:', error.message)
  } catch (e) {
    console.warn('[km_ticketlog] falhou:', e.message)
  }
}

// POST /api/km/aplicar — grava a km dos veículos selecionados (import manual)
// e persiste o snapshot do relatório inteiro (body.relatorio) para a subaba.
async function aplicar(req, res) {
  try {
    const lista     = Array.isArray(req.body && req.body.atualizacoes) ? req.body.atualizacoes : []
    const relatorio = req.body && req.body.relatorio
    const temRelatorio = Array.isArray(relatorio) && relatorio.length > 0
    if (!lista.length && !temRelatorio) return res.status(400).json({ error: 'Nada para atualizar.' })

    const { atualizados, erros } = await gravarKm(lista, 'manual')
    await salvarSnapshotRelatorio(relatorio)
    res.json({ atualizados, erros_count: erros.length, erros })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

// GET /api/km/ticketlog — placas do último relatório importado, com localidade e flag de cadastro
async function listarTicketlog(req, res) {
  try {
    const { data: rows, error } = await supabase.from('km_ticketlog').select('*').order('placa')
    if (error) {
      // tabela ainda não criada → devolve vazio (subaba mostra "nenhum relatório importado")
      if (/km_ticketlog/i.test(error.message) || error.code === '42P01') return res.json([])
      throw error
    }

    const { data: veiculos } = await supabase.from('veiculos').select('id, placa, localidade')
    const locById = {}, veiPorPlaca = {}
    for (const v of (veiculos || [])) {
      locById[v.id] = v.localidade
      veiPorPlaca[normPlaca(v.placa)] = v
    }

    const out = (rows || []).map(r => {
      const v = r.veiculo_id ? { localidade: locById[r.veiculo_id] } : veiPorPlaca[normPlaca(r.placa)]
      return {
        placa:        r.placa,
        km:           r.km,
        data_leitura: r.data_leitura,
        hora:         r.hora,
        status:       r.status,
        importado_em: r.importado_em,
        cadastrada:   !!(r.veiculo_id || v),
        localidade:   v ? v.localidade : null
      }
    })
    res.json(out)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

// ── Sync online (Parte B) ─────────────────────────────────────────────────────

// Lê o cookie da sessão do portal guardado em config_sistema. Resiliente se a
// coluna/tabela ainda não existir (SQL km-sync.sql não rodado) → devolve null.
async function getSessaoCookie() {
  try {
    const { data, error } = await supabase
      .from('config_sistema').select('ticketlog_sessao').eq('id', 1).single()
    if (error) return null
    return data && data.ticketlog_sessao ? data.ticketlog_sessao : null
  } catch (e) {
    return null
  }
}

// Regrava o cookie quando o portal rotaciona CFID/CFTOKEN (Max-Age=7200). Sem
// isto a sessão viva no portal aparecia como expirada aqui em poucas horas.
async function salvarCookieSessao(cookie) {
  if (!cookie) return
  try {
    await supabase.from('config_sistema').update({ ticketlog_sessao: cookie }).eq('id', 1)
  } catch (e) {
    console.warn('[km] não regravou o cookie rotacionado:', e.message)
  }
}

// ── Refresh token da Conta Edenred ───────────────────────────────────────────
// Ele mora no BANCO, e não só no ambiente, por um motivo que não perdoa: o SSO
// ROTACIONA o refresh token a cada renovação. Guardado apenas na variável do
// Railway, o valor de lá ficaria velho logo na primeira renovação e a automação
// pararia ~1h depois — sem erro nenhum na tela, só a sessão caindo e não
// levantando mais. A env TICKETLOG_SSO_REFRESH é só a SEMENTE: vale enquanto o
// banco estiver vazio; a partir da primeira gravação, quem manda é o banco.
async function refreshSSOdoBanco() {
  try {
    const { data, error } = await supabase
      .from('config_sistema').select('ticketlog_sso_refresh').eq('id', 1).single()
    if (!error && data && data.ticketlog_sso_refresh) return data.ticketlog_sso_refresh
  } catch (e) { /* coluna nova ainda não criada (scripts/km-sso.sql) */ }
  return null
}
const refreshSSOdoAmbiente = () => (process.env.TICKETLOG_SSO_REFRESH || '').trim() || null

async function getRefreshSSO() {
  return (await refreshSSOdoBanco()) || refreshSSOdoAmbiente()
}

// ── Validade dos ~90 dias ────────────────────────────────────────────────────
const SSO_VALIDADE_DIAS    = Number(process.env.TICKETLOG_SSO_VALIDADE_DIAS || 90)
const SSO_AVISO_ANTES_DIAS = Number(process.env.TICKETLOG_SSO_AVISO_ANTES_DIAS || 7)

// Marca quando o ciclo de ~90 dias COMEÇOU. `forcar` só é verdadeiro quando a
// conexão usou a semente do ambiente — ou seja, quando uma PESSOA acabou de
// capturar um código novo. Nas renovações automáticas a data NÃO se mexe: se ela
// fosse atualizada a cada rotação (que acontece o dia todo), o aviso de validade
// nunca chegaria a disparar.
async function marcarConexaoSSO(forcar) {
  try {
    const { data } = await supabase.from('config_sistema')
      .select('ticketlog_sso_conectado_em').eq('id', 1).single()
    if (!forcar && data && data.ticketlog_sso_conectado_em) return
    await supabase.from('config_sistema').update({
      ticketlog_sso_conectado_em: new Date().toISOString(),
      ticketlog_sso_aviso_em: null // ciclo novo recomeça o aviso
    }).eq('id', 1)
  } catch (e) {
    console.warn('[km] não marcou a data da conexão SSO (rodar scripts/km-sso.sql):', e.message)
  }
}

// Avisa por e-mail quando faltam poucos dias para os ~90 vencerem. Chamado pelo
// keep-alive; repete no máximo 1x por semana até alguém renovar.
async function conferirValidadeSSO() {
  try {
    const { data, error } = await supabase.from('config_sistema')
      .select('ticketlog_sso_conectado_em, ticketlog_sso_aviso_em').eq('id', 1).single()
    if (error || !data || !data.ticketlog_sso_conectado_em) return
    const dias = (Date.now() - new Date(data.ticketlog_sso_conectado_em).getTime()) / 86400000
    if (dias < SSO_VALIDADE_DIAS - SSO_AVISO_ANTES_DIAS) return
    if (data.ticketlog_sso_aviso_em) {
      const desdeAviso = (Date.now() - new Date(data.ticketlog_sso_aviso_em).getTime()) / 86400000
      if (desdeAviso < 7) return // já avisou esta semana
    }
    await avisarRenovarSSO(Math.max(0, Math.round(SSO_VALIDADE_DIAS - dias)))
    await supabase.from('config_sistema')
      .update({ ticketlog_sso_aviso_em: new Date().toISOString() }).eq('id', 1)
  } catch (e) {
    console.warn('[km] conferência de validade do SSO ignorada:', e.message)
  }
}

// Resumo da validade para a tela: quando começou, quando vence, quanto falta.
async function validadeSSO() {
  try {
    const { data, error } = await supabase.from('config_sistema')
      .select('ticketlog_sso_conectado_em').eq('id', 1).single()
    if (error || !data || !data.ticketlog_sso_conectado_em) return null
    const inicio = new Date(data.ticketlog_sso_conectado_em)
    const vence  = new Date(inicio.getTime() + SSO_VALIDADE_DIAS * 86400000)
    const faltam = Math.ceil((vence.getTime() - Date.now()) / 86400000)
    return {
      conectado_em:   inicio.toISOString().slice(0, 10),
      vence_em:       vence.toISOString().slice(0, 10),
      dias_restantes: faltam,
      renovar:        faltam <= SSO_AVISO_ANTES_DIAS
    }
  } catch (e) { return null }
}

// Aviso PREVENTIVO (o de sessão caída é o avisarSessaoCaiu, que é corretivo).
async function avisarRenovarSSO(diasRestantes) {
  try {
    const { enviarEmail, statusEmail } = require('../services/email')
    if (!statusEmail().configurado) return
    const { data } = await supabase.from('config_sistema')
      .select('alerta_tecnico_emails').eq('id', 1).single()
    const para = (data && data.alerta_tecnico_emails) || []
    if (!para.length) {
      console.log('[km] validade do SSO perto do fim, mas nenhum e-mail em "Avisos técnicos da integração"')
      return
    }
    const prazo = diasRestantes > 0 ? `faltam cerca de ${diasRestantes} dia(s)` : 'o prazo já venceu'
    await enviarEmail({
      para,
      assunto: '🔑 Renovar o acesso do TicketLog (atualização automática de KM)',
      html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#333;line-height:1.6">
        <p><strong>O acesso de ~${SSO_VALIDADE_DIAS} dias do TicketLog está perto de vencer</strong> — ${prazo}.</p>
        <p>Enquanto ele vale, a quilometragem se atualiza sozinha. Quando vencer, a
           atualização para até alguém renovar.</p>
        <p><strong>Como renovar (3 minutos):</strong> abra uma janela anônima, entre no portal
           TicketLog, capture o código e cole no Railway. O passo a passo está em
           <em>COMO-CONECTAR-SSO-TICKETLOG.md</em>, no projeto.</p>
        <p style="color:#777;font-size:12px">Aviso automático do Sistema de Gestão de Manutenção Veicular — Amerinode.</p>
      </div>`,
      texto: `O acesso de ~${SSO_VALIDADE_DIAS} dias do TicketLog está perto de vencer (${prazo}). ` +
             `Renove capturando o código no portal e colando no Railway (ver COMO-CONECTAR-SSO-TICKETLOG.md).`
    })
    console.log('[km] aviso de renovação do acesso TicketLog enviado')
  } catch (e) {
    console.warn('[km] não avisou sobre a validade do SSO:', e.message)
  }
}

// Conecta pela Conta Edenred. Tenta o código EM USO (banco) e, se ele estiver
// vencido, cai para a SEMENTE do ambiente.
// ⚠️ Essa segunda tentativa É a renovação de 90 dias: a pessoa cola o código novo
// no Railway, mas o banco ainda guarda o velho — sem ela, a renovação não pegaria
// e o guia da usuária estaria mentindo.
// `preferirAmbiente` inverte a ordem: tenta primeiro o código do Railway.
//
// POR QUE EXISTE. A ordem normal (banco primeiro) é a certa no dia a dia — o
// token do banco é o que está em uso e rotaciona a cada chamada. Mas na
// RENOVAÇÃO ela engana: a pessoa captura o código novo, cola no Railway, roda o
// teste, e o sistema conecta com o código ANTIGO, que ainda vale por mais alguns
// dias. Responde "conectado: true", o relógio dos ~90 dias não reinicia, e não há
// como a pessoa saber se a captura dela prestou. Aconteceu em 23/11/2026, a um
// dia do vencimento.
async function conectarSSO(preferirAmbiente = false) {
  const doBanco = await refreshSSOdoBanco()
  const doAmbiente = refreshSSOdoAmbiente()
  const tBanco    = doBanco ? { token: doBanco, origem: 'banco' } : null
  const tAmbiente = (doAmbiente && doAmbiente !== doBanco) ? { token: doAmbiente, origem: 'ambiente' } : null
  const tentativas = (preferirAmbiente ? [tAmbiente, tBanco] : [tBanco, tAmbiente]).filter(Boolean)
  if (!tentativas.length) { const e = new Error('refresh_ausente'); e.status = 412; throw e }

  let ultimoErro = null
  for (const t of tentativas) {
    try {
      const r = await ticketlog.sessaoViaSSO({ refreshToken: t.token, aoRotacionar: salvarRefreshSSO })
      await salvarCookieSessao(r.cookie)
      await marcarKeepalive('ok')
      try { await supabase.from('config_sistema').update({ km_sync_ultimo_status: 'ok' }).eq('id', 1) } catch {}
      // A semente do ambiente só vira o token em uso quando NÃO houve rotação.
      // ⚠️ Sem o `!r.rotacionou` isto apagava o token recém-rotacionado (que o
      // aoRotacionar acabou de gravar) e punha no lugar a semente — que a Edenred
      // tinha acabado de INVALIDAR, porque ela mata o código anterior a cada uso.
      // Resultado: a conexão dava certo e morria na verificação seguinte, com
      // "expirado" para sempre. Queimou as duas renovações de 24/11/2026.
      if (t.origem === 'ambiente' && !r.rotacionou) await salvarRefreshSSO(t.token)
      await marcarConexaoSSO(t.origem === 'ambiente')              // captura nova reinicia os 90 dias
      return r
    } catch (e) {
      ultimoErro = e
      // Só faz sentido tentar o outro código quando ESTE venceu. Portal fora do
      // ar ou ponte quebrada dá o mesmo erro nos dois — melhor falhar logo.
      if (!e.expirado) throw e
    }
  }
  throw ultimoErro
}

async function salvarRefreshSSO(token) {
  if (!token) return
  // Gravar aqui não é detalhe: a Edenred mata o código anterior a cada uso, então
  // este token é o ÚNICO que ainda vale. Perder a gravação mata a integração, e o
  // sintoma (sessão que não levanta mais) aparece longe da causa.
  try {
    // `update` do supabase devolve o erro em vez de lançar — sem olhar `error`,
    // uma falha de gravação passaria por sucesso.
    const { error } = await supabase.from('config_sistema')
      .update({ ticketlog_sso_refresh: token }).eq('id', 1)
    if (error) throw error
  } catch (e) {
    console.error('[km] NÃO gravou o refresh token novo — a integração vai parar. Rodar scripts/km-sso.sql:', e.message)
    // Marca na tela que a falha foi de GRAVAÇÃO, e não do código em si: os dois
    // terminam em "a sessão não levanta", mas a solução é bem diferente.
    try { await marcarKeepalive('erro_gravacao') } catch (_) { /* o log acima é a garantia */ }
  }
}

// Cria a sessão pela Conta Edenred (ponte /sso/redirect.cfm). É a via preferida:
// não passa por tela de login, então não esbarra em captcha nem MFA.
// Devolve o cookie, ou null quando não há refresh guardado / o SSO recusou.
async function renovarSessaoPorSSO(motivo) {
  if (!(await getRefreshSSO())) return null
  try {
    const r = await conectarSSO()
    console.log(`🔑  [km] sessão criada pela Conta Edenred (${motivo})`)
    return r.cookie
  } catch (e) {
    // NÃO manda e-mail daqui de propósito: o keep-alive roda a cada 15 min e quem
    // avisa só na TRANSIÇÃO para expirado é o manterSessaoViva. Avisar aqui seria
    // um e-mail a cada 15 minutos enquanto o refresh estivesse vencido.
    console.warn(`[km] via Conta Edenred falhou (${motivo}):`, e.message, e.detalhe || '')
    if (e.expirado) console.warn('[km] ⚠️  refazer a captura do refresh token — ver COMO-CONECTAR-SSO-TICKETLOG.md')
    return null
  }
}

// Renova a sessão do portal. Tenta as duas vias, nesta ordem:
//   1) Conta Edenred (refresh token, ~90 dias) — sem captcha, é a que funciona;
//   2) login próprio do SouLog (código/usuário/senha) — só serve se existir um
//      usuário no legado. Hoje ele é recusado ("Senha ou usuário inválido"),
//      porque o acesso da equipe é pelo SSO; fica como plano B para o dia em que
//      a TicketLog liberar um usuário dedicado de integração.
// Devolve o cookie, ou null quando nenhuma das duas resolveu.
async function renovarSessao(motivo) {
  const porSSO = await renovarSessaoPorSSO(motivo)
  if (porSSO) return porSSO

  if (!ticketlog.credenciaisPortal()) return null
  try {
    const { cookie } = await ticketlog.loginPortal()
    await salvarCookieSessao(cookie)
    await marcarKeepalive('ok')
    try { await supabase.from('config_sistema').update({ km_sync_ultimo_status: 'ok' }).eq('id', 1) } catch {}
    console.log(`🔑  [km] sessão TicketLog renovada automaticamente (${motivo})`)
    return cookie
  } catch (e) {
    console.warn(`[km] login automático falhou (${motivo}):`, e.message, e.detalhe || '')
    return null
  }
}

// Avisa que a atualização voltou. Fecha o ciclo do alerta: sem isto a pessoa
// recebia "parou" e nunca ficava sabendo que normalizou — e só descobria
// abrindo a tela, ou não descobria.
async function avisarSessaoVoltou(falhas) {
  try {
    const { enviarEmail, statusEmail } = require('../services/email')
    if (!statusEmail().configurado) return
    const { data } = await supabase.from('config_sistema')
      .select('alerta_tecnico_emails').eq('id', 1).single()
    const para = (data && data.alerta_tecnico_emails) || []
    if (!para.length) return
    const minutos = falhas * 15 // o keep-alive roda a cada 15 min
    await enviarEmail({
      para,
      assunto: '✅ Atualização automática de KM voltou ao normal',
      html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#333;line-height:1.6">
        <p><strong>A atualização automática de quilometragem voltou a funcionar.</strong></p>
        <p>Ficou cerca de ${minutos} minuto(s) fora do ar e se reconectou sozinha. Nenhuma ação é necessária.</p>
        <p style="color:#777;font-size:12px">Aviso automático do Sistema de Gestão de Manutenção Veicular — Amerinode.</p>
      </div>`,
      texto: `A atualização automática de KM voltou ao normal (ficou ~${minutos} min fora). Nenhuma ação necessária.`,
    })
    console.log('[km] aviso de normalização enviado por e-mail')
  } catch (e) {
    console.warn('[km] não avisou a normalização:', e.message)
  }
}

// ── Tolerância a queda passageira ───────────────────────────────────────────
// O keep-alive roda a cada 15 min. Avisar na PRIMEIRA falha transformava
// instabilidade de minutos em e-mail de emergência (21/10/2026).
const FALHAS_PARA_AVISAR = 2   // ~30 min caído antes de incomodar alguém

async function somarFalha() {
  try {
    const { data } = await supabase.from('config_sistema')
      .select('km_keepalive_falhas').eq('id', 1).maybeSingle()
    const n = Number(data && data.km_keepalive_falhas) || 0
    await supabase.from('config_sistema').update({ km_keepalive_falhas: n + 1 }).eq('id', 1)
    return n + 1
  } catch (e) {
    // Coluna ainda não criada (scripts/km-alerta-tolerancia.sql): volta ao
    // comportamento antigo de avisar já, em vez de ficar mudo.
    return FALHAS_PARA_AVISAR
  }
}

// Zera o contador e, se já tinha avisado que caiu, conta que voltou.
async function zerarFalhas() {
  try {
    const { data } = await supabase.from('config_sistema')
      .select('km_keepalive_falhas').eq('id', 1).maybeSingle()
    const n = Number(data && data.km_keepalive_falhas) || 0
    if (n === 0) return
    await supabase.from('config_sistema').update({ km_keepalive_falhas: 0 }).eq('id', 1)
    // Só manda o "voltou" para quem recebeu o "caiu" — senão seria um e-mail
    // sobre um problema que a pessoa nunca soube que existiu.
    if (n >= FALHAS_PARA_AVISAR) await avisarSessaoVoltou(n)
  } catch (e) { /* sem a coluna: nada a zerar */ }
}

// Status de sessão já registrado, pra avisar só na TRANSIÇÃO para expirado
// (o keep-alive roda a cada 15 min — avisar sempre seria spam).
async function statusSessaoAnterior() {
  try {
    const { data } = await supabase.from('config_sistema')
      .select('km_sync_ultimo_status, km_keepalive_status').eq('id', 1).single()
    if (!data) return null
    return data.km_keepalive_status === 'expirado' || data.km_sync_ultimo_status === 'expirado'
      ? 'expirado' : (data.km_keepalive_status || data.km_sync_ultimo_status || null)
  } catch (e) {
    return null
  }
}

// Avisa por e-mail que a sessão caiu E o login automático não resolveu — sem isso
// a pessoa só descobre pela faixa vermelha, quando abre o sistema.
async function avisarSessaoCaiu(detalhe) {
  try {
    const { enviarEmail, statusEmail } = require('../services/email')
    if (!statusEmail().configurado) return
    // Lista PRÓPRIA (alerta_tecnico_emails). Antes reusava alerta_revisao_emails,
    // e o time inteiro do aviso de revisão levava também este e-mail técnico.
    const { data, error } = await supabase.from('config_sistema')
      .select('alerta_tecnico_emails').eq('id', 1).single()
    if (error) {
      console.warn('[km] não avisou por e-mail (coluna alerta_tecnico_emails ausente?):', error.message)
      return
    }
    const para = (data && data.alerta_tecnico_emails) || []
    if (!para.length) {
      console.log('[km] sessão caiu, mas nenhum e-mail cadastrado em "Avisos técnicos da integração"')
      return
    }

    // ⚠️ O TEXTO FALA DO ACESSO DE 90 DIAS (Conta Edenred), que é o que sustenta
    // a integração. A versão anterior mandava "conferir se a senha do usuário da
    // integração mudou" — essa senha é do login LEGADO, que nunca funcionou e
    // não é mais usado: o aviso mandava a pessoa para um caminho morto
    // (corrigido em 22/10/2026).
    const v = await validadeSSO()
    const temSSO = !!(await getRefreshSSO())
    const prazo = v
      ? `O acesso de ~90 dias da Conta Edenred vale até <strong>${v.vence_em.split('-').reverse().join('/')}</strong> (${v.dias_restantes} dia(s)).`
      : ''
    const oQueFazer = temSSO
      ? `<p>Normalmente o sistema se reconecta sozinho nas próximas verificações. ${prazo}</p>
         <p><strong>Se não voltar sozinho</strong>, refaça a captura do acesso: abra uma janela anônima,
         entre no portal TicketLog e copie o código novo para o Railway — passo a passo em
         <em>COMO-CONECTAR-SSO-TICKETLOG.md</em>.</p>`
      : `<p>Não há acesso da Conta Edenred guardado. É preciso reconectar: passo a passo em
         <em>COMO-CONECTAR-SSO-TICKETLOG.md</em>, ou, como alternativa imediata, colar o cURL em
         Análise de Gastos → Quilometragem → 🔄 Atualizar (online).</p>`

    await enviarEmail({
      para,
      assunto: '⚠️ Atualização automática de KM parou (sessão TicketLog)',
      html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#333;line-height:1.6">
        <p><strong>A atualização automática de quilometragem parou.</strong></p>
        <p>Motivo: ${detalhe || 'sessão do portal TicketLog expirada'}.</p>
        <p style="color:#777;font-size:13px">A sessão está caída há pelo menos 30 minutos — quedas curtas
        não geram este aviso.</p>
        ${oQueFazer}
        <p style="color:#777;font-size:12px">Você receberá outro e-mail quando a atualização voltar ao normal.<br>
        Aviso automático do Sistema de Gestão de Manutenção Veicular — Amerinode.</p>
      </div>`,
      texto: `A atualização automática de KM parou. Motivo: ${detalhe || 'sessão TicketLog expirada'}. ` +
             (temSSO ? 'Costuma voltar sozinha; se não voltar, refaça a captura do acesso de 90 dias.'
                     : 'Sem acesso da Conta Edenred guardado — é preciso reconectar.')
    })
    console.log('[km] aviso de sessão caída enviado por e-mail')
  } catch (e) {
    console.warn('[km] não avisou por e-mail:', e.message)
  }
}

// Anota o resultado da última sync em config_sistema (não derruba a resposta).
async function marcarSync(status) {
  try {
    await supabase.from('config_sistema').update({
      km_sync_ultima_execucao: new Date().toISOString(),
      km_sync_ultimo_status:   status
    }).eq('id', 1)
  } catch (e) {
    console.warn('[km-sync] status ignorado:', e.message)
  }
}

// Anota o resultado do último keep-alive. Resiliente: se as colunas novas
// (km-sync.sql atualizado) ainda não existirem, cai pro campo de status que já
// existe só pra não perder o alerta de expiração.
async function marcarKeepalive(status) {
  const nowIso = new Date().toISOString()
  try {
    const { error } = await supabase.from('config_sistema')
      .update({ km_keepalive_em: nowIso, km_keepalive_status: status }).eq('id', 1)
    if (error && /km_keepalive/.test(error.message) && status === 'expirado') {
      await supabase.from('config_sistema')
        .update({ km_sync_ultimo_status: 'expirado' }).eq('id', 1)
    }
  } catch (e) {
    console.warn('[km-keepalive] status ignorado:', e.message)
  }
}

// Keep-alive: "toca" a sessão do portal periodicamente pra ela não morrer por
// inatividade. Chamado por um timer no server.js. Nunca lança — só loga.
// Falha de rede NÃO marca expirado (evita alarme falso); só um portal que
// devolve login/redirect conta como sessão morta.
async function manterSessaoViva() {
  // Aproveita o tique de 15 min para conferir se os ~90 dias estão perto do fim.
  // É uma leitura só, e a própria função se cala se já avisou nesta semana.
  await conferirValidadeSSO()
  const cookie = await getSessaoCookie()
  if (!cookie) {
    // Sem cookie guardado, mas com credenciais: já entra sozinho.
    const novo = await renovarSessao('sem sessão guardada')
    return novo ? { alive: true, renovada: true } : { skip: 'sem_sessao' }
  }
  try {
    const ping = await ticketlog.pingSessao({ cookie })
    const { estado } = ping
    if (estado === 'viva') {
      if (ping.cookieMudou) await salvarCookieSessao(ping.cookie)  // portal rotacionou
      await marcarKeepalive('ok')
      await zerarFalhas()
      return { alive: true, cookieRotacionado: !!ping.cookieMudou }
    }
    if (estado === 'expirada') {
      // Antes de acusar expiração, tenta entrar de novo (SSO e depois o legado).
      const novo = await renovarSessao('keep-alive detectou expiração')
      if (novo) { await zerarFalhas(); return { alive: true, renovada: true } }

      // ⚠️ SÓ AVISA NA SEGUNDA FALHA SEGUIDA (~30 min caído). Em 21/10/2026 a
      // sessão caiu por minutos, o e-mail saiu e o sistema se reconectou sozinho
      // no tique seguinte — sem ninguém ser avisado de que voltou. Alarme que
      // dispara à toa e nunca diz "passou" ensina a ignorar o alarme.
      const falhas = await somarFalha()
      await marcarKeepalive('expirado')
      console.warn(`[km-keepalive] sessão TicketLog expirada (falha ${falhas} seguida)`)
      if (falhas === FALHAS_PARA_AVISAR) {
        await avisarSessaoCaiu('a sessão do portal expirou e a reconexão automática não resolveu')
      }
      return { alive: false, falhas }
    }
    // 'erro' = portal instável; NÃO marca expirado pra não dar falso alarme
    console.warn('[km-keepalive] portal instável (não conta como expiração)')
    return { erro: 'portal' }
  } catch (e) {
    console.warn('[km-keepalive] ping falhou (não conta como expiração):', e.message)
    return { erro: e.message }
  }
}

// POST /api/km/sync — baixa o relatório do portal (server-side, cookie guardado),
// atualiza a km dos veículos com leitura 'ok' e regrava o snapshot da subaba.
// Chamado pelo botão "Atualizar (online)" e pelo Railway Cron.
async function sync(req, res) {
  try {
    let cookie = await getSessaoCookie()
    if (!cookie) {
      cookie = await renovarSessao('sync sem sessão guardada')
      if (!cookie) {
        await marcarSync('sem_sessao')
        return res.status(401).json({ error: 'sessao_ausente' })
      }
    }

    const dias = req.body && req.body.dias ? parseInt(req.body.dias, 10) : undefined

    // Sessão expirada no meio do caminho → entra de novo e repete UMA vez.
    let buffer
    try {
      buffer = await ticketlog.baixarRelatorioKm({ cookie, dias })
    } catch (e) {
      if (e.status !== 401) throw e
      const novo = await renovarSessao('sync recebeu 401')
      if (!novo) throw e
      cookie = novo
      buffer = await ticketlog.baixarRelatorioKm({ cookie, dias })
    }
    if (buffer.cookieAtualizado) await salvarCookieSessao(buffer.cookieAtualizado)

    const leituras = parseRelatorio(buffer)
    const itens   = await montarItens(leituras)

    const atualizacoes = itens
      .filter(i => i.status === 'ok' && i.veiculo_id)
      .map(i => ({ veiculo_id: i.veiculo_id, km: i.km_novo, data_leitura: i.data_leitura, placa: i.placa }))

    const { atualizados, erros } = await gravarKm(atualizacoes, 'sync')
    await salvarSnapshotRelatorio(itens)
    await marcarSync('ok')

    res.json({
      ok:            true,
      atualizados,
      total:         itens.length,
      erros_count:   erros.length,
      atualizado_em: new Date().toISOString()
    })
  } catch (err) {
    if (err.status === 401) {
      // ⚠️ AQUI O AVISO SAI NA PRIMEIRA FALHA, de propósito — diferente do
      // keep-alive, que tolera uma queda curta. O sync roda 1x por dia: se ele
      // falhou, a quilometragem do dia NÃO atualizou, e isso não é passageiro.
      // A trava de repetição continua sendo o status anterior, então um alerta
      // já enviado pelo keep-alive não vira dois.
      const antes = await statusSessaoAnterior()
      await marcarSync('expirado')
      if (antes !== 'expirado') {
        await avisarSessaoCaiu('o sync não conseguiu baixar o relatório: sessão expirada')
      }
      return res.status(401).json({ error: 'sessao_expirada' })
    }
    await marcarSync('erro')
    res.status(500).json({ error: err.message })
  }
}

// POST /api/km/sessao — admin cola o cURL (Copy as cURL) ou a string de cookies
// da sessão do portal; extraímos o cookie, guardamos e testamos na hora.
async function salvarSessao(req, res) {
  try {
    const valor  = req.body && (req.body.valor || req.body.cookie || req.body.curl)
    const cookie = ticketlog.extrairCookie(valor)
    if (!cookie) {
      return res.status(400).json({ error: 'Não consegui extrair o cookie. Cole o comando cURL (Copy as cURL) da requisição do relatório, ou a string de cookies.' })
    }

    const expira = req.body && req.body.expira_em ? req.body.expira_em : null
    const { error } = await supabase.from('config_sistema')
      .update({ ticketlog_sessao: cookie, ticketlog_sessao_expira_em: expira })
      .eq('id', 1)
    if (error) throw error

    // Teste rápido (janela curta) só pra informar se a sessão está valendo.
    let testada = false, testeErro = null
    try {
      await ticketlog.baixarRelatorioKm({ cookie, dias: 7 })
      testada = true
    } catch (e) {
      testeErro = e.status === 401 ? 'sessao_invalida' : e.message
    }
    // Reconectou com sucesso → limpa os flags de expiração pra o aviso global sumir na hora.
    if (testada) {
      await marcarKeepalive('ok')
      try {
        await supabase.from('config_sistema').update({ km_sync_ultimo_status: 'ok' }).eq('id', 1)
      } catch (e) { /* resiliente */ }
    }
    res.json({ ok: true, testada, testeErro })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

// POST /api/km/login — entra no portal com as credenciais do ambiente e guarda a
// sessão. Serve para testar a configuração e para reconectar sem colar cURL.
async function loginAutomatico(_req, res) {
  if (!ticketlog.credenciaisPortal()) {
    return res.status(412).json({
      error: 'credenciais_ausentes',
      detalhe: 'Defina TICKETLOG_CODIGO, TICKETLOG_USUARIO e TICKETLOG_SENHA no Railway.'
    })
  }
  try {
    const { cookie } = await ticketlog.loginPortal()
    await salvarCookieSessao(cookie)
    await marcarKeepalive('ok')
    try { await supabase.from('config_sistema').update({ km_sync_ultimo_status: 'ok' }).eq('id', 1) } catch {}
    res.json({ ok: true, conectado: true })
  } catch (err) {
    res.status(err.status || 500).json({
      error: err.message,
      detalhe: err.detalhe || null,
      mensagem_portal: err.mensagem_portal || null,  // o texto que o portal mostrou
      http_login: err.http_login || null
    })
  }
}

// POST /api/km/sso — cria a sessão pela Conta Edenred, sem colar cURL e sem
// passar por tela de login. Serve para testar a configuração e para reconectar
// na hora. NUNCA devolve o token nem o cookie — só o resultado.
// POST /api/km/sso            → conecta com o código em uso (dia a dia)
// POST /api/km/sso?novo=1     → conecta com o código recém-colado no Railway.
//   É o teste que a pessoa roda DEPOIS de renovar: sem ele, o sistema usaria o
//   código antigo (que ainda vale alguns dias), responderia "conectado" e ela
//   iria embora achando que renovou.
async function loginSSO(req, res) {
  const novo = ['1', 'true', 'sim'].includes(String((req.query && req.query.novo) || '').toLowerCase())
  const refresh = await getRefreshSSO()
  if (!refresh) {
    return res.status(412).json({
      error: 'refresh_ausente',
      detalhe: 'Guarde o refresh token da Conta Edenred em TICKETLOG_SSO_REFRESH (Railway) ' +
               'ou em config_sistema.ticketlog_sso_refresh. Como capturar: COMO-CONECTAR-SSO-TICKETLOG.md'
    })
  }
  try {
    const r = await conectarSSO(novo)
    // `validade` devolve o vencimento DEPOIS da conexão: é a única forma de a
    // pessoa confirmar que a renovação pegou, sem precisar de outra chamada.
    res.json({
      ok: true, conectado: true,
      refresh_rotacionado: !!r.rotacionou, etapas_da_ponte: r.etapas,
      validade: await validadeSSO()
    })
  } catch (err) {
    res.status(err.status || 500).json({
      error: err.message,
      detalhe: err.detalhe || null,
      // true = uma PESSOA precisa refazer a captura no navegador (os ~90 dias venceram)
      refresh_expirado: !!err.expirado,
      // Retrato da travessia da ponte (só metadados) — ver sessaoViaSSO.
      diagnostico: err.diagnostico || null
    })
  }
}

// GET /api/km/sessao/status — a tela usa pra saber se pode oferecer "reconectar
// sozinho". Devolve também um diagnóstico das credenciais: só PRESENÇA (nunca
// valores) e os nomes de env que começam com TICKETLOG_, pra pegar erro de
// digitação na variável do Railway.
async function statusSessao(_req, res) {
  try {
    const cookie = await getSessaoCookie()
    const refresh = await getRefreshSSO()
    const preenchida = n => !!(process.env[n] || '').trim()
    res.json({
      sessao_configurada: !!cookie,
      // A via que realmente sustenta a automação hoje (Conta Edenred, ~90 dias).
      sso_configurado: !!refresh,
      // Diagnóstico do QUE foi colado — NUNCA o valor. Existe porque o SSO
      // responde `invalid_grant` tanto para "token já rotacionado" quanto para
      // "colaram o campo errado", e sem isto os dois casos ficam iguais na tela.
      // O erro mais provável é colar o access_token/id_token (começam com "ey")
      // em vez do refresh_token, ou trazer junto as aspas do JSON.
      // Quando o ciclo de ~90 dias começou e quanto falta — é o que a tela mostra
      // para ninguém ser pego de surpresa (e o e-mail avisa antes de vencer).
      sso_validade: await validadeSSO(),
      sso_refresh_formato: refresh ? {
        tamanho:    refresh.length,
        parece_jwt: /^ey[A-Za-z0-9_-]/.test(refresh),  // colou access_token/id_token por engano
        tem_aspas:  /["']/.test(refresh),              // veio com as aspas do JSON
        tem_espaco: /\s/.test(refresh)                 // veio quebrado/com espaço
      } : null,
      login_automatico: !!ticketlog.credenciaisPortal(),
      ultimo_status: await statusSessaoAnterior(),
      credenciais: {
        TICKETLOG_CODIGO:      preenchida('TICKETLOG_CODIGO'),
        TICKETLOG_USUARIO:     preenchida('TICKETLOG_USUARIO'),
        TICKETLOG_SENHA:       preenchida('TICKETLOG_SENHA'),
        TICKETLOG_SSO_REFRESH: preenchida('TICKETLOG_SSO_REFRESH')
      },
      variaveis_ticketlog_no_ambiente: Object.keys(process.env).filter(k => /^TICKETLOG/i.test(k)).sort()
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

module.exports = {
  preview, aplicar, gravarKm, listarTicketlog, sync, salvarSessao, manterSessaoViva,
  parseRelatorio, loginAutomatico, statusSessao, loginSSO
}
