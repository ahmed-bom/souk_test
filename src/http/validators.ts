import { Schema } from "effect";
import { appError } from "../domain/errors.js";
import { TRANSACTION_TYPES } from "../domain/ledger.js";
import { AddressSchema } from "../services/auth.service.js";

const NAME_MIN = 2;
const NAME_MAX = 80;
const EMAIL_MAX = 254;

const NameSchema = Schema.Trim.pipe(
  Schema.check(Schema.isMinLength(NAME_MIN), Schema.isMaxLength(NAME_MAX)),
);

const EmailSchema = Schema.Trim.pipe(
  Schema.check(Schema.isMaxLength(EMAIL_MAX), Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)),
);

const PasswordSchema = Schema.String.check(Schema.isMaxLength(200));

export const RegisterSchema = Schema.Struct({
  name: NameSchema,
  email: EmailSchema,
  password: PasswordSchema,
});

export const LoginSchema = Schema.Struct({
  email: EmailSchema,
  password: PasswordSchema,
});

export const ProfilePatchSchema = Schema.Struct({
  name: Schema.optionalKey(NameSchema),
  default_address: Schema.optionalKey(Schema.NullOr(AddressSchema)),
});

export const PasswordChangeSchema = Schema.Struct({
  current_password: PasswordSchema,
  new_password: PasswordSchema,
});

export const VerifyEmailSchema = Schema.Struct({
  token: Schema.Trim.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(512))),
});

export const ForgotPasswordSchema = Schema.Struct({
  email: EmailSchema,
});

export const ResetPasswordSchema = Schema.Struct({
  token: Schema.Trim.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(512))),
  password: PasswordSchema,
});

export const KycFormSchema = Schema.Struct({
  full_name: Schema.String,
  id_type: Schema.Literals(["CIN", "PASSPORT"]),
  id_number: Schema.String,
});

export const RejectKycSchema = Schema.Struct({
  reason: Schema.String,
});

const PageSchema = Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1));

const LimitSchema = Schema.NumberFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(50),
);

export const AdminKycQuerySchema = Schema.Struct({
  status: Schema.optionalKey(Schema.Literals(["pending", "approved", "rejected"])),
  page: Schema.optionalKey(PageSchema),
  limit: Schema.optionalKey(
    Schema.NumberFromString.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(50),
    ),
  ),
});

export const ADMIN_KYC_DEFAULT_PAGE = 1;
export const ADMIN_KYC_DEFAULT_LIMIT = 20;

const MIN_TOPUP_MAD = 100;
const MAX_TOPUP_MAD = 1_000_000;
const MIN_CONVERSION = 200;

export const TopUpSchema = Schema.Struct({
  amount_mad: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(MIN_TOPUP_MAD),
    Schema.isLessThanOrEqualTo(MAX_TOPUP_MAD),
  ),
});

export const BuyAmSchema = Schema.Struct({
  amount_mad: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(MIN_CONVERSION)),
});

export const SellAmSchema = Schema.Struct({
  amount_am: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(MIN_CONVERSION)),
});

export const WalletTransactionsQuerySchema = Schema.Struct({
  page: Schema.optionalKey(PageSchema),
  limit: Schema.optionalKey(
    Schema.NumberFromString.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(50),
    ),
  ),
  type: Schema.optionalKey(Schema.Literals(TRANSACTION_TYPES)),
});

export const WALLET_TRANSACTIONS_DEFAULT_PAGE = 1;
export const WALLET_TRANSACTIONS_DEFAULT_LIMIT = 20;

export const AdminLedgerAccountsQuerySchema = Schema.Struct({
  page: Schema.optionalKey(PageSchema),
  limit: Schema.optionalKey(LimitSchema),
});

export const AdminLedgerTransactionsQuerySchema = Schema.Struct({
  type: Schema.optionalKey(Schema.Literals(TRANSACTION_TYPES)),
  reference_type: Schema.optionalKey(Schema.String),
  page: Schema.optionalKey(PageSchema),
  limit: Schema.optionalKey(LimitSchema),
});

export const ADMIN_LEDGER_DEFAULT_PAGE = 1;
export const ADMIN_LEDGER_DEFAULT_LIMIT = 20;

export function decodeInput<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  input: unknown,
): S["Type"] {
  try {
    return Schema.decodeUnknownSync(schema)(input);
  } catch {
    throw appError("VALIDATION_ERROR");
  }
}
