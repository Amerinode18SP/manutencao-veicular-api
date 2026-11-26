// ── utils/dataOrdem.js ──────────────────────────────────────────────────────
// A regra da data da ordem mora AQUI, num lugar só.
//
// REGRA: ordem de compra não acontece no futuro. A data pode ser hoje ou
// qualquer dia passado; depois de hoje, é recusada.
//
// POR QUE ISTO EXISTE: em 01/10/2026 três ordens da placa RTW3I08 foram
// cadastradas com data 29/10 — o mês digitado errado, quatro semanas à frente.
// Ninguém percebeu por quase dois meses, e o gasto ficou no mês errado no
// relatório da direção. O sistema aceitava 2027 sem reclamar.
//
// POR QUE NO FUSO DE BRASÍLIA: o Railway roda em UTC. Depois das 21h daqui, o
// UTC já virou o dia seguinte — comparar com a data UTC deixaria passar uma
// ordem lançada para amanhã durante toda a noite.
//
// ⚠️ NÃO DUPLICAR esta regra em outro arquivo. Ela é conferida em todos os
// caminhos que gravam data_ordem (ordem nova, edição, conversão de manutenção e
// importação de planilha), e duas cópias divergem em silêncio — a porta fechada
// num lugar continua aberta no outro. Foi o que já aconteceu neste sistema com
// a contagem de alugados.

const TZ = process.env.ALERTA_TZ || 'America/Sao_Paulo'

// Hoje no fuso de Brasília, como 'YYYY-MM-DD'. 'en-CA' já formata nessa ordem.
const hojeBR = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'
}).format(new Date())

// Só a parte da data, aceitando '2026-09-29' ou '2026-09-29T12:00:00Z'.
const soData = d => String(d == null ? '' : d).trim().slice(0, 10)

// Data depois de hoje? Texto vazio ou fora do formato devolve false: validar
// formato é de quem já faz isso (parseData) — aqui a pergunta é só "é futura?".
const dataFutura = d => {
  const s = soData(d)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  return s > hojeBR()
}

const erroDataFutura = d =>
  `Data da ordem no futuro (${soData(d).split('-').reverse().join('/')}). ` +
  `Uma ordem de compra não acontece depois de hoje (${hojeBR().split('-').reverse().join('/')}) — ` +
  `confira o mês e o ano.`

module.exports = { hojeBR, dataFutura, erroDataFutura }
