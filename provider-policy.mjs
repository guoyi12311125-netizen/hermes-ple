// One retry owner for the OpenAI-compatible model transport.
import {writeSync} from "node:fs";
import {setTimeout as delay} from "node:timers/promises";

export function installProviderPolicy() {
  const upstreamFetch = globalThis.fetch;
  const endpoint = new URL(
    process.env.MODEL_BASE_URL.replace(/\/+$/, "") + "/chat/completions"
  );
  let terminal;

  function stopProvider(kind) {
    terminal = kind;
    writeSync(1, JSON.stringify({type: "phe_provider_failure", kind}) + "\n");
  }

  function terminalResponse() {
    // The SDK treats this as terminal and never resends it as a transport retry.
    return Response.json({error: {code: terminal, message: terminal}}, {status: 400});
  }

  function retryAfterMs(response) {
    const value = response.headers.get("retry-after");
    if (!value) return 0;
    const seconds = Number(value);
    return Number.isFinite(seconds)
      ? Math.max(0, seconds * 1000)
      : Math.max(0, (Date.parse(value) || 0) - Date.now());
  }

  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request?.url ?? input);
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    if (method !== "POST" || url.origin !== endpoint.origin || url.pathname !== endpoint.pathname) {
      return upstreamFetch(input, init);
    }

    const signal = init?.signal ?? request?.signal ?? undefined;
    for (let retry = 0; ; retry++) {
      if (terminal) return terminalResponse();
      const response = await upstreamFetch(request ? request.clone() : input, init);
      if (response.status === 402) {
        stopProvider("provider_insufficient_balance");
        return response;
      }
      if (response.status !== 429) return response;
      await response.body?.cancel();
      if (retry === 3) {
        stopProvider("provider_rate_limited");
        return terminalResponse();
      }
      const wait = Math.max(1000 * 2 ** retry, retryAfterMs(response));
      await delay(wait, undefined, {signal});
    }
  };
}
