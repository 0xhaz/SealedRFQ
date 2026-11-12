/**
 * The copilot's one endpoint.
 *
 * Token-guarded, like every other endpoint here that spends a key: an analysis costs real inference,
 * and `TokenGuard` fails closed, so forgetting to set `AGENT_API_TOKEN` leaves this disabled rather
 * than open. There is no GET: nothing is stored, so there is nothing to read back.
 *
 * The caller supplies the text. That is the deliberate division of labour — the documents live in
 * Postgres behind row-level security and are encrypted at rest, and this service holds no database
 * credentials and should not start holding them to read other tenants' files. The web app, which
 * already has the session that entitles a buyer to those documents, reads them and passes the text
 * in. So this endpoint trusts its caller completely, which is exactly why it is behind a shared
 * secret and not a public route.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Post,
  ServiceUnavailableException,
  UnprocessableEntityException,
  UseGuards,
} from "@nestjs/common";
import { TokenGuard } from "../auth/token.guard.js";
import { CopilotRefusal } from "./copilot.boundary.js";
import type { CopilotSource } from "./copilot.citations.js";
import { CopilotService } from "./copilot.service.js";

/** One source's text, at the point where a 20MB paste is a bad request rather than a bad bill. */
const MAX_SOURCE_CHARS = 400_000;

@Controller("copilot")
export class CopilotController {
  constructor(private readonly copilot: CopilotService) {}

  @Post("rfi-analysis")
  @UseGuards(TokenGuard)
  async analyse(@Body() body: unknown) {
    const input = readBody(body);
    try {
      return { analysis: await this.copilot.analyse(input) };
    } catch (e) {
      if (e instanceof CopilotRefusal) {
        // 503 when the deployment cannot do it at all, 422 when this particular request cannot be
        // answered honestly. Both carry the reason, and the reason never carries source text.
        const unconfigured = !this.copilot.configured;
        throw unconfigured
          ? new ServiceUnavailableException(e.message)
          : new UnprocessableEntityException(e.message);
      }
      throw e;
    }
  }
}

/** Validated here so a malformed request is a sentence, not a stack trace from the parser. */
function readBody(body: unknown): { rfiId: string; title: string; sources: CopilotSource[] } {
  const b = body as Record<string, unknown> | null;
  const rfiId = typeof b?.rfiId === "string" ? b.rfiId.trim() : "";
  const title = typeof b?.title === "string" ? b.title.trim() : "";
  if (!rfiId) throw new BadRequestException("rfiId is required");
  if (!title) throw new BadRequestException("title is required");
  if (!Array.isArray(b?.sources)) throw new BadRequestException("sources must be a list");

  const sources = b.sources.map((entry, i): CopilotSource => {
    if (entry === null || typeof entry !== "object") {
      throw new BadRequestException(`sources[${i}] is not an object`);
    }
    const s = entry as Record<string, unknown>;
    const kind = s.kind;
    if (kind !== "document" && kind !== "response") {
      throw new BadRequestException(`sources[${i}].kind must be "document" or "response"`);
    }
    const read = (field: "id" | "label" | "text"): string => {
      const value = s[field];
      if (typeof value !== "string" || value.trim() === "") {
        throw new BadRequestException(`sources[${i}].${field} is required`);
      }
      return value;
    };
    const text = read("text");
    if (text.length > MAX_SOURCE_CHARS) {
      throw new BadRequestException(
        `sources[${i}] is ${Math.round(text.length / 1000)}k characters, over the ${Math.round(MAX_SOURCE_CHARS / 1000)}k allowed for one source`,
      );
    }
    return { id: read("id"), kind, label: read("label"), text };
  });

  return { rfiId, title, sources };
}
