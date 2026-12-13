import { Schema, SchemaGetter } from "effect";
import {
  DISPUTE_DESCRIPTION_MAX,
  DISPUTE_DESCRIPTION_MIN,
  DISPUTE_NOTE_MAX,
  DISPUTE_NOTE_MIN,
  DISPUTE_REASONS,
  DISPUTE_RESOLUTIONS,
  DISPUTE_STATUS_LABELS,
} from "../domain/dispute.js";
import { appError } from "../domain/errors.js";
import { TRANSACTION_TYPES } from "../domain/ledger.js";
import { LISTING_CONDITIONS } from "../domain/listing.js";
import { OFFER_STATUS_LABELS } from "../domain/offer.js";
import { ORDER_STATUS_LABELS } from "../domain/order.js";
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

export const AdminAuditQuerySchema = Schema.Struct({
  actor: Schema.optionalKey(Schema.String),
  action: Schema.optionalKey(Schema.String),
  entity_type: Schema.optionalKey(Schema.String),
  entity_id: Schema.optionalKey(Schema.String),
  page: Schema.optionalKey(PageSchema),
  limit: Schema.optionalKey(LimitSchema),
});

export const AdminOutboxQuerySchema = Schema.Struct({
  page: Schema.optionalKey(PageSchema),
  limit: Schema.optionalKey(LimitSchema),
});

export const ADMIN_AUDIT_DEFAULT_PAGE = 1;
export const ADMIN_AUDIT_DEFAULT_LIMIT = 20;
export const ADMIN_OUTBOX_DEFAULT_PAGE = 1;
export const ADMIN_OUTBOX_DEFAULT_LIMIT = 20;

const ListingNumberSchema = Schema.NumberFromString.check(Schema.isInt());

export const ListingCreateFormSchema = Schema.Struct({
  title: Schema.String,
  description: Schema.String,
  category_id: Schema.String,
  condition: Schema.Literals(LISTING_CONDITIONS),
  city: Schema.String,
  ask_am: ListingNumberSchema,
  min_offer_am: ListingNumberSchema,
  shipping_am: ListingNumberSchema,
  price_drop_enabled: Schema.Literals(["true", "false"]),
  duration_days: ListingNumberSchema,
});

const ListingPatchFields = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  city: Schema.optionalKey(Schema.String),
  ask_am: Schema.optionalKey(Schema.Number),
  min_offer_am: Schema.optionalKey(Schema.Number),
  shipping_am: Schema.optionalKey(Schema.Number),
  category_id: Schema.optionalKey(Schema.String),
  condition: Schema.optionalKey(Schema.Literals(LISTING_CONDITIONS)),
  price_drop_enabled: Schema.optionalKey(Schema.Boolean),
});

export const CreateOfferSchema = Schema.Struct({
  amount_am: Schema.Number.check(Schema.isInt()),
});

export const CounterOfferSchema = Schema.Struct({
  amount_am: Schema.Number.check(Schema.isInt()),
});

export const OfferListQuerySchema = Schema.Struct({
  role: Schema.optionalKey(Schema.Literals(["buyer", "seller", "admin"])),
  status: Schema.optionalKey(Schema.Literals(OFFER_STATUS_LABELS)),
  page: Schema.optionalKey(PageSchema),
  limit: Schema.optionalKey(LimitSchema),
});

export const OFFERS_DEFAULT_PAGE = 1;
export const OFFERS_DEFAULT_LIMIT = 20;

export const OrderListQuerySchema = Schema.Struct({
  role: Schema.optionalKey(Schema.Literals(["buyer", "seller"])),
  status: Schema.optionalKey(Schema.Literals(ORDER_STATUS_LABELS)),
  page: Schema.optionalKey(PageSchema),
  limit: Schema.optionalKey(LimitSchema),
});

export const AdminOrderListQuerySchema = Schema.Struct({
  status: Schema.optionalKey(Schema.Literals(ORDER_STATUS_LABELS)),
  q: Schema.optionalKey(Schema.Trim.pipe(Schema.check(Schema.isMaxLength(200)))),
  page: Schema.optionalKey(PageSchema),
  limit: Schema.optionalKey(LimitSchema),
});

export const ORDERS_DEFAULT_PAGE = 1;
export const ORDERS_DEFAULT_LIMIT = 20;

const CarrierSchema = Schema.Trim.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(80)));

const TrackingNumberSchema = Schema.Trim.pipe(
  Schema.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
);

export const ShipOrderSchema = Schema.Struct({
  carrier: CarrierSchema,
  tracking_number: TrackingNumberSchema,
});

const CANCEL_REASON_MIN = 1;
const CANCEL_REASON_MAX = 200;

export const CancelOrderSchema = Schema.Struct({
  reason: Schema.Trim.pipe(
    Schema.check(Schema.isMinLength(CANCEL_REASON_MIN), Schema.isMaxLength(CANCEL_REASON_MAX)),
  ),
});

export const SuspendUserSchema = Schema.Struct({
  reason: Schema.Trim.pipe(
    Schema.check(Schema.isMinLength(CANCEL_REASON_MIN), Schema.isMaxLength(CANCEL_REASON_MAX)),
  ),
});

export const AdminUsersQuerySchema = Schema.Struct({
  q: Schema.optionalKey(Schema.Trim.pipe(Schema.check(Schema.isMaxLength(CANCEL_REASON_MAX)))),
  status: Schema.optionalKey(Schema.Literals(["active", "suspended"])),
  kyc_status: Schema.optionalKey(
    Schema.Literals(["not_submitted", "pending", "approved", "rejected"]),
  ),
  page: Schema.optionalKey(PageSchema),
  limit: Schema.optionalKey(LimitSchema),
});

export const ADMIN_USERS_DEFAULT_PAGE = 1;
export const ADMIN_USERS_DEFAULT_LIMIT = 20;

const DisputeDescriptionSchema = Schema.Trim.pipe(
  Schema.check(
    Schema.isMinLength(DISPUTE_DESCRIPTION_MIN),
    Schema.isMaxLength(DISPUTE_DESCRIPTION_MAX),
  ),
);

const DisputeNoteSchema = Schema.Trim.pipe(
  Schema.check(Schema.isMinLength(DISPUTE_NOTE_MIN), Schema.isMaxLength(DISPUTE_NOTE_MAX)),
);

export const DisputeCreateSchema = Schema.Struct({
  reason: Schema.Literals(DISPUTE_REASONS),
  description: DisputeDescriptionSchema,
});

const REVIEW_RATING_MIN = 1;
const REVIEW_RATING_MAX = 5;
const REVIEW_COMMENT_MAX = 500;

const ReviewCommentSchema = Schema.Trim.pipe(
  Schema.check(Schema.isMaxLength(REVIEW_COMMENT_MAX)),
  Schema.decodeTo(Schema.NullOr(Schema.String), {
    decode: SchemaGetter.transform((comment) => (comment === "" ? null : comment)),
    encode: SchemaGetter.transform((comment) => comment ?? ""),
  }),
);

export const ReviewCreateSchema = Schema.Struct({
  rating: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(REVIEW_RATING_MIN),
    Schema.isLessThanOrEqualTo(REVIEW_RATING_MAX),
  ),
  comment: Schema.optionalKey(Schema.NullOr(ReviewCommentSchema)),
});

export const DisputeResolveSchema = Schema.Struct({
  resolution: Schema.Literals(DISPUTE_RESOLUTIONS),
  note: DisputeNoteSchema,
});

export const DisputeListQuerySchema = Schema.Struct({
  status: Schema.optionalKey(Schema.Literals(DISPUTE_STATUS_LABELS)),
  role: Schema.optionalKey(Schema.Literals(["buyer", "seller"])),
  page: Schema.optionalKey(PageSchema),
  limit: Schema.optionalKey(LimitSchema),
});

export const DISPUTES_DEFAULT_PAGE = 1;
export const DISPUTES_DEFAULT_LIMIT = 20;

export const NotificationListQuerySchema = Schema.Struct({
  unread: Schema.optionalKey(Schema.Literals(["true", "false"])),
  page: Schema.optionalKey(PageSchema),
  limit: Schema.optionalKey(LimitSchema),
});

export const NOTIFICATIONS_DEFAULT_PAGE = 1;
export const NOTIFICATIONS_DEFAULT_LIMIT = 20;

export const ListingUpdateSchema = ListingPatchFields.pipe(
  Schema.check(
    Schema.makeFilter(
      (input: typeof ListingPatchFields.Type) =>
        input.title !== undefined ||
        input.description !== undefined ||
        input.city !== undefined ||
        input.ask_am !== undefined ||
        input.min_offer_am !== undefined ||
        input.shipping_am !== undefined ||
        input.category_id !== undefined ||
        input.condition !== undefined ||
        input.price_drop_enabled !== undefined,
    ),
  ),
);

export const AdminListingsQuerySchema = Schema.Struct({
  status: Schema.optionalKey(Schema.Literals(["active", "paused", "sold", "expired", "removed"])),
  page: Schema.optionalKey(PageSchema),
  limit: Schema.optionalKey(LimitSchema),
});

const LISTING_REMOVAL_REASON_MIN = 3;
const LISTING_REMOVAL_REASON_MAX = 500;

export const AdminListingRemoveSchema = Schema.Struct({
  reason: Schema.Trim.pipe(
    Schema.check(
      Schema.isMinLength(LISTING_REMOVAL_REASON_MIN),
      Schema.isMaxLength(LISTING_REMOVAL_REASON_MAX),
    ),
  ),
});

const ListingSearchTextSchema = Schema.Trim.pipe(Schema.check(Schema.isMaxLength(200)));
const ListingSearchSlugSchema = Schema.Trim.pipe(
  Schema.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
);
const ListingAskFilterSchema = Schema.NumberFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
);

export const ListingSearchQuerySchema = Schema.Struct({
  q: Schema.optionalKey(ListingSearchTextSchema),
  category: Schema.optionalKey(ListingSearchSlugSchema),
  condition: Schema.optionalKey(Schema.Literals(LISTING_CONDITIONS)),
  city: Schema.optionalKey(ListingSearchTextSchema),
  min: Schema.optionalKey(ListingAskFilterSchema),
  max: Schema.optionalKey(ListingAskFilterSchema),
  sort: Schema.optionalKey(Schema.Literals(["newest", "price_asc", "price_desc"])),
  page: Schema.optionalKey(PageSchema),
  limit: Schema.optionalKey(LimitSchema),
});

export const SellerProfileQuerySchema = Schema.Struct({
  page: Schema.optionalKey(PageSchema),
  limit: Schema.optionalKey(LimitSchema),
});

const CATEGORY_NAME_MIN = 2;
const CATEGORY_NAME_MAX = 80;
const CATEGORY_SLUG_MIN = 2;
const CATEGORY_SLUG_MAX = 64;
const CATEGORY_SORT_ORDER_MAX = 1_000_000;

const CategoryNameSchema = Schema.Trim.pipe(
  Schema.check(Schema.isMinLength(CATEGORY_NAME_MIN), Schema.isMaxLength(CATEGORY_NAME_MAX)),
);

const CategorySlugSchema = Schema.Trim.pipe(
  Schema.check(
    Schema.isMinLength(CATEGORY_SLUG_MIN),
    Schema.isMaxLength(CATEGORY_SLUG_MAX),
    Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  ),
);

const CategorySortOrderSchema = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(CATEGORY_SORT_ORDER_MAX),
);

export const CreateCategorySchema = Schema.Struct({
  name_fr: CategoryNameSchema,
  slug: CategorySlugSchema,
  sort_order: Schema.optionalKey(CategorySortOrderSchema),
});

const CategoryPatchFields = Schema.Struct({
  name_fr: Schema.optionalKey(CategoryNameSchema),
  slug: Schema.optionalKey(CategorySlugSchema),
  sort_order: Schema.optionalKey(CategorySortOrderSchema),
});

export const UpdateCategorySchema = CategoryPatchFields.pipe(
  Schema.check(
    Schema.makeFilter(
      (input: typeof CategoryPatchFields.Type) =>
        input.name_fr !== undefined || input.slug !== undefined || input.sort_order !== undefined,
    ),
  ),
);

const DEMO_TIME_HOUR_MS = 3_600_000;
const DEMO_TIME_DAY_MS = 86_400_000;
const DEMO_TIME_MAX_DELTA_MS = 2_592_000_000;

const DemoTimeFields = Schema.Struct({
  action: Schema.Literals(["advance", "reset"]),
  hours: Schema.optionalKey(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(720),
    ),
  ),
  days: Schema.optionalKey(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(30),
    ),
  ),
});

export const DemoTimeSchema = DemoTimeFields.pipe(
  Schema.check(
    Schema.makeFilter((input: typeof DemoTimeFields.Type) => {
      if (input.action !== "advance") {
        return input.hours === undefined && input.days === undefined;
      }
      if (input.hours === undefined && input.days === undefined) {
        return false;
      }
      const deltaMs = (input.hours ?? 0) * DEMO_TIME_HOUR_MS + (input.days ?? 0) * DEMO_TIME_DAY_MS;
      return deltaMs <= DEMO_TIME_MAX_DELTA_MS;
    }),
  ),
);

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
