import { Context } from "effect";
import type { LedgerService } from "../../domain/ledger.js";

export class LedgerRepo extends Context.Service<LedgerRepo, LedgerService>()("souk/LedgerRepo") {}
