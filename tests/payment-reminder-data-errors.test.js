import assert from "node:assert/strict";
import test from "node:test";
import { apiClient, ConectFinAPI } from "../services/api-client.js";
import dbService from "../services/database-service.js";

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
