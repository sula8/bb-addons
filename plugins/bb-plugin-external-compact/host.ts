/** `bb.host`-энтри: запускает CLI провайдера на машине треда, где он установлен. */
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { CLIS, summarizeWithCli } from "./src/cli.js";
import { errMessage, ExternalCompactError } from "./src/errors.js";
import { hostContract, hostErrorCode } from "./src/host-contract.js";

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
        const code = hostErrorCode.safeParse(e instanceof ExternalCompactError ? e.code : null);
        return { ok: false as const, code: code.data ?? "cli_failed", message: errMessage(e) };
      }
    },
  },
});
