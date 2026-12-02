import { Context } from "effect";
import type { LedgerService } from "../../services/ledger.service.js";

export class LedgerRepo extends Context.Service<LedgerRepo, LedgerService>()("souk/LedgerRepo") {}
