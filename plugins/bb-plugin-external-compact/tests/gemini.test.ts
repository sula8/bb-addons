import { describe, expect, it, vi } from "vitest";
import { SUMMARIZER_MODEL } from "../src/contract.js";
import { ExternalCompactError } from "../src/errors.js";
import { mapGeminiHttpError, OVERLOAD_PAUSES_MS, summarizeWithGemini } from "../src/gemini.js";

describe("mapGeminiHttpError (таблица ответов шлюзов)", () => {
  it("429 → следующий ключ", () => {
    expect(mapGeminiHttpError(429)).toEqual({ code: "rate_limited", tryNextKey: true });
  });
  it("403 и 5xx → следующий ключ; 400, 404 и 503 → нет", () => {
    expect(mapGeminiHttpError(403).tryNextKey).toBe(true);
    expect(mapGeminiHttpError(400)).toEqual({ code: "gemini_rejected", tryNextKey: false });
    expect(mapGeminiHttpError(404)).toEqual({ code: "gemini_rejected", tryNextKey: false });
    expect(mapGeminiHttpError(500)).toEqual({ code: "rate_limited", tryNextKey: true });
    expect(mapGeminiHttpError(503)).toEqual({ code: "rate_limited", tryNextKey: false });
  });
});

describe("summarizeWithGemini", () => {
  const okResponse = (text: string) =>
    new Response(JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text }] } }] }), {
      status: 200,
    });

  it("отдаёт текст первого кандидата", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => okResponse("итог"));
    await expect(summarizeWithGemini("hist", ["k1"], { fetchImpl })).resolves.toBe("итог");
    const url = String(fetchImpl.mock.calls[0]?.[0]);
    expect(url).toContain(SUMMARIZER_MODEL);
    expect(url).not.toContain("k1"); // ключ — в заголовке, не в URL
    const init = fetchImpl.mock.calls[0]?.[1] as RequestInit;
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("k1");
  });

  it("rotates on a rejected credential even when Google returns HTTP 400", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("API_KEY_INVALID", { status: 400 }))
      .mockResolvedValueOnce(okResponse("backup"));
    const report = vi.fn();
    await expect(summarizeWithGemini("hist", ["k1", "k2"], { fetchImpl, report })).resolves.toBe("backup");
    expect(report.mock.calls).toEqual([["k1", 401], ["k2", 200]]);
  });

  it("429 на первом ключе → фолбэк на второй", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("quota", { status: 429 }))
      .mockResolvedValueOnce(okResponse("ok-by-second"));
    const report = vi.fn();
    await expect(
      summarizeWithGemini("hist", ["k1", "k2"], { fetchImpl, report }),
    ).resolves.toBe("ok-by-second");
    expect(report.mock.calls).toEqual([["k1", 429], ["k2", 200]]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("все ключи на 429 → rate_limited", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("quota", { status: 429 }));
    await expect(
      summarizeWithGemini("hist", ["k1", "k2"], { fetchImpl }),
    ).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("400 → gemini_rejected без повтора", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("bad", { status: 400 }));
    await expect(summarizeWithGemini("hist", ["k1"], { fetchImpl })).rejects.toMatchObject({
      code: "gemini_rejected",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("без ключей → no_keys до сети", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(summarizeWithGemini("hist", [], { fetchImpl })).rejects.toMatchObject({
      code: "no_keys",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  const overloaded = async () => new Response("overloaded", { status: 503 });
  const usedKeys = (fetchImpl: { mock: { calls: Parameters<typeof fetch>[] } }) =>
    fetchImpl.mock.calls.map(([, init]) => (init?.headers as Record<string, string>)["x-goog-api-key"]);

  it("503 → повтор после паузы тем же ключом", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => okResponse("ok-after-503")).mockImplementationOnce(overloaded);
    await expect(
      summarizeWithGemini("hist", ["k1", "k2"], { fetchImpl, overloadPausesMs: [1, 1] }),
    ).resolves.toBe("ok-after-503");
    expect(usedKeys(fetchImpl)).toEqual(["k1", "k1"]);
  });

  it("долгая перегрузка → три запроса, остальные ключи не расходуются", async () => {
    const fetchImpl = vi.fn<typeof fetch>(overloaded);
    const report = vi.fn();
    await expect(
      summarizeWithGemini("hist", ["k1", "k2", "k3", "k4"], { fetchImpl, report, overloadPausesMs: [1, 1] }),
    ).rejects.toMatchObject({ code: "rate_limited" });
    expect(report).not.toHaveBeenCalled();
    expect(usedKeys(fetchImpl)).toEqual(["k1", "k1", "k1"]);
    expect(OVERLOAD_PAUSES_MS).toHaveLength(2);
  });

  it("срок истёк во время паузы → timed_out без нового запроса", async () => {
    const fetchImpl = vi.fn<typeof fetch>(overloaded);
    await expect(
      summarizeWithGemini("hist", ["k1"], { fetchImpl, overloadPausesMs: [5_000], signal: AbortSignal.timeout(20) }),
    ).rejects.toMatchObject({ code: "timed_out" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("403 (квота/доступ) → фолбэк на следующий ключ", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("forbidden", { status: 403 }))
      .mockResolvedValueOnce(okResponse("ok-after-403"));
    await expect(
      summarizeWithGemini("hist", ["k1", "k2"], { fetchImpl }),
    ).resolves.toBe("ok-after-403");
    const second = fetchImpl.mock.calls[1]?.[1] as RequestInit;
    expect((second.headers as Record<string, string>)["x-goog-api-key"]).toBe("k2");
  });

  it("404 (модель снята) → gemini_rejected, второй ключ не трогаем", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("nf", { status: 404 }));
    await expect(
      summarizeWithGemini("hist", ["k1", "k2"], { fetchImpl }),
    ).rejects.toMatchObject({ code: "gemini_rejected" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("поддерживает кастомную модель через options.model", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (info) => {
      expect(String(info)).toContain("/models/custom-model-pro:generateContent");
      return okResponse("custom-model-summary");
    });
    const result = await summarizeWithGemini("hist", ["k1"], {
      fetchImpl,
      model: "custom-model-pro",
    });
    expect(result).toBe("custom-model-summary");
  });

  it("сетевой сбой → следующий ключ; все упали → rate_limited", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("socket hangup"))
      .mockResolvedValueOnce(okResponse("ok-after-net-fail"));
    await expect(
      summarizeWithGemini("hist", ["k1", "k2"], { fetchImpl }),
    ).resolves.toBe("ok-after-net-fail");
    const allFail = vi.fn<typeof fetch>(async () => {
      throw new Error("timeout");
    });
    await expect(
      summarizeWithGemini("hist", ["k1", "k2"], { fetchImpl: allFail }),
    ).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("ответ без текста/не-JSON → invalid_response", async () => {
    const empty = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ candidates: [] }), { status: 200 }),
    );
    await expect(summarizeWithGemini("hist", ["k1"], { fetchImpl: empty })).rejects.toMatchObject(
      { code: "invalid_response" },
    );
    const notJson = vi.fn<typeof fetch>(async () => new Response("<html>", { status: 200 }));
    await expect(summarizeWithGemini("hist", ["k1"], { fetchImpl: notJson })).rejects.toMatchObject(
      { code: "invalid_response" },
    );
  });

  it("ключи не попадают в ошибки: ни в URL, ни в message", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response("quota exceeded for project", { status: 429 }),
    );
    const err = await summarizeWithGemini("hist", ["key-AAA-secret", "key-BBB-secret"], {
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExternalCompactError);
    const message = (err as Error).message;
    expect(message).not.toContain("key-AAA-secret");
    expect(message).not.toContain("key-BBB-secret");
    for (const call of fetchImpl.mock.calls) {
      expect(String(call[0])).not.toContain("secret");
    }
  });

  const reply = (body: unknown) =>
    vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status: 200 }));

  it("промпт уходит как есть, мысли модели в сводку не попадают", async () => {
    const fetchImpl = reply({
      candidates: [
        { finishReason: "STOP", content: { parts: [{ text: "думаю", thought: true }, { text: "сводка" }] } },
      ],
    });
    await expect(summarizeWithGemini("ПРОМПТ", ["k1"], { fetchImpl })).resolves.toBe("сводка");
    const sent = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body));
    expect(sent.contents[0].parts[0].text).toBe("ПРОМПТ");
  });

  it("обрезанный ответ → truncated, даже если текст есть", async () => {
    const fetchImpl = reply({
      candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "начало сводки" }] } }],
    });
    await expect(summarizeWithGemini("p", ["k1"], { fetchImpl })).rejects.toMatchObject({ code: "truncated" });
  });

  it.each(["SAFETY", "RECITATION", undefined])("finishReason %s → invalid_response", async (finishReason) => {
    const fetchImpl = reply({ candidates: [{ finishReason, content: { parts: [{ text: "часть" }] } }] });
    await expect(summarizeWithGemini("p", ["k1"], { fetchImpl })).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("заблокированный запрос называет причину", async () => {
    const fetchImpl = reply({ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } });
    await expect(summarizeWithGemini("p", ["k1"], { fetchImpl })).rejects.toThrow("PROHIBITED_CONTENT");
  });

  it("истёкший общий срок → timed_out: ключ не штрафуется, следующий не пробуется", async () => {
    const controller = new AbortController();
    const report = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      controller.abort();
      throw new Error("aborted");
    });
    await expect(
      summarizeWithGemini("p", ["k1", "k2"], { fetchImpl, report, signal: controller.signal }),
    ).rejects.toMatchObject({ code: "timed_out" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(report).not.toHaveBeenCalled();
  });
});
