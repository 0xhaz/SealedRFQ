/**
 * The sentence a refused request should show the person who made it.
 *
 * WHY THIS IS A FUNCTION AND NOT A FIELD READ AT EACH CALL SITE. The Concordium surface refuses in
 * three shapes, each for a good reason: a malformed body answers `{ error }` (the shape is wrong and
 * there is no proof to speak of), a refused session or proof answers `{ ok: false, reason, detail }`
 * (a machine-readable reason, and a sentence to show), and a reason can arrive without a detail.
 * Reading one field by hand at each call site is how a route gains a refusal that the only screen a
 * human looks at cannot display: `ProveQualification` read `.error` on the challenge call, so the
 * session refusals — whose whole job is to name the next step — showed "could not get a challenge"
 * instead. That is a wiring slip no type can catch and no renderer can notice, so it is a function
 * with a test that feeds it the routes' own responses.
 *
 * `detail` BEFORE `error` BEFORE `reason`, which is the order of usefulness and not an accident.
 * `detail` is written for a person. `error` is written for a person too, but only the shape refusals
 * use it. `reason` is a machine code (`wrong_purpose`, `not_signed_in`) and is a last resort: worse
 * than a sentence and far better than a generic fallback, because it is at least about this refusal.
 */

/** Pull the sentence out of a parsed body. */
export function refusalIn(body: unknown, fallback: string): string {
  if (!body || typeof body !== "object") return fallback;
  const b = body as { detail?: unknown; error?: unknown; reason?: unknown };
  for (const value of [b.detail, b.error, b.reason]) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return fallback;
}

/**
 * The same, from a response whose body has not been read yet. The parse is guarded because a 502
 * from something in front of this app is not JSON, and "unexpected token <" is not a refusal
 * anybody can act on.
 */
export async function refusalFrom(response: Response, fallback: string): Promise<string> {
  return refusalIn(await bodyOrNull(response), fallback);
}

/**
 * The parsed body, or null when there is no JSON to parse.
 *
 * For the caller that needs the VALUE and not only the sentence: the verify call has to read
 * `ok` and `qualification` out of a success, so it cannot go through `refusalFrom`, and it was
 * therefore calling `response.json()` unguarded — which turns a non-JSON 502 from whatever sits in
 * front of this app into "Unexpected token '<'" on the one screen a supplier reads. `refusalIn(null,
 * …)` answers the fallback, so a caller that parses through here degrades to its own sentence.
 *
 * A function rather than a `.catch` repeated at each call site, for the reason the module exists:
 * the next person to add a call site should not have to rediscover that a proxy can answer HTML.
 */
export async function bodyOrNull(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}
