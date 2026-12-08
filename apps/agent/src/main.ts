import "reflect-metadata";
import {
  Logger,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  RequestMethod,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { ApiController } from "./modules/api/api.controller.js";
import { AwarderService } from "./modules/awarder/awarder.service.js";
import { ChainService } from "./modules/chain/chain.service.js";
import { ClarificationsService } from "./modules/clarifications/clarifications.service.js";
import { CopilotController } from "./modules/copilot/copilot.controller.js";
import { CopilotService } from "./modules/copilot/copilot.service.js";
import { DocumentsService } from "./modules/documents/documents.service.js";
import { DocumentsSweeper } from "./modules/documents/documents.sweeper.js";
import { EvaluatorScheduler } from "./modules/evaluator/evaluator.scheduler.js";
import { EvaluatorService } from "./modules/evaluator/evaluator.service.js";
import { IndexerService } from "./modules/indexer/indexer.service.js";
import { QualifierService } from "./modules/qualifier/qualifier.service.js";
import { DirectoryService } from "./modules/reputation/directory.service.js";
import { ReputationService } from "./modules/reputation/reputation.service.js";
import { StatsService } from "./modules/reputation/stats.service.js";
import { X402Middleware } from "./modules/x402/x402.middleware.js";

@Module({
  controllers: [ApiController, CopilotController],
  providers: [
    ChainService,
    IndexerService,
    EvaluatorService,
    EvaluatorScheduler,
    AwarderService,
    QualifierService,
    X402Middleware,
    DocumentsService,
    DocumentsSweeper,
    ReputationService,
    DirectoryService,
    StatsService,
    ClarificationsService,
    CopilotService,
  ],
})
export class AppModule implements NestModule {
  /**
   * NOTHING IS METERED, AND THE EVALUATOR LEAST OF ALL.
   *
   * `POST /rfqs/:id/evaluate` used to be behind the x402 paywall, and it is the one endpoint the
   * architecture says must never be: ADR-019 is titled "Concordium x402 only for opt-in tool
   * commerce; **evaluator is not paywalled**", and §8.1 states "No compulsory x402 fee on this
   * path. The core evaluator runs as a platform procurement function." The audit of the gates found
   * exactly that inversion — "the one endpoint that must never be metered is the only one that is".
   *
   * The reasoning behind it is the project's own argument, not a policy detail. A losing bidder
   * must be able to find out why they lost without anyone's permission, and an evaluation is what
   * produces that reasoning. Charging for the scoring while leaving the memo free still puts a price
   * on whether the reasoning gets made at all.
   *
   * SO `configure` APPLIES THE MIDDLEWARE TO NO ROUTE. It is deliberately not "apply it to a cheaper
   * list": there is no opt-in tool-commerce endpoint in this service yet, and the rail that is
   * supposed to carry one is Concordium's, which does not exist here. See `x402.config.ts` for why
   * the Arc stack cannot be switched on either.
   */
  configure(_consumer: MiddlewareConsumer) {
    // Intentionally empty. See above: metering the evaluator contradicts ADR-019, and no other
    // route is a paid service. `X402Middleware` stays a provider so `GET /meta` can report that
    // metering is off rather than omitting the subject.
  }
}

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { logger: ["log", "warn", "error"] });
  /**
   * Comma-separated, because a site is usually reachable at more than one hostname.
   *
   * `sealedrfq.com` redirects to `www.sealedrfq.com`, so the browser's Origin is the www host
   * whichever one was typed. Setting this to the apex alone blocks every browser call while every
   * server-rendered one keeps working — which presents as the board loading normally and uploads
   * failing with "Failed to fetch", and sends you looking at the upload code.
   */
  const origins = (process.env.CORS_ORIGIN ?? "*")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  app.enableCors({ origin: origins.length === 1 ? origins[0] : origins });
  const port = Number(process.env.PORT ?? 4020);
  await app.listen(port);
  new Logger("bootstrap").log(`SealedRFQ agent listening on :${port}`);
}

void bootstrap();
