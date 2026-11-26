const supabase = require('../supabase')
// Regra da placa: um lugar só (ver o aviso em utils/placa.js).
const { normPlaca, placaValida, erroPlacaCom } = require('../utils/placa')
// Regra da data da ordem: um lugar só (ver o aviso em utils/dataOrdem.js).
const { dataFutura, erroDataFutura } = require('../utils/dataOrdem')

// Tenta operação; se Postgres reportar coluna ausente, refaz sem ela.
async function tentarSemColunaFaltante(payload, fn) {
  let r = await fn(payload)
  let p = payload
  while (r.error && /Could not find the '([^']+)' column/.test(r.error.message)) {
    const col = r.error.message.match(/Could not find the '([^']+)' column/)[1]
    if (!(col in p)) break
    p = { ...p }
    delete p[col]
    r = await fn(p)
  }
  return r
}

// ── Listar ordens (com filtros) ───────────────────────────────────────────────
async function listar(req, res) {
  try {
    const { status, categoria, placa, supervisor, origem, num_ordem, item,
            data_inicio, data_fim, page = 1, limit = 50 } = req.query

    let query = supabase
      .from('ordens')
      .select(`
        *,
        veiculo:veiculos(placa, localidade, km_atual, proxima_revisao),
        fornecedor:fornecedores(razao_social, cnpj)
      `, { count: 'exact' })
      .order('created_at', { ascending: false })
      .range((page - 1) * limit, page * limit - 1)

    if (status)      query = query.eq('status', status)
    if (categoria)   query = query.eq('categoria', categoria)
    if (origem)      query = query.eq('origem', origem)
    if (placa)       query = query.ilike('veiculos.placa', `%${placa}%`)
    if (num_ordem)   query = query.ilike('num_ordem', `%${num_ordem}%`)
    if (item)        query = query.ilike('item', `%${item}%`)
    if (data_inicio) query = query.gte('data_ordem', data_inicio)
    if (data_fim)    query = query.lte('data_ordem', data_fim)

    const { data, error, count } = await query
    if (error) throw error

    res.json({ data, total: count, page: Number(page), limit: Number(limit) })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

// ── Buscar ordem por ID ──────────────────────────────────────────────────────
async function buscarPorId(req, res) {
  try {
    const { data, error } = await supabase
      .from('ordens')
      .select(`*, veiculo:veiculos(*), fornecedor:fornecedores(*)`)
      .eq('id', req.params.id)
      .single()

    if (error) throw error
    if (!data) return res.status(404).json({ error: 'Ordem não encontrada' })

    res.json(data)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

// ── Criar ordem ──────────────────────────────────────────────────────────────
async function criar(req, res) {
  try {
    const {
      // veículo
      placa, localidade, km_atual, proxima_revisao, observacao_veiculo,
      // fornecedor
      fornecedor, cnpj, observacao_fornecedor,
      // ordem
      supervisor, num_ordem, link_ordem, nota_fiscal,
      data_ordem, categoria, item, valor_item, quantidade,
      observacao,
      status = 'Pendente', origem = 'Manual'
    } = req.body

    // 1. Upsert veículo
    // Criar ordem CRIA o veículo (upsert por placa). Placa errada aqui nasce
    // como veículo novo no cadastro — ver o aviso em utils/placa.js.
    if (!placaValida(placa)) return res.status(400).json({ error: erroPlacaCom(placa) })
    if (dataFutura(data_ordem)) return res.status(400).json({ error: erroDataFutura(data_ordem) })
    const veiculoPayload = { placa: normPlaca(placa), localidade, km_atual, proxima_revisao }
    if (observacao_veiculo !== undefined) veiculoPayload.observacao = observacao_veiculo
    const { data: veiculoData, error: veiculoErr } = await tentarSemColunaFaltante(
      veiculoPayload,
      p => supabase.from('veiculos').upsert(p, { onConflict: 'placa' }).select().single()
    )
    if (veiculoErr) throw veiculoErr

    // Data de revisão informada na OC também entra na agenda (fonte do alerta).
    if (proxima_revisao) {
      const { garantirRevisaoDaData } = require('./revisoesProgramadas')
      await garantirRevisaoDaData(veiculoData.id, veiculoData.placa, proxima_revisao)
    }

    // 2. Upsert fornecedor — Fase 2: respeita config bloquear_fornecedor_nao_homologado.
    //    Se a flag tiver ligada, qualquer OC com fornecedor inexistente OU nao homologado
    //    e rejeitada com 409 (precisa cadastrar/homologar antes).
    const cnpjLimpo = (cnpj || '').replace(/\D/g, '')
    const { data: cfg } = await supabase
      .from('config_sistema').select('bloquear_fornecedor_nao_homologado').eq('id', 1).single()
    if (cfg?.bloquear_fornecedor_nao_homologado) {
      const { data: existente } = await supabase
        .from('fornecedores').select('id, homologado').eq('cnpj', cnpjLimpo).maybeSingle()
      if (!existente) {
        return res.status(409).json({
          error: 'Fornecedor não cadastrado. Cadastre e homologue antes de criar a OC (regra ativa em Configurações).',
        })
      }
      if (!existente.homologado) {
        return res.status(409).json({
          error: 'Fornecedor não está homologado. Homologue antes de criar a OC (regra ativa em Configurações).',
        })
      }
    }
    const fornecedorPayload = { razao_social: fornecedor, cnpj: cnpjLimpo }
    if (observacao_fornecedor !== undefined) fornecedorPayload.observacao = observacao_fornecedor
    const { data: fornecedorData, error: fornecedorErr } = await tentarSemColunaFaltante(
      fornecedorPayload,
      p => supabase.from('fornecedores').upsert(p, { onConflict: 'cnpj' }).select().single()
    )
    if (fornecedorErr) throw fornecedorErr

    // 3. Inserir ordem
    const valor_total = (parseFloat(valor_item) || 0) * (parseInt(quantidade) || 1)

    const ordemPayload = {
      veiculo_id:    veiculoData.id,
      fornecedor_id: fornecedorData.id,
      supervisor, num_ordem, link_ordem, nota_fiscal,
      data_ordem, categoria, item,
      valor_item: parseFloat(valor_item) || 0,
      quantidade: parseInt(quantidade) || 1,
      valor_total,
      observacao: observacao || null,
      status, origem
    }
    const { data: ordemData, error: ordemErr } = await tentarSemColunaFaltante(
      ordemPayload,
      p => supabase.from('ordens').insert(p).select().single()
    )
    if (ordemErr) throw ordemErr

    res.status(201).json(ordemData)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

// ── Atualizar ordem ──────────────────────────────────────────────────────────
async function atualizar(req, res) {
  try {
    // Separar campos do veículo (prefixo _), fornecedor e campos da ordem
    const body = req.body
    const fornecedor             = body.fornecedor
    const cnpj                   = body.cnpj
    const observacao_fornecedor  = body.observacao_fornecedor
    const placa                  = body._placa       || body.placa
    const localidade             = body._localidade  || body.localidade
    const km_atual               = body._km_atual    !== undefined ? body._km_atual    : body.km_atual
    const proxima_revisao        = body._proxima_revisao !== undefined ? body._proxima_revisao : body.proxima_revisao
    const observacao_veiculo     = body.observacao_veiculo

    // Campos que vão para a tabela ordens (remover tudo que não é coluna de ordens)
    const camposOrdem = {}
    const colunasOrdem = ['supervisor','num_ordem','link_ordem','nota_fiscal','data_ordem','categoria','item','valor_item','quantidade','valor_total','status','origem','observacao']
    for (const col of colunasOrdem) {
      if (body[col] !== undefined) camposOrdem[col] = body[col]
    }
    // Vale na EDIÇÃO também: foi editando que a data errada seria consertada, e
    // seria editando que uma nova entraria.
    if (dataFutura(camposOrdem.data_ordem)) {
      return res.status(400).json({ error: erroDataFutura(camposOrdem.data_ordem) })
    }

    if (camposOrdem.valor_item !== undefined || camposOrdem.quantidade !== undefined) {
      const vi = parseFloat(camposOrdem.valor_item) || 0
      const qt = parseInt(camposOrdem.quantidade)   || 1
      camposOrdem.valor_total = vi * qt
    }

    // Buscar a ordem com dados atuais de veículo e fornecedor (para detectar troca real)
    const { data: ordemAtual } = await supabase
      .from('ordens')
      .select('veiculo_id, fornecedor_id, veiculo:veiculos(placa), fornecedor:fornecedores(cnpj)')
      .eq('id', req.params.id).single()

    // ── Veículo ───────────────────────────────────────────────────────────────
    // Se a placa mudou (diferente da atual), faz UPSERT por placa e troca o
    // veiculo_id desta ordem (evita renomear veículo compartilhado por outras ordens).
    // Se a placa é a mesma (ou ausente), só atualiza dados do veículo existente.
    if (ordemAtual) {
      const placaAtual = (ordemAtual.veiculo?.placa || '').toUpperCase().trim()
      // Trocar a placa da ordem também CRIA veículo (upsert adiante).
      if (placa && !placaValida(placa)) return res.status(400).json({ error: erroPlacaCom(placa) })
      const placaNova  = placa ? normPlaca(placa) : null
      const trocouVeiculo = placaNova && placaNova !== placaAtual

      if (trocouVeiculo) {
        const veiculoPayload = { placa: placaNova }
        if (localidade)                       veiculoPayload.localidade = localidade
        if (km_atual !== undefined)           veiculoPayload.km_atual = km_atual
        if (proxima_revisao !== undefined)    veiculoPayload.proxima_revisao = proxima_revisao || null
        if (observacao_veiculo !== undefined) veiculoPayload.observacao = observacao_veiculo || null
        const { data: novoVeic, error: vErr } = await tentarSemColunaFaltante(
          veiculoPayload,
          p => supabase.from('veiculos').upsert(p, { onConflict: 'placa' }).select().single()
        )
        if (vErr) throw vErr
        camposOrdem.veiculo_id = novoVeic.id
        if (proxima_revisao) {
          const { garantirRevisaoDaData } = require('./revisoesProgramadas')
          await garantirRevisaoDaData(novoVeic.id, novoVeic.placa, proxima_revisao)
        }
      } else if (ordemAtual.veiculo_id) {
        const veiculoUpdate = { updated_at: new Date().toISOString() }
        if (localidade)                       veiculoUpdate.localidade = localidade
        if (km_atual !== undefined)           veiculoUpdate.km_atual = km_atual
        if (proxima_revisao !== undefined)    veiculoUpdate.proxima_revisao = proxima_revisao || null
        if (observacao_veiculo !== undefined) veiculoUpdate.observacao = observacao_veiculo || null
        if (Object.keys(veiculoUpdate).length > 1) {
          await tentarSemColunaFaltante(veiculoUpdate, p =>
            supabase.from('veiculos').update(p).eq('id', ordemAtual.veiculo_id)
          )
        }
        if (proxima_revisao) {
          const { garantirRevisaoDaData } = require('./revisoesProgramadas')
          await garantirRevisaoDaData(ordemAtual.veiculo_id, placaAtual, proxima_revisao)
        }
      }

      // ── Fornecedor ─────────────────────────────────────────────────────────
      // Se o CNPJ mudou (diferente do atual), faz UPSERT por CNPJ e troca o
      // fornecedor_id desta ordem (evita renomear fornecedor compartilhado).
      // Se o CNPJ é o mesmo, só atualiza dados do fornecedor existente.
      const cnpjAtual = (ordemAtual.fornecedor?.cnpj || '').replace(/\D/g, '')
      const cnpjNovo  = cnpj ? cnpj.replace(/\D/g, '') : null
      const trocouFornecedor = cnpjNovo && cnpjNovo !== cnpjAtual

      if (trocouFornecedor) {
        const fornecedorPayload = { razao_social: fornecedor || '(sem nome)', cnpj: cnpjNovo }
        if (observacao_fornecedor !== undefined) fornecedorPayload.observacao = observacao_fornecedor || null
        const { data: novoForn, error: fErr } = await tentarSemColunaFaltante(
          fornecedorPayload,
          p => supabase.from('fornecedores').upsert(p, { onConflict: 'cnpj' }).select().single()
        )
        if (fErr) throw fErr
        camposOrdem.fornecedor_id = novoForn.id
      } else if (ordemAtual.fornecedor_id && (fornecedor || observacao_fornecedor !== undefined)) {
        const fornecedorUpdate = { updated_at: new Date().toISOString() }
        if (fornecedor) fornecedorUpdate.razao_social = fornecedor
        if (observacao_fornecedor !== undefined) fornecedorUpdate.observacao = observacao_fornecedor || null
        await tentarSemColunaFaltante(fornecedorUpdate, p =>
          supabase.from('fornecedores').update(p).eq('id', ordemAtual.fornecedor_id)
        )
      }
    }

    // Atualizar a própria ordem (com todos os campos, inclusive específicos do item)
    const { data, error } = await tentarSemColunaFaltante(
      { ...camposOrdem, updated_at: new Date().toISOString() },
      p => supabase.from('ordens').update(p).eq('id', req.params.id).select().single()
    )
    if (error) throw error

    // ── Propagar campos compartilhados às ordens "irmãs" (mesmo num_ordem) ───
    // Quando uma OC tem múltiplos itens cadastrados como ordens separadas, ao
    // editar uma delas os dados da CABEÇA da OC (placa, fornecedor, supervisor,
    // NF, data, status, observação, link) devem refletir em todas as demais.
    // Campos do ITEM (categoria, item, valor_item, quantidade, valor_total)
    // permanecem isolados na ordem editada.
    const COLUNAS_ITEM_ESPECIFICAS = ['categoria','item','valor_item','quantidade','valor_total']
    const camposCompartilhados = {}
    for (const k of Object.keys(camposOrdem)) {
      if (!COLUNAS_ITEM_ESPECIFICAS.includes(k)) camposCompartilhados[k] = camposOrdem[k]
    }
    const numOC = (data?.num_ordem || '').trim()
    let irmasAtualizadas = 0
    if (numOC && Object.keys(camposCompartilhados).length > 0) {
      const payloadIrmas = { ...camposCompartilhados, updated_at: new Date().toISOString() }
      const { data: irmas, error: irmaErr } = await tentarSemColunaFaltante(
        payloadIrmas,
        p => supabase.from('ordens')
          .update(p)
          .eq('num_ordem', numOC)
          .neq('id', req.params.id)
          .select('id')
      )
      if (irmaErr) throw irmaErr
      irmasAtualizadas = Array.isArray(irmas) ? irmas.length : 0
    }

    res.json({ ...data, _irmasAtualizadas: irmasAtualizadas })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

// ── Excluir ordem ────────────────────────────────────────────────────────────
async function excluir(req, res) {
  try {
    const { error } = await supabase
      .from('ordens')
      .delete()
      .eq('id', req.params.id)

    if (error) throw error
    res.json({ message: 'Ordem excluída com sucesso' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

// ── Atualizar só o status ────────────────────────────────────────────────────
async function atualizarStatus(req, res) {
  try {
    const { status } = req.body
    const statusValidos = ['Pendente', 'Em Preparação', 'Concluído', 'Cancelado']
    if (!statusValidos.includes(status))
      return res.status(400).json({ error: 'Status inválido' })

    const { data, error } = await supabase
      .from('ordens')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', req.params.id)
      .select()
      .single()

    if (error) throw error
    res.json(data)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

module.exports = { listar, buscarPorId, criar, atualizar, excluir, atualizarStatus }
