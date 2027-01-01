/**
 * Оверлей с модальным подтверждением отправки истории внешней модели
 * (спека «Поток» п. 6, «Ограничения»: предупреждение в UI). По «Продолжить»
 * — rpc compactThread; ход операции и ссылка на новый тред — toast (sonner).
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";

import type { contract } from "../contract.js";
import { compactUiStore } from "./compactUiStore.js";

const TOAST_ID = "external-compact";
/** Пока нет ответа `status`; сбой покажет само сжатие. */
const UNKNOWN_RECIPIENTS = "Google AI Studio, при её недоступности — провайдер треда";

export function CompactDialogHost() {
  const pending = useSyncExternalStore(compactUiStore.subscribe, compactUiStore.getSnapshot);
  const rpc = useRpc<typeof contract>();
  const navigate = useBbNavigate();
  const confirmRef = useRef<HTMLButtonElement>(null);
  // Кому уйдёт история: человек соглашается на отправку именно им.
  const [recipients, setRecipients] = useState(UNKNOWN_RECIPIENTS);

  useEffect(() => {
    if (pending === null) return;
    let cancelled = false;
    setRecipients(UNKNOWN_RECIPIENTS);
    rpc.call("status", { threadId: pending.threadId }).then(
      (status) => {
        if (cancelled) return;
        const gemini = `Google AI Studio, ${status.model}`;
        setRecipients(
          status.fallback === null
            ? gemini
            : `${gemini}; при её недоступности — ${status.fallback}, через подключение из его настроек`,
        );
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [pending, rpc]);

  useEffect(() => {
    if (pending === null) return;
    confirmRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") compactUiStore.cancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pending]);

  const run = useCallback(async () => {
    const req = compactUiStore.getSnapshot();
    compactUiStore.cancel();
    if (req === null) return;
    toast.loading("Сжатие через внешний провайдер запущено…", {
      id: TOAST_ID,
      description: `История уходит внешней модели (${recipients})`,
    });
    try {
      const result = await rpc.call("compactThread", { threadId: req.threadId });
      if (result.ok && result.newThreadId) {
        const newThreadId = result.newThreadId;
        toast.success("Сжатие готово", {
          id: TOAST_ID,
          description: `Продолжение создано в новом треде. Сжимал: ${result.summarizers?.join(", ")}`,
          action: { label: "Открыть", onClick: () => navigate.toThread(newThreadId) },
        });
      } else {
        toast.error("Сжатие не удалось", {
          id: TOAST_ID,
          description: result.error ?? "unknown",
        });
      }
    } catch (e) {
      toast.error("Сжатие не удалось", {
        id: TOAST_ID,
        description: e instanceof Error ? e.message : String(e),
      });
    }
  }, [rpc, navigate, recipients]);

  if (pending === null) return null;

  return (
    <div className="ec-overlay" role="presentation" onClick={() => compactUiStore.cancel()}>
      <div
        className="ec-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="ec-dialog-title"
        aria-describedby="ec-dialog-desc"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="ec-dialog-title" className="ec-dialog-title">
          Compact via external provider
        </h2>
        <p id="ec-dialog-desc" className="ec-dialog-desc">
          История сессии будет отправлена внешней модели ({recipients}). Не
          используйте для тредов с закрытыми секретами. Продолжить?
        </p>
        <div className="ec-dialog-actions">
          <button
            type="button"
            className="ec-btn"
            onClick={() => compactUiStore.cancel()}
          >
            Отмена
          </button>
          <button
            type="button"
            ref={confirmRef}
            className="ec-btn ec-btn--primary"
            onClick={() => void run()}
          >
            Продолжить
          </button>
        </div>
      </div>
    </div>
  );
}
