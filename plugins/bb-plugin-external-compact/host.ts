/** `bb.host`-энтри: запускает CLI провайдера на машине треда, где он установлен. */
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { CLIS, summarizeWithCli } from "./src/cli.js";
import { errMessage, ExternalCompactError } from "./src/errors.js";
import { hostContract } from "./src/host-contract.js";

const HOST_CODES = ["cli_failed", "invalid_response", "truncated", "timed_out"] as const;

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    summarize: async ({ providerId, prompt }, context) => {
      try {
        const text = await summarizeWithCli(CLIS[providerId], prompt, {
          tempDir: context.experimental_paths.tempDir,
          signal: context.signal,
        });
        return { ok: true as const, text };
      } catch (e) {
        const known = e instanceof ExternalCompactError ? HOST_CODES.find((code) => code === e.code) : undefined;
        return { ok: false as const, code: known ?? "cli_failed", message: errMessage(e) };
      }
    },
  },
});
