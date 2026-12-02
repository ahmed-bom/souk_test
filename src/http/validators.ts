import { Schema } from "effect";
import { appError } from "../domain/errors.js";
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
