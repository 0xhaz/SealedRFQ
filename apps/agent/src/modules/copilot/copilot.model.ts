/**
 * The model, injected so that none of the rest of this module needs one.
 *
 * The evaluator's default path needs no API key, deliberately, and every test it has runs offline.
 * The same applies here: `CopilotService` takes a `CopilotModel`, the tests pass a stub that returns
 * a fixed string, and the only thing in this directory that opens a socket is the class below.
 *
 * A missing key is a refusal, not a fallback. There is no template, no canned analysis and no empty
 * result that a page could render as "the market said nothing" — the caller is told the copilot is
 * not configured, which is true, and nothing that looks like analysis is produced without a model
 * having produced it.
 */
import { CopilotRefusal } from "./copilot.boundary.js";

/**
 * The model this module asks for, named once.
 *
 * Nothing else in the repository may repeat this string: the analysis records the model that was
 * *served* (see `complete`), the web app displays whatever it is told, and a second hard-coded copy
 * would be a second thing to forget on an upgrade. The evaluator's `MODEL` constant is a separate
 * value for a separate purpose — it names deterministic arithmetic, not a model.
 */
export const COPILOT_MODEL_ID = "claude-opus-5-5";

const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2026-10-21";

/**
 * Refusal fallback, on by default.
 *
 * A safety classifier can decline a request with HTTP 200 and `stop_reason: "refusal"`, and without
 * this the analysis simply stops. Commercial documents are not what the classifiers are looking for,
 * but a buyer who uploaded a response that happens to trip one should get an analysis rather than an
 * error, so the server re-runs the request on a fallback model inside the same call. `"default"`
 * lets the API route by refusal category instead of this file maintaining a model list.
 *
 * It is the reason `complete` returns the served model rather than `COPILOT_MODEL_ID`: when a
 * fallback runs, the answer did not come from the model we asked for, and recording the requested id
 * would put a false name on the analysis.
 */
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export type CopilotCompletion = { text: string; model: string };

export interface CopilotModel {
  /** What was asked for. The served model comes back on each completion. */
  readonly id: string;
  complete(input: { system: string; user: string }): Promise<CopilotCompletion>;
}

/**
 * The Claude Messages API over `fetch`.
 *
 * Deliberately no SDK: adding `@anthropic-ai/sdk` means a change to `package.json` and the
 * workspace lockfile, and this one request needs none of what the SDK provides. If this module
 * grows streaming, tool use or batching, the SDK is the right answer and this class is the thing to
 * replace.
 *
 * `thinking` is absent on purpose. On this model thinking is always on and any explicit
 * configuration — including a budget — is a 400; depth is set with `output_config.effort`.
 */
export class AnthropicCopilotModel implements CopilotModel {
  readonly id = COPILOT_MODEL_ID;

  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async complete(input: { system: string; user: string }): Promise<CopilotCompletion> {
    let res: Response;
    try {
      res = await this.fetchImpl(API_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": API_VERSION,
          "anthropic-beta": FALLBACK_BETA,
        },
        body: JSON.stringify({
          model: this.id,
          max_tokens: 16_000,
          output_config: { effort: "high" },
          fallbacks: "default",
          system: input.system,
          messages: [{ role: "user", content: input.user }],
        }),
        signal: AbortSignal.timeout(300_000),
      });
    } catch {
      // Not the thrown message. A fetch failure can carry the request in its cause chain on some
      // runtimes, and the request is somebody's confidential response.
      throw new CopilotRefusal("the model could not be reached, so there is no analysis");
    }

    if (!res.ok) {
      // The status and the API's own error type, and nothing else: a 400 body can quote the request
      // back, and that body must not reach a log or a page.
      const type = await res
        .json()
        .then((b: unknown) => (b as { error?: { type?: string } })?.error?.type ?? "unknown")
        .catch(() => "unknown");
      throw new CopilotRefusal(
        `the model returned ${res.status} (${type}), so there is no analysis`,
      );
    }

    const body = (await res.json().catch(() => null)) as {
      model?: string;
      stop_reason?: string;
      content?: { type: string; text?: string }[];
    } | null;

    if (body?.stop_reason === "refusal") {
      throw new CopilotRefusal(
        "the model declined to answer and its fallback did so too, so there is no analysis",
      );
    }
    if (body?.stop_reason === "max_tokens") {
      // A truncated JSON document would fail the parser anyway, but saying why beats a parse error.
      throw new CopilotRefusal(
        "the model's answer was cut off before it finished, so it is refused",
      );
    }
    const text = (body?.content ?? [])
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("");
    if (!text.trim()) throw new CopilotRefusal("the model returned nothing");

    return { text, model: body?.model ?? this.id };
  }
}

/**
 * Build a model from the environment, or nothing.
 *
 * Returns null rather than throwing so the service can exist unconfigured and give a caller a
 * sentence about why there is no analysis, instead of the whole process failing to start over a
 * feature nobody may use on this deployment.
 */
export function copilotModelFromEnv(): CopilotModel | null {
  const key = process.env.ANTHROPIC_API_KEY?.trim();
  return key ? new AnthropicCopilotModel(key) : null;
}
