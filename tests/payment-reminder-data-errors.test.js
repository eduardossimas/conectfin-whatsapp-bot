import assert from "node:assert/strict";
import test from "node:test";
import { apiClient, ConectFinAPI } from "../services/api-client.js";
import dbService, { hasActiveSubscription } from "../services/database-service.js";
import { executeGetPayables } from "../tools/executors.js";

test("API errors preserve HTTP status for callers", () => {
  const client = new ConectFinAPI();
  assert.throws(
    () => client.handleError({
      response: { status: 404, data: { error: "Usuário não encontrado" } },
    }, "GET", "/users/by-phone"),
    (error) => error.status === 404 && /Usuário não encontrado/.test(error.message)
  );
});

test("transaction lookup propagates API failures instead of returning an empty list", async () => {
  const originalGet = apiClient.get;
  apiClient.get = async () => {
    throw new Error("API indisponível");
  };

  try {
    await assert.rejects(dbService.getTransactions("reminder-test-user"), /API indisponível/);
  } finally {
    apiClient.get = originalGet;
  }
});

test("phone lookup treats only 404 as an absent user and propagates other failures", async () => {
  const originalGetUserByPhone = apiClient.getUserByPhone;
  const phone = "+15559990001";

  try {
    apiClient.getUserByPhone = async () => {
      const error = new Error("API indisponível");
      error.status = 503;
      throw error;
    };
    await assert.rejects(dbService.getUserIdByPhone(phone), /API indisponível/);

    apiClient.getUserByPhone = async () => {
      const error = new Error("Usuário não encontrado");
      error.status = 404;
      throw error;
    };
    assert.equal(await dbService.getUserIdByPhone(phone), null);
  } finally {
    apiClient.getUserByPhone = originalGetUserByPhone;
  }
});

test("payment reminder eligibility follows the API subscription status", async () => {
  const originalGetSubscriptionStatus = apiClient.getSubscriptionStatus;

  try {
    apiClient.getSubscriptionStatus = async (userId) => {
      assert.equal(userId, "reminder-test-user");
      return { has_active_subscription: true };
    };
    assert.equal(await hasActiveSubscription("reminder-test-user"), true);

    apiClient.getSubscriptionStatus = async () => ({ has_active_subscription: false });
    assert.equal(await hasActiveSubscription("reminder-test-user"), false);

    apiClient.getSubscriptionStatus = async () => {
      throw new Error("API indisponível");
    };
    await assert.rejects(hasActiveSubscription("reminder-test-user"), /API indisponível/);
  } finally {
    apiClient.getSubscriptionStatus = originalGetSubscriptionStatus;
  }
});

test("payables lookup scans later transaction pages", async () => {
  const originalGetTransactions = dbService.getTransactions;
  const laterPayable = {
    id: "older-unpaid-bill",
    tipo_lancamento: "despesa",
    data_pagamento: null,
    data_vencimento: "2026-12-20",
    valor: 25,
    descricao: "Conta antiga"
  };
  const firstPage = Array.from({ length: 100 }, (_, index) => ({
    id: `paid-${index}`,
    tipo_lancamento: "despesa",
    data_pagamento: "2026-12-01",
    data_vencimento: "2026-12-01",
    valor: 10,
    descricao: "Conta paga"
  }));
  const requestedPages = [];

  try {
    dbService.getTransactions = async (userId, filters) => {
      assert.equal(userId, "reminder-test-user");
      requestedPages.push(filters.page);
      return filters.page === 1 ? firstPage : [laterPayable];
    };

    const result = await executeGetPayables(
      { limit: 100 },
      { user: { id: "reminder-test-user" } }
    );

    assert.deepEqual(requestedPages, [1, 2]);
    assert.equal(result.data.items.some((item) => item.id === laterPayable.id), true);
  } finally {
    dbService.getTransactions = originalGetTransactions;
  }
});
