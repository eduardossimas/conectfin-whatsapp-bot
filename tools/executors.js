/**
 * Executores das Tools - Implementação real das ações
 * Cada tool chama os services necessários e retorna resultado formatado
 */

import dayjs from "dayjs";
import timezone from "dayjs/plugin/timezone.js";
import utc from "dayjs/plugin/utc.js";
import isBetween from "dayjs/plugin/isBetween.js";
import 'dayjs/locale/pt-br.js';
import dbService from "../services/database-service.js";
import { 
  getAllUserCategorias,
  getLancamentosParaFluxoCaixa
} from "../services/database-service.js";
import { findBestCategory } from "../services/ai-service.js";
import { formatCurrency, formatDate } from "../utils/helpers.js";
import { validateToolParams, getMissingParamsMessage } from "./definitions.js";
import { gerarGraficoFluxoCaixa } from "../services/chart-service-svg.js";
import { sendWhatsAppImage } from "../services/whatsapp-service-unified.js";
import { setPending, getPending, clearPending, setPendingChoice, getPendingChoice, clearPendingChoice } from "../services/pending-transaction.js";

// Configurar dayjs com plugins
dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.extend(isBetween);
dayjs.locale('pt-br');

/**
 * Executor principal - roteia para a função correta
 * 
 * @param {string} toolName - Nome da tool
 * @param {Object} params - Parâmetros da tool
 * @param {Object} context - Contexto (user, from, etc)
 * @returns {Promise<{ success: boolean, data?: any, error?: string, message?: string, sendImage?: boolean }>}
 */
export async function executeTool(toolName, params, context) {
  console.log(`🔧 [TOOL-EXECUTOR] Executando tool: ${toolName}`);
  console.log(`📦 [TOOL-EXECUTOR] Parâmetros:`, JSON.stringify(params, null, 2));
  
  // Validar parâmetros antes de executar
  const validation = validateToolParams(toolName, params);
  
  if (!validation.valid) {
    console.log(`⚠️ [TOOL-EXECUTOR] Validação falhou:`, validation);
    
    if (validation.missing.length > 0) {
      return {
        success: false,
        error: "missing_params",
        missing: validation.missing,
        message: getMissingParamsMessage(toolName, validation.missing)
      };
    }
    
    return {
      success: false,
      error: "validation_error",
      errors: validation.errors,
      message: `Erro de validação: ${validation.errors.join(", ")}`
    };
  }
  
  // Rotear para executor específico
  const executors = {
    create_transaction: executeCreateTransaction,
    get_payables: executeGetPayables,
    get_receivables: executeGetReceivables,
    get_cashflow: executeGetCashflow,
    get_dre: executeGetDRE,
    list_transactions: executeListTransactions,
    analyze_cashflow: executeAnalyzeCashflow,
    pay_transaction: executePayTransaction,
  };
  
  const executor = executors[toolName];
  
  if (!executor) {
    return {
      success: false,
      error: "unknown_tool",
      message: `Tool "${toolName}" não existe ou não está implementada`
    };
  }
  
  try {
    const result = await executor(params, context);
    console.log(`✅ [TOOL-EXECUTOR] Tool ${toolName} executada com sucesso`);
    return result;
  } catch (error) {
    console.error(`❌ [TOOL-EXECUTOR] Erro ao executar ${toolName}:`, error.message);
    return {
      success: false,
      error: "execution_error",
      message: `Erro ao executar: ${error.message}`
    };
  }
}

// ========================= EXECUTORES ESPECÍFICOS =========================

/**
 * Inicia a criação do lançamento e solicita a conta bancária.
 */
async function executeCreateTransaction(params, context) {
  const { user } = context;

  const accounts = await dbService.getUserAccounts(user.id);
  if (!accounts.length) {
    return {
      success: false,
      error: "no_bank",
      message: "Você ainda não tem nenhuma conta bancária configurada no ConectFin. Cadastre uma conta no sistema para registrar lançamentos."
    };
  }

  setPending(user.id, {
    flow: "create_transaction",
    step: "bank",
    data: params,
    accounts
  });

  const accountOptions = accounts
    .map((account, index) => `${index + 1}. ${account.nome_banco}`)
    .join("\n");

  return {
    success: true,
    message: `Em qual conta bancária devo registrar esse lançamento?\n\n${accountOptions}\n\nResponda com o número ou o nome da conta.`
  };
}

async function actuallyCreateTransaction(params, context) {
  const { user } = context;

  const tipo = params.tipo; // "receita" ou "despesa"
  const descricao = params.descricao;
  const valor = Number(params.valor);
  const data_competencia = params.data_competencia || dayjs.tz(dayjs(), "America/Sao_Paulo").format("YYYY-MM-DD");
  const data_pagamento = params.data_pagamento || null;
  const data_vencimento = params.data_vencimento || null;
  const id_banco = params.id_banco;
  const recurrence_end_date = params.recurrence_end_date || null;
  
  // Buscar categorias
  const allCategorias = await getAllUserCategorias(user.id, tipo);
  
  if (!allCategorias || allCategorias.length === 0) {
    return {
      success: false,
      error: "no_categories",
      message: `Você não tem categorias de ${tipo} cadastradas. Por favor, acesse o ConectFin e cadastre algumas categorias.`
    };
  }
  
  // Assistente escolhe melhor categoria
  let id_categoria = null;
  const baseCategoria = params.categoria_sugerida || params.descricao;
  
  if (baseCategoria) {
    const nomeCategoria = await findBestCategory(baseCategoria, allCategorias);
    const categoriaEscolhida = allCategorias.find(cat => 
      cat.nome.toLowerCase() === nomeCategoria?.toLowerCase()
    );
    if (categoriaEscolhida) {
      id_categoria = categoriaEscolhida.id;
    }
  }

  if (!id_categoria) {
    console.warn(`⚠️ [CREATE-TRANSACTION] Não foi possível sugerir categoria para "${descricao}". Usando primeira categoria disponível.`);
    id_categoria = allCategorias[0]?.id;
  }
  
  const categoriaUsada = allCategorias.find(c => c.id === id_categoria);
  
  // Criar lançamento
  const lancamento = await dbService.createTransaction(user.id, {
    tipo_lancamento: tipo,
    descricao: descricao,
    valor_lancamento: valor,
    data_competencia: data_competencia,
    data_pagamento: data_pagamento,
    data_vencimento: data_vencimento,
    id_banco: id_banco,
    id_categoria: id_categoria,
    recurrence_end_date
  });
  
  let statusPagamento = "";
  if (data_pagamento) {
    statusPagamento = tipo === "receita" ? "✅ Recebido" : "✅ Pago";
  } else if (data_vencimento) {
    statusPagamento = `📅 Vence em ${formatDate(data_vencimento)}`;
  } else {
    statusPagamento = "⏳ Pendente";
  }
  
  const tipoEmoji = tipo === "receita" ? "💚" : "🔴";
  const tipoLabel = tipo === "receita" ? "Receita" : "Despesa";
  const valorFormatado = formatCurrency(valor);
  const dataFormatada = formatDate(data_competencia);

  const message = `${tipoEmoji} *${tipoLabel} registrada!*

📝 ${descricao}
💰 ${valorFormatado}
📅 ${dataFormatada}
🏦 ${params.nome_conta_bancaria}
📂 ${categoriaUsada?.nome || "Categoria"}
${statusPagamento}
${recurrence_end_date ? `🔁 Recorrente até ${formatDate(recurrence_end_date)}` : ""}`;
  
  return {
    success: true,
    data: {
      id: lancamento.id,
      tipo,
      descricao,
      valor,
      categoria: categoriaUsada?.nome
    },
    message
  };
}

function normalizeReply(value) {
  return String(value || "")
    .trim()
    .toLocaleLowerCase("pt-BR")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function resolveBankAccount(reply, accounts) {
  const numericChoice = reply.match(/^\s*(\d+)(?:\s*[.)-].*)?\s*$/);
  if (numericChoice) {
    return accounts[Number(numericChoice[1]) - 1] || null;
  }

  const normalizedReply = normalizeReply(reply);
  const matches = accounts.filter((account) => {
    const name = normalizeReply(account.nome_banco);
    return normalizedReply === name || normalizedReply.includes(name);
  });

  return matches.length === 1 ? matches[0] : null;
}

function parseYesNo(reply) {
  const normalizedReply = normalizeReply(reply);
  if (/^(sim|s|isso|correto|e|claro|com certeza)\b/.test(normalizedReply)) return true;
  if (/^(nao|n|negativo|de jeito nenhum)\b/.test(normalizedReply)) return false;
  return null;
}

function parseDate(reply) {
  const match = String(reply || "").match(/\b(\d{4}-\d{2}-\d{2}|\d{2}\/\d{2}\/\d{4})\b/);
  if (!match) return null;

  const date = match[1].includes("/")
    ? `${match[1].slice(6, 10)}-${match[1].slice(3, 5)}-${match[1].slice(0, 2)}`
    : match[1];
  const parsed = dayjs(date);
  return parsed.isValid() && parsed.format("YYYY-MM-DD") === date ? date : null;
}

function createTransactionResult(data, context) {
  clearPending(context.user.id);
  return actuallyCreateTransaction(data, context);
}

export async function handlePendingTransactionReply(user, reply, context) {
  const pending = getPending(user.id);
  if (pending?.flow !== "create_transaction") return null;

  const normalizedReply = normalizeReply(reply);
  if (/^(cancelar|cancela|desistir|deixa pra la|pare)$/.test(normalizedReply)) {
    clearPending(user.id);
    return { success: true, message: "Tudo bem, cancelei o lançamento." };
  }

  if (pending.step === "bank") {
    const account = resolveBankAccount(reply, pending.accounts);
    if (!account) {
      setPending(user.id, pending);
      return {
        success: true,
        message: "Não identifiquei essa conta. Responda com o número ou o nome de uma das contas:\n\n" +
          pending.accounts.map((item, index) => `${index + 1}. ${item.nome_banco}`).join("\n")
      };
    }

    pending.step = "recurrence";
    pending.data.id_banco = account.id;
    pending.data.nome_conta_bancaria = account.nome_banco;
    setPending(user.id, pending);
    return {
      success: true,
      message: "Esse lançamento é recorrente? Responda *sim* ou *não*."
    };
  }

  if (pending.step === "recurrence") {
    const isRecurring = parseYesNo(reply);
    if (isRecurring === null) {
      setPending(user.id, pending);
      return {
        success: true,
        message: "Não consegui identificar. Esse lançamento é recorrente? Responda *sim* ou *não*."
      };
    }

    if (!isRecurring) {
      return createTransactionResult(pending.data, context);
    }

    pending.step = "recurrence_end_date";
    setPending(user.id, pending);
    return {
      success: true,
      message: "Qual é a data da última parcela? Informe no formato DD/MM/AAAA."
    };
  }

  if (pending.step === "recurrence_end_date") {
    const recurrenceEndDate = parseDate(reply);
    const competenceDate = pending.data.data_competencia ||
      dayjs.tz(dayjs(), "America/Sao_Paulo").format("YYYY-MM-DD");

    if (!recurrenceEndDate || recurrenceEndDate <= competenceDate) {
      setPending(user.id, pending);
      return {
        success: true,
        message: `Informe uma data válida posterior a ${formatDate(competenceDate)}, no formato DD/MM/AAAA.`
      };
    }

    pending.data.recurrence_end_date = recurrenceEndDate;
    return createTransactionResult(pending.data, context);
  }

  clearPending(user.id);
  return null;
}

/**
 * Lista contas a pagar (despesas pendentes)
 */
export async function executeGetPayables(params, context) {
  const { user } = context;
  const limit = params.limit || 20;
  
  const pageSize = 100;
  const transactions = [];
  let page = 1;
  while (true) {
    const pageTransactions = await dbService.getTransactions(user.id, {
      type: 'despesa',
      page,
      limit: pageSize
    });
    if (!Array.isArray(pageTransactions)) {
      throw new Error("A API retornou uma lista inválida de transações");
    }
    transactions.push(...pageTransactions);
    if (pageTransactions.length < pageSize) break;
    page += 1;
  }
  
  // Filtrar apenas pendentes (sem data_pagamento) E que sejam despesas
  const pendentes = transactions.filter(t => !t.data_pagamento && t.tipo_lancamento === 'despesa');
  
  if (!pendentes || pendentes.length === 0) {
    return {
      success: true,
      data: { count: 0, items: [] },
      message: "🎉 Ótima notícia! Você não tem contas a pagar no momento."
    };
  }
  
  // Calcular total
  const total = pendentes.reduce((sum, t) => sum + Number(t.valor || 0), 0);
  
  // Formatar lista
  const lista = pendentes.slice(0, 10).map((t, i) => {
    const vencimento = t.data_vencimento ? formatDate(t.data_vencimento) : "Sem vencimento";
    const valor = formatCurrency(t.valor);
    const atrasado = t.data_vencimento && dayjs(t.data_vencimento).isBefore(dayjs()) ? "⚠️" : "";
    return `${i + 1}. ${atrasado}${t.descricao} - ${valor} (${vencimento})`;
  }).join("\n");
  
  const message = `📋 *Contas a Pagar*

${lista}
${pendentes.length > 10 ? `\n... e mais ${pendentes.length - 10} contas` : ""}

💰 *Total:* ${formatCurrency(total)}`;
  
  return {
    success: true,
    data: { 
      count: pendentes.length, 
      total,
      items: pendentes 
    },
    message
  };
}

/**
 * Lista contas a receber (receitas pendentes)
 */
async function executeGetReceivables(params, context) {
  const { user } = context;
  const limit = params.limit || 20;
  
  // Buscar receitas sem data_pagamento
  const transactions = await dbService.getTransactions(user.id, {
    type: 'receita',
    limit: 100
  });
  
  // Filtrar apenas pendentes (sem data_pagamento) E que sejam receitas
  const pendentes = transactions.filter(t => !t.data_pagamento && t.tipo_lancamento === 'receita');
  
  if (!pendentes || pendentes.length === 0) {
    return {
      success: true,
      data: { count: 0, items: [] },
      message: "📭 Você não tem contas a receber pendentes no momento."
    };
  }
  
  // Calcular total
  const total = pendentes.reduce((sum, t) => sum + Number(t.valor || 0), 0);
  
  // Formatar lista
  const lista = pendentes.slice(0, 10).map((t, i) => {
    const vencimento = t.data_vencimento ? formatDate(t.data_vencimento) : "Sem vencimento";
    const valor = formatCurrency(t.valor);
    return `${i + 1}. ${t.descricao} - ${valor} (${vencimento})`;
  }).join("\n");
  
  const message = `📋 *Contas a Receber*

${lista}
${pendentes.length > 10 ? `\n... e mais ${pendentes.length - 10} contas` : ""}

💰 *Total a receber:* ${formatCurrency(total)}`;
  
  return {
    success: true,
    data: { 
      count: pendentes.length, 
      total,
      items: pendentes 
    },
    message
  };
}

/**
 * Gera fluxo de caixa COM GRÁFICO
 */
async function executeGetCashflow(params, context) {
  const { user, from, originalJid } = context;
  const sendTo = originalJid || from;
  
  // Determinar período
  const today = dayjs.tz(dayjs(), "America/Sao_Paulo");
  let mesInicio = today.startOf("month");
  let mesFim = today.endOf("month");
  
  // Se passou período específico, tentar interpretar
  if (params.periodo) {
    const periodoExtraido = extrairPeriodoDaMensagem(params.periodo);
    if (periodoExtraido) {
      mesInicio = periodoExtraido.mesInicio;
      mesFim = periodoExtraido.mesFim;
    }
  }

  if (params.start_date) mesInicio = dayjs(params.start_date).startOf("day");
  if (params.end_date) mesFim = dayjs(params.end_date).endOf("day");
  
  const periodo = { mesInicio, mesFim };
  const periodoLabel = mesInicio.format("MMMM/YYYY");
  
  console.log(`📊 [CASHFLOW-TOOL] Gerando fluxo de caixa para ${periodoLabel}`);
  
  // Buscar dados
  const { lancamentos, bancos } = await getLancamentosParaFluxoCaixa(user.id, mesFim.format("YYYY-MM-DD"));
  
  console.log(`📊 [CASHFLOW-TOOL] ${lancamentos.length} lançamentos, ${bancos.length} bancos`);
  
  // Verificar se há dados
  if (lancamentos.length === 0) {
    return {
      success: true,
      data: { count: 0 },
      message: `📊 *Fluxo de Caixa - ${periodoLabel}*\n\nNão foram encontrados lançamentos neste período.`
    };
  }
  
  // Filtrar lançamentos do mês
  const lancamentosMes = lancamentos.filter(l => {
    const data = l.data_pagamento 
      ? dayjs(l.data_pagamento).tz('America/Sao_Paulo')
      : dayjs(l.data_competencia).tz('America/Sao_Paulo');
    return data.isSame(mesInicio, 'month') && data.isSame(mesInicio, 'year');
  });
  
  // Calcular totais
  let receitas = 0;
  let despesas = 0;
  
  lancamentosMes.forEach(lanc => {
    const valor = parseFloat(lanc.valor || 0);
    if (lanc.tipo_lancamento === 'receita' || lanc.tipo_lancamento === 'income') {
      receitas += valor;
    } else if (lanc.tipo_lancamento === 'despesa' || lanc.tipo_lancamento === 'expense') {
      despesas += valor;
    }
  });
  
  const saldo = receitas - despesas;
  const saldoEmoji = saldo >= 0 ? "✅" : "❌";
  const saldoTexto = saldo >= 0 ? "Positivo" : "Negativo";
  
  // Gerar gráfico
  console.log('📈 [CASHFLOW-TOOL] Gerando gráfico...');
  let graficoBuffer;
  try {
    graficoBuffer = await gerarGraficoFluxoCaixa(lancamentos, periodo, bancos, null);
    console.log('✅ [CASHFLOW-TOOL] Gráfico gerado com sucesso');
  } catch (chartError) {
    console.error('❌ [CASHFLOW-TOOL] Erro ao gerar gráfico:', chartError.message);
    // Retornar apenas texto se falhar gráfico
    return {
      success: true,
      data: { receitas, despesas, saldo, transacoes: lancamentosMes.length },
      message: `📊 *Fluxo de Caixa - ${periodoLabel}*\n\n💚 Receitas: ${formatCurrency(receitas)}\n🔴 Despesas: ${formatCurrency(despesas)}\n${saldoEmoji} Saldo: ${formatCurrency(Math.abs(saldo))} (${saldoTexto})\n\n📈 Total de lançamentos: ${lancamentosMes.length}`
    };
  }
  
  // Montar mensagem de resumo
  const message = `📊 *Fluxo de Caixa - ${periodoLabel}*

💰 *Resumo Financeiro:*
├─ 💚 Receitas: ${formatCurrency(receitas)}
├─ 💸 Despesas: ${formatCurrency(despesas)}
└─ ${saldoEmoji} Saldo: ${formatCurrency(Math.abs(saldo))} (${saldoTexto})

📈 Total de lançamentos: ${lancamentosMes.length}

_Gráfico gerado em ${dayjs().tz('America/Sao_Paulo').format('DD/MM/YYYY HH:mm')}_`;
  
  // Enviar imagem diretamente (a tool envia a imagem)
  if (sendTo && graficoBuffer) {
    await sendWhatsAppImage(sendTo, graficoBuffer, message);
  }
  
  return {
    success: true,
    sendImage: true, // Flag para indicar que já enviou imagem
    data: {
      periodo: periodoLabel,
      receitas,
      despesas,
      saldo,
      transacoes: lancamentosMes.length
    },
    message: null // Não enviar mensagem de texto, já enviou imagem
  };
}

/**
 * Gera a Demonstração do Resultado do Exercício agrupada por categoria.
 */
export async function executeGetDRE(params = {}, context) {
  const { user } = context;
  const periodo = obterPeriodoRelatorio(params);
  const periodoLabel = periodo.mesInicio.format("MMMM/YYYY");
  const filters = {
    startDate: periodo.mesInicio.format("YYYY-MM-DD"),
    endDate: periodo.mesFim.format("YYYY-MM-DD")
  };

  const [receitasPorCategoria, despesasPorCategoria] = await Promise.all([
    dbService.getTransactionsByCategory(user.id, { ...filters, type: "receita" }),
    dbService.getTransactionsByCategory(user.id, { ...filters, type: "despesa" })
  ]);

  const receitas = normalizarCategorias(receitasPorCategoria);
  const despesas = normalizarCategorias(despesasPorCategoria);
  const receitaBruta = somarCategorias(receitas, "receita_bruta");
  const deducoes = somarCategorias([...receitas, ...despesas], "deducoes");
  const custos = somarCategorias(despesas, "custos");
  const despesasOperacionais = somarCategorias(despesas, "despesas_operacionais");
  const despesasFixas = somarCategorias(despesas, "despesas_fixas");
  const receitaLiquida = receitaBruta - deducoes;
  const resultado = receitaLiquida - custos - despesasOperacionais - despesasFixas;

  const message = `📊 *DRE - ${periodoLabel}*

💰 *Receita Bruta:* ${formatCurrency(receitaBruta)}
├─ (-) Deduções: ${formatCurrency(deducoes)}
└─ (=) *Receita Líquida:* ${formatCurrency(receitaLiquida)}

📉 (-) Custos: ${formatCurrency(custos)}
📋 (-) Despesas Operacionais: ${formatCurrency(despesasOperacionais)}
🏢 (-) Despesas Fixas: ${formatCurrency(despesasFixas)}

${resultado >= 0 ? "✅" : "❌"} (=) *Resultado:* ${formatCurrency(Math.abs(resultado))}${resultado < 0 ? " (prejuízo)" : " (lucro)"}`;

  return {
    success: true,
    data: {
      periodo: periodoLabel,
      receitaBruta,
      deducoes,
      receitaLiquida,
      custos,
      despesasOperacionais,
      despesasFixas,
      resultado
    },
    message
  };
}

function obterPeriodoRelatorio(params) {
  const hoje = dayjs.tz(dayjs(), "America/Sao_Paulo");
  let mesInicio = hoje.startOf("month");
  let mesFim = hoje.endOf("month");

  if (params.periodo) {
    const periodoExtraido = extrairPeriodoDaMensagem(params.periodo);
    if (periodoExtraido) {
      mesInicio = periodoExtraido.mesInicio;
      mesFim = periodoExtraido.mesFim;
    }
  }

  if (params.start_date) mesInicio = dayjs(params.start_date).startOf("day");
  if (params.end_date) mesFim = dayjs(params.end_date).endOf("day");
  return { mesInicio, mesFim };
}

function normalizarCategorias(resultado) {
  const itens = Array.isArray(resultado)
    ? resultado
    : resultado?.data || resultado?.categories || resultado?.categorias || [];

  return Array.isArray(itens) ? itens.map(item => ({
    nome: String(item.nome || item.categoria || item.category || item.category_name || item.name || "Sem categoria"),
    grupo: String(item.categoria_principal || item.grupo || item.group || item.tipo || "").toLowerCase(),
    tipo: String(item.tipo_lancamento || item.tipo || item.type || "").toLowerCase(),
    valor: Number(item.total ?? item.valor ?? item.amount ?? item.sum ?? item.total_value ?? 0)
  })) : [];
}

function somarCategorias(categorias, grupo) {
  return categorias
    .filter(categoria => classificarGrupoDRE(categoria) === grupo)
    .reduce((total, categoria) => total + categoria.valor, 0);
}

function classificarGrupoDRE(categoria) {
  const texto = `${categoria.grupo} ${categoria.nome}`.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

  if (texto.includes("deduc") || texto.includes("devolu") || texto.includes("abatimento") || texto.includes("imposto sobre venda")) {
    return "deducoes";
  }
  if (texto.includes("custo") || texto.includes("materia-prima") || texto.includes("materia prima") || texto.includes("cpv") || texto.includes("csp")) {
    return "custos";
  }
  if (texto.includes("fixa")) {
    return "despesas_fixas";
  }
  if (categoria.grupo.includes("receita") || categoria.grupo.includes("income") || categoria.tipo === "receita" || categoria.tipo === "income") {
    return "receita_bruta";
  }
  return "despesas_operacionais";
}

export async function executePayTransaction(params, context) {
  const { user } = context;

  const descricao = params.descricao;
  const tipo = params.tipo || null;
  const valor = params.valor != null ? Number(params.valor) : null;
  const data_pagamento = params.data_pagamento || dayjs.tz(dayjs(), "America/Sao_Paulo").format("YYYY-MM-DD");


  // === RAMO DE ESCOLHA (usuário respondeu um número) ===
if (params.indice != null) {
  const candidatos = getPendingChoice(user.id);
  if (!candidatos) {
    console.log(`⚠️ [PAY] Lista de escolha inexistente/expirada, tentando matching por descrição`);
  } else {
    const alvo = candidatos[params.indice - 1];
    if (!alvo) {
      return { success: false, error: "invalid_indice",
        message: `Escolha um número entre 1 e ${candidatos.length}.` };
    }
    if (alvo.criarNova) {
      clearPendingChoice(user.id);
      return {
        success: false,
        error: "create_new_request",
        descricao: alvo.descricao,
        tipo: tipo,
        message: `Certo! Vou iniciar a criação da nova conta "${alvo.descricao}".`
      };
    }
    const aindaPendente = await verificarAindaPendente(user.id, alvo.id);
    clearPendingChoice(user.id);
    if (!aindaPendente) {
      return { success: false, error: "already_paid",
        message: `A conta "${alvo.descricao}" já consta como paga no sistema.` };
    }
    return marcarComoPaga(alvo, user.id, data_pagamento);
  }
}
  
  // Buscar transação pendente correspondente
  const transactions = await dbService.getTransactions(user.id, { limit: 100 });
  const pendentes = (transactions || []).filter(t => {
    if (t.data_pagamento) return false; // Já paga
    if(tipo && t.tipo_lancamento !== tipo) return false;
    return true;});

  if (pendentes.length === 0) {
    return {
      success: false,
      error: "no_pending",
      message: "Não há transações pendentes. Quer que eu crie uma nova transação?"
    };
  }

  // Normalizar descrição para busca e pontuar cada candidato por similaridade
  const alvo = normalizarTexto(descricao);
  const scored = pendentes
  .map(t => ({ t, score: calcularScore(t, alvo, valor) }))
  .sort((a,b) => b.score-a.score);

  const melhor=scored[0];

  //Sem candidatos com bom score, sugerir nova transação
  if(melhor.score < 0.4){
    const lista = pendentes.slice(0, 5).map((t, i) =>
      `${i + 1}. ${t.descricao} - ${formatCurrency(t.valor)}${t.data_vencimento ? ` (vence ${formatDate(t.data_vencimento)})` : ''}`).join("\n");
    const criarIndice = pendentes.length + 1;
    setPendingChoice(user.id, [...pendentes, { criarNova: true, descricao }]);
    return {
      success: false,
      error: "no_match",
      message: `Não encontrei nenhuma pendente com "${descricao}".\n\nSuas contas a ${tipo === 'receita' ? 'receber' : 'pagar'}:\n${lista}\n${criarIndice}. ✨ Criar nova transação "${descricao}"\n\nResponda com o número correspondente.`
    };
  }

  // Perguntar sobre candidatos parecidos
  const empatados = scored.filter(s => s.score >= 0.4 && Math.abs(s.score - melhor.score) < 0.05);
  if (empatados.length > 1) {
    const lista = empatados.slice (0, 5).map((s, i) => 
      `${i + 1}. ${s.t.descricao} - ${formatCurrency(s.t.valor)}${s.t.data_vencimento ? ` (vence ${formatDate(s.t.data_vencimento)})` : ''}`).join("\n");
    setPendingChoice(user.id, empatados.map(s => s.t));
    return {
      success: false,
      error: "multiple_matches",
      message: `Encontrei mais de uma transação que combina com "${descricao}":\n\n${lista}\n
      \nQual delas você quer ${tipo === 'receita' ? 'receber' : 'pagar'}? Responda com o número correspondente (1-${empatados.length})`
    };
  }

  //Caso de match único, marcar como pago
  const alvoTransacao = melhor.t;
  await dbService.updateTransaction(alvoTransacao.id, user.id, {
    id_banco: alvoTransacao.id_banco, 
    id_categoria: alvoTransacao.id_categoria, 
    descricao: alvoTransacao.descricao, 
    valor: Number(alvoTransacao.valor),
    tipo_lancamento: alvoTransacao.tipo_lancamento,
    data_competencia: alvoTransacao.data_competencia,
    data_lancamento: alvoTransacao.data_lancamento,
    data_vencimento: alvoTransacao.data_vencimento,
    data_pagamento: data_pagamento
  });

  const ehReceita = alvoTransacao.tipo_lancamento === 'receita';
  const verbo = ehReceita ? 'Recebida' : 'Paga';
  const emoji = ehReceita ? '💚' : '🔴';

  return marcarComoPaga(alvoTransacao, user.id, data_pagamento);
}

async function marcarComoPaga(transacao, userID, data_pagamento) {
  await dbService.updateTransaction(transacao.id, userID, {
    id_banco: transacao.id_banco,
    id_categoria: transacao.id_categoria,
    descricao: transacao.descricao,
    valor: Number(transacao.valor),
    tipo_lancamento: transacao.tipo_lancamento,
    data_competencia: transacao.data_competencia,
    data_lancamento: transacao.data_lancamento,
    data_vencimento: transacao.data_vencimento,
    data_pagamento: data_pagamento
  });

  const ehReceita = transacao.tipo_lancamento === 'receita';
  const verbo = ehReceita ? 'Recebida' : 'Paga';
  const emoji = ehReceita ? '💚' : '🔴';

  return {
    success: true,
    data: {id: transacao.id, descricao: transacao.descricao, valor: transacao.valor, data_pagamento: data_pagamento},
    message: `${emoji} *${transacao.descricao}* marcada como ${verbo} em ${formatDate(data_pagamento)}.\n
    \nEla não aparece mais em ${ehReceita ? "contas a receber" : "contas a pagar"}.`
  };
}

async function verificarAindaPendente(userID, transactionID) {
  const transactions = await dbService.getTransactions(userID, {limit: 100});
  return (transactions || []).some(t => t.id === transactionID && !t.data_pagamento);
}

function calcularScore(transacao, alvo, valor) {
  const desc = normalizarTexto(transacao.descricao);
  if (!desc || !alvo) return 0;
  if (desc === alvo) return 1;
  if (desc.includes(alvo) || alvo.includes(desc)) return 0.9;
  
  //Palavras padrões para evitar match falho
  const stopwords = new Set(["conta","de","da","do","das","pagar","paguei","pagamento","valor","hoje","agora","minhas","minha","o","a","em","para"]);
  const tokenAlvo = alvo.split(' ').filter(t => t.length > 2 && !stopwords.has(t));
  const tokenDesc = desc.split(' ').filter(t => t.length > 2 && !stopwords.has(t));
  if (tokenAlvo.length === 0) return 0;

  const iguais = tokenAlvo.filter(t => tokenDesc.includes(t)).length;
  let score = iguais / tokenAlvo.length;

  if(valor != null && transacao.valor != null){
    if(Math.abs(transacao.valor - valor) < 0.01) score += 0.25;
    else if (score > 0.5) score -= 0.2;
  }
  return Math.min(score, 1);
}

/**
 * Extrai período de uma mensagem em linguagem natural
 */
function extrairPeriodoDaMensagem(mensagem) {
  if (!mensagem) return null;
  
  const texto = mensagem.toLowerCase().trim();
  let dataBase = dayjs().tz('America/Sao_Paulo');
  
  // Meses em português
  const mesesNomes = [
    'janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho',
    'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'
  ];
  
  for (let i = 0; i < mesesNomes.length; i++) {
    const nomeMes = mesesNomes[i];
    if (texto.includes(nomeMes)) {
      // Tentar encontrar ano
      const regexAno = new RegExp(`${nomeMes}\\s*(?:de\\s*)?(\\d{4})`, 'i');
      const matchAno = texto.match(regexAno);
      
      if (matchAno && matchAno[1]) {
        const ano = parseInt(matchAno[1]);
        dataBase = dayjs().tz('America/Sao_Paulo').year(ano).month(i).date(1);
      } else {
        dataBase = dayjs().tz('America/Sao_Paulo').month(i).date(1);
      }
      
      return {
        mesInicio: dataBase.startOf('month'),
        mesFim: dataBase.endOf('month')
      };
    }
  }
  
  // Tentar formato numérico (MM/YYYY)
  const regexNumerico = /(\d{1,2})[\/-](\d{4})/;
  const matchNumerico = texto.match(regexNumerico);
  
  if (matchNumerico) {
    const mes = parseInt(matchNumerico[1]);
    const ano = parseInt(matchNumerico[2]);
    
    if (mes >= 1 && mes <= 12) {
      dataBase = dayjs().tz('America/Sao_Paulo').year(ano).month(mes - 1).date(1);
      return {
        mesInicio: dataBase.startOf('month'),
        mesFim: dataBase.endOf('month')
      };
    }
  }
  
  // Verificar "mês passado", "último mês"
  if (texto.includes('mês passado') || texto.includes('último mês') || texto.includes('mes passado')) {
    dataBase = dayjs().tz('America/Sao_Paulo').subtract(1, 'month');
    return {
      mesInicio: dataBase.startOf('month'),
      mesFim: dataBase.endOf('month')
    };
  }
  
  return null; // Usar mês atual
}

/**
 * Analisa fluxo de caixa com insights
 */
async function executeAnalyzeCashflow(params, context) {
  const { user } = context;
  
  // Primeiro, buscar os dados do fluxo
  const cashflowResult = await executeGetCashflow(params, context);
  
  if (!cashflowResult.success) {
    return cashflowResult;
  }
  
  const { receitas, despesas, saldo, transacoes } = cashflowResult.data;
  
  // Gerar insights
  const insights = [];
  
  // Análise do saldo
  if (saldo < 0) {
    insights.push("⚠️ *Atenção:* Suas despesas estão maiores que suas receitas neste período. Considere revisar gastos não essenciais.");
  } else if (saldo > 0 && receitas > 0) {
    const taxaPoupanca = ((saldo / receitas) * 100).toFixed(1);
    if (taxaPoupanca >= 20) {
      insights.push(`✨ *Excelente!* Você está guardando ${taxaPoupanca}% da sua receita. Continue assim!`);
    } else if (taxaPoupanca >= 10) {
      insights.push(`👍 *Bom!* Você está guardando ${taxaPoupanca}% da sua receita. Tente aumentar para 20%.`);
    } else {
      insights.push(`💡 *Dica:* Você está guardando apenas ${taxaPoupanca}% da sua receita. O ideal é pelo menos 20%.`);
    }
  }
  
  // Análise de volume de transações
  if (transacoes < 5) {
    insights.push("📝 *Poucos lançamentos este mês.* Lembre-se de registrar todas as suas movimentações para ter uma visão completa.");
  }
  
  // Proporção despesas/receitas
  if (receitas > 0) {
    const proporcao = (despesas / receitas) * 100;
    if (proporcao > 90) {
      insights.push("🔍 *Análise:* Suas despesas representam mais de 90% da sua receita. Considere criar um orçamento para controlar melhor os gastos.");
    }
  }
  
  const message = `📊 *Análise do Fluxo de Caixa*

${cashflowResult.message}

---

*💡 Insights:*

${insights.length > 0 ? insights.join("\n\n") : "✅ Suas finanças parecem equilibradas. Continue acompanhando regularmente!"}

---

*Dicas gerais:*
• Registre todos os gastos, mesmo os pequenos
• Revise suas categorias mensalmente
• Estabeleça metas de economia`;
  
  return {
    success: true,
    data: {
      ...cashflowResult.data,
      insights
    },
    message
  };
}

/**
 * Lista lançamentos detalhados do período
 */
async function executeListTransactions(params, context) {
  const { user } = context;
  
  // Determinar período
  const today = dayjs.tz(dayjs(), "America/Sao_Paulo");
  let startDate = today.startOf("month").format("YYYY-MM-DD");
  let endDate = today.endOf("month").format("YYYY-MM-DD");
  let periodoLabel = today.format("MMMM/YYYY");
  
  // Se passou período específico, tentar interpretar
  if (params.periodo) {
    const periodoExtraido = extrairPeriodoDaMensagem(params.periodo);
    if (periodoExtraido) {
      startDate = periodoExtraido.mesInicio.format("YYYY-MM-DD");
      endDate = periodoExtraido.mesFim.format("YYYY-MM-DD");
      periodoLabel = periodoExtraido.mesInicio.format("MMMM/YYYY");
    }
  }
  
  const limit = params.limit || 20;
  const tipoFiltro = params.tipo || "todos";
  
  console.log(`📋 [LIST-TRANSACTIONS] Buscando lançamentos de ${periodoLabel}`);
  
  // Buscar transações
  const transactions = await dbService.getTransactions(user.id, {
    startDate,
    endDate,
    limit: limit + 10 // Buscar um pouco mais para filtrar
  });
  
  // Filtrar por tipo se especificado
  let filtradas = transactions;
  if (tipoFiltro === "receita") {
    filtradas = transactions.filter(t => 
      t.tipo_lancamento === "receita" || t.tipo_lancamento === "income"
    );
  } else if (tipoFiltro === "despesa") {
    filtradas = transactions.filter(t => 
      t.tipo_lancamento === "despesa" || t.tipo_lancamento === "expense"
    );
  }
  
  // Filtrar pelo período
  filtradas = filtradas.filter(t => {
    const data = t.data_pagamento || t.data_competencia;
    if (!data) return false;
    return dayjs(data).isBetween(startDate, endDate, 'day', '[]');
  });
  
  if (!filtradas || filtradas.length === 0) {
    return {
      success: true,
      data: { count: 0, items: [] },
      message: `📋 *Lançamentos - ${periodoLabel}*\n\nNão foram encontrados lançamentos neste período.`
    };
  }
  
  // Ordenar por data (mais recente primeiro)
  filtradas.sort((a, b) => {
    const dataA = dayjs(a.data_pagamento || a.data_competencia);
    const dataB = dayjs(b.data_pagamento || b.data_competencia);
    return dataB.diff(dataA);
  });
  
  // Limitar quantidade
  const exibir = filtradas.slice(0, limit);
  
  // Calcular totais
  let totalReceitas = 0;
  let totalDespesas = 0;
  
  filtradas.forEach(t => {
    const valor = Number(t.valor || 0);
    if (t.tipo_lancamento === "receita" || t.tipo_lancamento === "income") {
      totalReceitas += valor;
    } else {
      totalDespesas += valor;
    }
  });
  
  // Formatar lista
  const lista = exibir.map((t, i) => {
    const emoji = (t.tipo_lancamento === "receita" || t.tipo_lancamento === "income") ? "💚" : "🔴";
    const valor = formatCurrency(t.valor);
    const data = formatDate(t.data_pagamento || t.data_competencia);
    const desc = t.descricao || "Sem descrição";
    return `${i + 1}. ${emoji} ${desc}\n     ${valor} • ${data}`;
  }).join("\n\n");
  
  // Título baseado no filtro
  let titulo = "Lançamentos";
  if (tipoFiltro === "receita") titulo = "Receitas";
  if (tipoFiltro === "despesa") titulo = "Despesas";
  
  let resumo = "";
  if (tipoFiltro === "todos") {
    resumo = `\n\n📊 *Resumo:*\n💚 Receitas: ${formatCurrency(totalReceitas)}\n🔴 Despesas: ${formatCurrency(totalDespesas)}\n${totalReceitas - totalDespesas >= 0 ? "✅" : "❌"} Saldo: ${formatCurrency(totalReceitas - totalDespesas)}`;
  } else if (tipoFiltro === "receita") {
    resumo = `\n\n💚 *Total:* ${formatCurrency(totalReceitas)}`;
  } else {
    resumo = `\n\n🔴 *Total:* ${formatCurrency(totalDespesas)}`;
  }
  
  const message = `📋 *${titulo} - ${periodoLabel}*

${lista}
${filtradas.length > limit ? `\n... e mais ${filtradas.length - limit} lançamentos` : ""}${resumo}`;
  
  return {
    success: true,
    data: {
      count: filtradas.length,
      items: exibir,
      totalReceitas,
      totalDespesas
    },
    message
  };
}

function normalizarTexto(texto = "") {
  return String(texto)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")            // remove acentos
    .replace(/[^a-z0-9\s]/g, " ")               // remove pontuação
    .replace(/\s+/g, " ")
    .trim();
}
