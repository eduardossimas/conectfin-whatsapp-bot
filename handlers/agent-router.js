/**
 * Agent Router - Novo sistema de roteamento baseado em Tools
 * 
 * Este router substitui o antigo message-router.js usando uma abordagem
 * mais inteligente onde a IA decide qual ação tomar através de tools.
 */

import { runAgent } from "../services/ai-service.js";
import { getUserByPhone, hasActiveSubscription } from "../services/database-service.js";
import { sendWhatsAppText, formatErrorMessage } from "../services/whatsapp-service-unified.js";
import { TOOLS, executeTool, handlePendingTransactionReply } from "../tools/index.js";
import { sleep } from "../utils/helpers.js";
import { config, isAllowedWhatsAppPhone, getPhoneVariants } from "../config/environment.js";
import BaileysClient from '../baileys-client.js';
import {
  addMessage,
  getConversationHistory,
  hasPaymentReminderBeenSent,
  markPaymentReminderSent,
} from "../services/conversation-memory.js";
import { polishAndSend } from "../services/message-polish-service.js";
import { isDuplicateIncomingMessage } from "../services/incoming-message-deduplication.js";
import { addDaysToDateKey, getCalendarDateKey } from "../services/reminder-date-utils.js";
import { createOneTimeNotificationGuard } from "../services/one-time-notification-guard.js";
import {
  endSupport,
  getSupportCustomerFromMessage,
  isWaitingForSupport,
  shouldAskDailyChoice,
  startAssistant,
  startSupport,
} from "../services/support-state.js";

const UNREGISTERED_USER_MESSAGE =
  "Bem-vindo ao ConectFin! 👋\n\n" +
  "Se você já é nosso cliente, cadastre seu número no sistema para que eu possa " +
  "dar respostas precisas com base nas suas informações.";
const SUBSCRIPTION_REQUIRED_MESSAGE =
  "⚠️ Sua conta não tem uma assinatura ativa ou o período de teste expirou.\n\n" +
  "Para continuar usando o assistente e o suporte pelo WhatsApp, regularize sua assinatura no ConectFin e envie uma nova mensagem.";

// Mantém os contatos não cadastrados já notificados durante a execução do bot.
const notifiedUnregisteredContacts = new Set();
const notifiedSupportContacts = new Set();
const notifyingSupportContacts = new Set();
const subscriptionRequiredNoticeGuard = createOneTimeNotificationGuard();
const DAILY_CHOICE_MESSAGE =
  "Olá! 👋\n\n" +
  "Se quiser falar com o suporte, escreva *suporte*.\n" +
  "Caso contrário, envie sua solicitação por aqui e eu ajudo com lançamentos e relatórios.";

export async function sendPaymentReminders(phone) {
  console.log(`🔔 [REMINDER] Verificando lembrete para ${phone}`);
  if (hasPaymentReminderBeenSent(phone)) {
    console.log(`⏭️ [REMINDER] Lembrete já enviado hoje para ${phone}`);
    return false;
  }

  const phoneVariants = getPhoneVariants(phone);
  let user = null;
  for (const variant of phoneVariants) {
    user = await getUserByPhone(variant);
    if (user) {
      phone = variant;
      break;
    }
  }

  if (!user) {
    console.warn(`⚠️ [REMINDER] Usuário não encontrado para ${phone}`);
    return false;
  }

  if (!(await hasActiveSubscription(user.id))) {
    console.log(`⏭️ [REMINDER] Assinatura inativa ou trial expirado para ${phone}`);
    return false;
  }

  const context = { user, from: phone, originalJid: phone };
  const result = await executeTool("get_payables", { limit: 100 }, context);
  if (!result.success) {
    throw new Error(result.message || "Não foi possível consultar contas a pagar");
  }

  const today = getCalendarDateKey(new Date(), config.PAYMENT_REMINDER_TIMEZONE);
  const limitDate = addDaysToDateKey(today, 7);
  const relevantItems = (result.data?.items || []).filter((item) => {
    const dueDate = getCalendarDateKey(item.data_vencimento, config.PAYMENT_REMINDER_TIMEZONE);
    if (!dueDate) return false;
    return dueDate <= limitDate;
  }).slice(0, 10);

  if (relevantItems.length === 0) {
    console.log(`✅ [REMINDER] Nenhuma conta vencida ou próxima do vencimento para ${phone}`);
    return false;
  }

  const list = relevantItems.map((item, index) =>
    `${index + 1}. ${item.descricao} — ${formatReminderCurrency(item.valor)} (vence ${formatReminderDate(item.data_vencimento)})`
  ).join("\n");
  const overdueCount = relevantItems.filter((item) =>
    getCalendarDateKey(item.data_vencimento, config.PAYMENT_REMINDER_TIMEZONE) < today
  ).length;
  const title = overdueCount
    ? `🔔 Lembrete: Você tem ${relevantItems.length} conta${relevantItems.length === 1 ? "" : "s"} vencendo nos próximos 7 dias ou vencida${relevantItems.length === 1 ? "" : "s"}:`
    : `🔔 Lembrete: Você tem ${relevantItems.length} conta${relevantItems.length === 1 ? "" : "s"} vencendo nos próximos 7 dias:`;

  const reminderMessage = `${title}\n${list}`;
  await sendWhatsAppText(phone, reminderMessage);
  addMessage(phone, "assistant", reminderMessage);
  markPaymentReminderSent(phone);
  console.log(`✅ [REMINDER] Lembrete enviado para ${phone}: ${relevantItems.length} conta(s)`);
  return true;
}

function formatReminderCurrency(value) {
  return Number(value || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function formatReminderDate(value) {
  const dateKey = getCalendarDateKey(value, config.PAYMENT_REMINDER_TIMEZONE);
  const [, month, day] = dateKey.split("-");
  return `${day}/${month}`;
}

function isSupportChoice(text = "") {
  const normalized = String(text)
    .trim()
    .toLocaleLowerCase("pt-BR")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  return /^(suporte|atendimento|atendimento humano|atendente)$/.test(normalized) ||
    /\b(quero|preciso|gostaria|falar|chamar|transferir|passar)\b.{0,30}\b(suporte|atendimento|atendente|uma pessoa|alguem)\b/.test(normalized);
}

function getSupportRequestMessage(user, from) {
  return (
    "📞 *Novo atendimento aguardando suporte*\n\n" +
    `Cliente: ${user.nome || "Não informado"}\n` +
    `Número: ${from}\n\n` +
    "Para liberar o assistente após o atendimento, envie:\n" +
    `Encerrar atendimento '${from}'`
  );
}

function isSupportContact(phone) {
  return Boolean(
    config.SUPPORT_CONTACT &&
      getPhoneVariants(phone).some((candidate) =>
        getPhoneVariants(config.SUPPORT_CONTACT).includes(candidate)
      )
  );
}

async function startCustomerSupport(from, originalJid, user) {
  if (!config.SUPPORT_CONTACT) {
    console.error("❌ [AGENT-ROUTER] SUPPORT_CONTACT não configurado.");
    await sendWhatsAppText(
      originalJid || from,
      "No momento, o contato do suporte não está configurado. " +
      "Por favor, tente novamente mais tarde."
    );
    return;
  }

  startSupport(from);
  await sendWhatsAppText(
    originalJid || from,
    "✅ Entendido. Encaminhei sua solicitação para o suporte. Aguarde o retorno por aqui."
  );
  await sendWhatsAppText(
    config.SUPPORT_CONTACT,
    getSupportRequestMessage(user, from)
  );
}

async function handleSupportCommand(from, text) {
  if (!isSupportContact(from)) return false;

  const customerPhone = getSupportCustomerFromMessage(text);
  if (!customerPhone) return false;

  endSupport(customerPhone);
  await sendWhatsAppText(
    customerPhone,
    "✅ Seu atendimento com o suporte foi encerrado.\n\n" +
      "Agora posso ajudar com lançamentos e relatórios. Envie sua solicitação quando quiser."
  );
  console.log(`✅ [AGENT-ROUTER] Atendimento encerrado pelo suporte: ${customerPhone}`);
  return true;
}

/**
 * Handler principal de mensagens - Sistema de Agente com Tools
 * 
 * @param {Object} message - Mensagem bruta do Baileys OU já parseada do WABA
 */
export async function handleWhatsAppMessageAgent(message) {
  let from;
  let originalJid = null;
  
  try {
    console.log('\n🤖 [AGENT-ROUTER] Processando mensagem com sistema de agente...');

    const messageId =
      message.messageId ||
      message.message_id ||
      message.key?.id ||
      message.id;
    const sender = message.from || message.key?.remoteJid;
    if (isDuplicateIncomingMessage(sender, messageId)) {
      console.log(`⏭️ [AGENT-ROUTER] Evento duplicado ignorado: ${sender}/${messageId}`);
      return;
    }
    
    // ============ 1. PARSEAR MENSAGEM (se necessário) ============
    let parsed;
    if (message.from && message.type !== undefined) {
      console.log('📦 [AGENT-ROUTER] Mensagem já parseada (WABA mode)');
      parsed = message;
    } else {
      console.log('📦 [AGENT-ROUTER] Parseando mensagem (Baileys mode)');
      parsed = await BaileysClient.parseMessage(message);
    }
    
    from = parsed.from;
    originalJid = parsed.originalJid;
    const { type, text, caption, media, contactName } = parsed;
    const incomingText = text || caption || "";

    console.log(`📱 [AGENT-ROUTER] De: ${from}, Tipo: ${type}`);

    if (await handleSupportCommand(from, incomingText)) {
      return;
    }

    if (from.startsWith('lid:')) {
      console.log(`⚠️ [AGENT-ROUTER] LID não resolvido, solicitando identificação do usuário: ${from}`);
      const lid = from.replace('lid:', '');
      const lidJid = `${lid}@lid`;

      await sendWhatsAppText(
        lidJid,
        "Olá! 👋\n\nPara usar o ConectFin, preciso primeiro identificar sua conta.\n\n📧 Por favor, informe o **email** que você cadastrou no ConectFin."
      );

      addMessage(
        from,
        'user',
        `[SISTEMA] LID não resolvido: ${lid}. Solicitação de email enviada para ${lidJid}`
      );
      return;
    }

    // ============ 2. BUSCAR USUÁRIO NA API ============
    console.log(`🔍 [AGENT-ROUTER] Buscando usuário na API: ${from}`);
    const phoneVariants = getPhoneVariants(from);
    let user = null;
    for(const variant of phoneVariants) {
      user = await getUserByPhone(variant);
      if(user) {
        console.log(`✅ [AGENT-ROUTER] Usuário encontrado via banco de dados: ${variant}`);
        from = variant; // Atualiza o "from" para o número autorizado
        break;
      }
    }

    if(!user) {
      const contactId = originalJid || from;

      if (
        notifiedUnregisteredContacts.has(contactId) &&
        (!config.SUPPORT_CONTACT || notifiedSupportContacts.has(contactId))
      ) {
        console.log(`🔇 [AGENT-ROUTER] Contato não cadastrado já notificado: ${contactId}. Ignorando mensagem.`);
        return;
      }

      // Reserva o contato antes dos envios para evitar alertas duplicados concorrentes.
      const shouldNotifyContact = !notifiedUnregisteredContacts.has(contactId);
      notifiedUnregisteredContacts.add(contactId);
      console.log(`⚠️ [AGENT-ROUTER] Usuário não encontrado: ${from}. Enviando orientação de cadastro.`);

      if (
        config.SUPPORT_CONTACT &&
        !notifiedSupportContacts.has(contactId) &&
        !notifyingSupportContacts.has(contactId)
      ) {
        notifyingSupportContacts.add(contactId);
        const contactDescription = contactName
          ? `Nome: ${contactName}\nNúmero: ${from}`
          : `Número: ${from}`;
        const supportMessage =
          "⚠️ Conversa pendente de análise no WhatsApp do bot.\n\n" +
          `${contactDescription}`;

        try {
          await sendWhatsAppText(config.SUPPORT_CONTACT, supportMessage);
          notifiedSupportContacts.add(contactId);
          notifyingSupportContacts.delete(contactId);
          console.log(`✅ [AGENT-ROUTER] Suporte notificado: ${config.SUPPORT_CONTACT}`);
        } catch (error) {
          notifyingSupportContacts.delete(contactId);
          console.error(
            `❌ [AGENT-ROUTER] Falha ao notificar suporte ${config.SUPPORT_CONTACT}:`,
            error.message
          );
        }
      } else {
        console.error("❌ [AGENT-ROUTER] SUPPORT_CONTACT não configurado.");
      }

      if (!config.SUPPORT_CONTACT) {
        console.error("❌ [AGENT-ROUTER] Alerta não enviado porque SUPPORT_CONTACT está vazio.");
      }
      if (shouldNotifyContact) {
        await sendWhatsAppText(contactId, UNREGISTERED_USER_MESSAGE);
      }
      return;
    }

    console.log(`✅ [AGENT-ROUTER] Usuário: ${user.nome || 'N/A'} (ID: ${user.id})`);

    if (!(await hasActiveSubscription(user.id))) {
      console.log(`⏭️ [AGENT-ROUTER] Interação bloqueada: assinatura inativa ou trial expirado para ${from}`);
      const noticeSent = await subscriptionRequiredNoticeGuard.sendOnce(from, async () => {
        await sendWhatsAppText(originalJid || from, SUBSCRIPTION_REQUIRED_MESSAGE);
        addMessage(from, "assistant", SUBSCRIPTION_REQUIRED_MESSAGE);
      });
      if (!noticeSent) {
        console.log(`🔇 [AGENT-ROUTER] Aviso de assinatura já enviado para ${from}`);
      }
      return;
    }

    subscriptionRequiredNoticeGuard.clear(from);

    // O suporte assume a conversa até enviar o comando de encerramento.
    if (isWaitingForSupport(from)) {
      console.log(`🔇 [AGENT-ROUTER] Cliente em atendimento com suporte: ${from}`);
      return;
    }

    // O pedido de suporte tem prioridade sobre a escolha diária e sobre a IA.
    if (isSupportChoice(incomingText)) {
      await startCustomerSupport(from, originalJid, user);
      return;
    }

    // Informa sobre o suporte na primeira mensagem do cliente em cada dia.
    if (shouldAskDailyChoice(from)) {
      startAssistant(from);
      await sendWhatsAppText(
        originalJid || from,
        DAILY_CHOICE_MESSAGE
      );
    }

    const pendingTransactionResult = await handlePendingTransactionReply(
      user,
      incomingText,
      { user, from, originalJid }
    );
    if (pendingTransactionResult) {
      addMessage(from, "user", incomingText);
      const response = pendingTransactionResult.message;
      if (response) {
        await sendWhatsAppText(originalJid || from, response);
        addMessage(from, "assistant", response);
      }
      return;
    }

    // ============ 3. PREPARAR MENSAGEM DO USUÁRIO ============
    let userMessage = incomingText;
    let mediaParts = [];
    
    // Se for mídia, preparar para o LLM
    if (type === 'image' && media) {
      mediaParts.push({
        inlineData: {
          mimeType: media.mimetype || "image/jpeg",
          data: media.buffer.toString("base64")
        }
      });
      userMessage = caption || "Imagem enviada sem legenda - analise o conteúdo";
    } else if (type === 'audio' && media) {
      mediaParts.push({
        inlineData: {
          mimeType: media.mimetype || "audio/ogg",
          data: media.buffer.toString("base64")
        }
      });
      userMessage = "Áudio enviado - transcreva e analise o conteúdo";
    } else if (type === 'document' && media) {
      if (media.mimetype?.includes('pdf')) {
        // Para PDF, precisamos de tratamento especial (OCR ou extração de texto)
        userMessage = caption || "Documento PDF enviado - analise o conteúdo";
        // TODO: Implementar extração de texto do PDF antes de enviar ao agente
      }
    }
    
    if (!userMessage && mediaParts.length === 0) {
      console.log(`⚠️ [AGENT-ROUTER] Mensagem vazia, ignorando`);
      return;
    }

    // ============ 4. SALVAR MENSAGEM DO USUÁRIO NA MEMÓRIA ============
    addMessage(from, 'user', userMessage);
    
    // ============ 5. RECUPERAR HISTÓRICO DE CONVERSA ============
    const conversationHistory = getConversationHistory(from);
    
    // ============ 6. PREPARAR CONTEXTO PARA O AGENTE ============
    const context = {
      user,
      from,
      originalJid: parsed.originalJid,
      userName: null, // TODO: Implementar busca de nome do usuário no futuro
      messageType: type,
      conversationHistory // Histórico da conversa
    };

    // ============ 7. EXECUTAR O AGENTE ============
    console.log(`🧠 [AGENT-ROUTER] Executando agente...`);
    const agentResponse = await runAgent(userMessage, mediaParts, context);
    
    console.log(`📤 [AGENT-ROUTER] Resposta do agente:`, JSON.stringify(agentResponse, null, 2));

    // ============ 8. PROCESSAR RESPOSTA DO AGENTE ============
    const assistantMessage = await processAgentResponse(agentResponse, context);
    
    // ============ 9. SALVAR RESPOSTA DO ASSISTENTE NA MEMÓRIA ============
    if (assistantMessage) {
      addMessage(from, 'assistant', assistantMessage);
    }
    
    console.log(`✅ [AGENT-ROUTER] Processamento concluído!`);
    
  } catch (err) {
    console.error("💥 [AGENT-ROUTER] ERRO:", err.message);
    console.error("💥 [AGENT-ROUTER] Stack:", err.stack);
    
    try {
      const errorsendTo = originalJid || from;
      if (errorsendTo) {
        await sleep(250);
        const errorMessage = formatErrorMessage(err);
        await sendWhatsAppText(errorsendTo, errorMessage);
      }
    } catch (sendErr) {
      console.error("💥 [AGENT-ROUTER] Erro ao enviar mensagem de erro:", sendErr.message);
    }
  }
}

// Lista de tools válidas para detecção automática
const VALID_TOOLS = Object.keys(TOOLS);

/**
 * Processa a resposta do agente e executa a ação apropriada
 * Retorna a mensagem enviada ao usuário para salvar na memória
 * 
 * @param {Object} agentResponse - Resposta do agente
 * @param {Object} context - Contexto da conversa
 * @returns {Promise<string|null>} - Mensagem enviada ao usuário
 */
async function processAgentResponse(agentResponse, context) {
  const { from, user, originalJid } = context;
  const sendTo = originalJid || from; // Prioriza o JID original se disponível
  let { action, tool, parameters, message, message_to_user } = agentResponse;
  
  let sentMessage = null;
  
  // ============ NORMALIZAÇÃO DE RESPOSTA ============
  // Se o modelo retornou o nome da tool como action (ex: action: "get_cashflow")
  // Corrigir para o formato esperado
  if (VALID_TOOLS.includes(action)) {
    console.log(`🔄 [AGENT-ROUTER] Normalizando: action "${action}" → call_tool`);
    tool = action;
    action = "call_tool";
  }
  
  switch (action) {
    case "respond":
    case "ask_user":
      // Resposta direta ao usuário (sem chamar tool)
      if (message) {
        await polishAndSend(sendTo, message);
        sentMessage = message;
      }
      break;
      
    case "call_tool":
      // Guarda: se a tool for inválida, responde de forma amigável
      if (!tool || !VALID_TOOLS.includes(tool)) {
        console.warn(`⚠️ [AGENT-ROUTER] Tool inválida ou não especificada: ${tool}`);
        sentMessage = "Desculpe, não consegui processar sua solicitação. Posso registrar lançamentos, ver contas a pagar/receber, gerar fluxo de caixa ou mostrar a DRE.";
        await polishAndSend(sendTo, sentMessage);
        break;
      }

      if (message_to_user && tool !== 'create_transaction' && tool !== 'pay_transaction') {
        // Envia mensagem ao usuário antes de executar a tool, exceto para criação/pagamento de transações
        await polishAndSend(sendTo, message_to_user);
        await sleep(500);
      }
      
      // Executar a tool
      console.log(`🔧 [AGENT-ROUTER] Executando tool: ${tool}`);
      const toolResult = await executeTool(tool, parameters || {}, context);
      
      console.log(`📊 [AGENT-ROUTER] Resultado da tool:`, JSON.stringify(toolResult, null, 2));
      
      // Processar resultado da tool e capturar mensagem
      sentMessage = await processToolResult(toolResult, tool, context);
      break;
      
    default:
      console.warn(`⚠️ [AGENT-ROUTER] Ação desconhecida: ${action}`);
      sentMessage = "Desculpe, não consegui processar sua solicitação. Tente novamente.";
        await polishAndSend(sendTo, sentMessage);
  }
  
  return sentMessage;
}

/**
 * Processa o resultado de uma tool executada
 * Retorna a mensagem enviada para salvar na memória
 * 
 * @param {Object} result - Resultado da tool
 * @param {string} toolName - Nome da tool executada
 * @param {Object} context - Contexto da conversa
 * @returns {Promise<string|null>} - Mensagem enviada
 */
async function processToolResult(result, toolName, context) {
  const { from, originalJid } = context;
  const sendTo = originalJid || from; // Prioriza o JID original se disponível
  let sentMessage = null;
  
  if (result.success) {
    // Verificar se a tool já enviou uma imagem (ex: cashflow com gráfico)
    if (result.sendImage) {
      // A tool já enviou a imagem, não precisa enviar mensagem de texto
      console.log(`📸 [AGENT-ROUTER] Tool ${toolName} já enviou imagem`);
      sentMessage = `[Gráfico de ${toolName} enviado]`; // Para memória
      return sentMessage;
    }
    
    // Tool executada com sucesso - enviar mensagem formatada
    if (result.message) {
        if (toolName === "create_transaction") {
          await sendWhatsAppText(sendTo, result.message);
        } else {
          await polishAndSend(sendTo, result.message);
        }
      sentMessage = result.message;
    }
  } else {
    // Erro na execução da tool
    console.log(`❌ [AGENT-ROUTER] Erro na tool ${toolName}: ${result.error}`);
    
    if (result.error === "missing_params") {
      // Parâmetros faltando - pedir ao usuário
      sentMessage = result.message || "Preciso de mais algumas informações para continuar.";
        await polishAndSend(sendTo, sentMessage);
    } else if (result.error === "no_bank" || result.error === "no_categories") {
      // Erro de configuração do usuário
      sentMessage = result.message;
        await polishAndSend(sendTo, sentMessage);
    } else if (result.error === "create_new_request") {
        // Criar uma nova solicitação
        const novo = await executeTool("create_transaction", { tipo: result.tipo, descricao: result.descricao }, context);
        sentMessage = novo.message || result.message;
        await polishAndSend(sendTo, sentMessage);
    } else {
      sentMessage = result.message || "Ocorreu um erro ao processar sua solicitação. Tente novamente mais tarde.";
      await polishAndSend(sendTo, sentMessage);
    }
  }
  
  return sentMessage;
}

// Exportar também com o nome antigo para compatibilidade
export { handleWhatsAppMessageAgent as handleWhatsAppMessage };
