import { formatAm, formatMad, fromMinor } from "./money.js";

export const NOTIFICATION_TYPES = [
  "EMAIL_VERIFICATION",
  "PASSWORD_RESET",
  "KYC_SUBMITTED",
  "KYC_APPROVED",
  "KYC_REJECTED",
  "WALLET_TOPUP",
  "AM_PURCHASE",
  "AM_REDEMPTION",
  "LISTING_PUBLISHED",
  "LISTING_PAUSED",
  "LISTING_RESUMED",
  "LISTING_REMOVED",
  "LISTING_EXPIRED",
  "LISTING_SOLD",
  "OFFER_RECEIVED",
  "OFFER_ACCEPTED",
  "OFFER_REJECTED",
  "OFFER_COUNTERED",
  "OFFER_WITHDRAWN",
  "OFFER_EXPIRED",
  "ORDER_FUNDED",
  "ORDER_SHIPPED",
  "ORDER_DELIVERED",
  "ORDER_COMPLETED",
  "ORDER_CANCELLED",
  "ORDER_DISPUTED",
  "DISPUTE_RESOLVED",
  "REVIEW_RECEIVED",
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export type NotificationContent = {
  type: NotificationType;
  title: string;
  body: string;
};

function content(type: NotificationType, title: string, body: string): NotificationContent {
  return { type, title, body };
}

export function emailVerificationNotification(): NotificationContent {
  return content(
    "EMAIL_VERIFICATION",
    "Adresse e-mail vérifiée",
    "Votre adresse e-mail a été vérifiée avec succès. Bienvenue sur Souk !",
  );
}

export function passwordResetNotification(): NotificationContent {
  return content(
    "PASSWORD_RESET",
    "Mot de passe réinitialisé",
    "Votre mot de passe a été réinitialisé avec succès. Si vous n'êtes pas à l'origine de cette action, contactez le support.",
  );
}

export function kycSubmittedNotification(): NotificationContent {
  return content(
    "KYC_SUBMITTED",
    "Vérification d'identité reçue",
    "Nous avons bien reçu votre demande de vérification d'identité. Elle sera examinée prochainement.",
  );
}

export function kycApprovedNotification(): NotificationContent {
  return content(
    "KYC_APPROVED",
    "Identité vérifiée",
    "Votre identité a été vérifiée avec succès. Vous pouvez désormais vendre et acheter sur Souk.",
  );
}

export function kycRejectedNotification(reason: string): NotificationContent {
  return content(
    "KYC_REJECTED",
    "Vérification d'identité refusée",
    `Votre demande de vérification d'identité a été refusée. Motif : ${reason}`,
  );
}

export function walletTopupNotification(amountMad: number): NotificationContent {
  return content(
    "WALLET_TOPUP",
    "Portefeuille rechargé",
    `Votre portefeuille a été rechargé de ${formatMad(fromMinor(amountMad))}.`,
  );
}

export function amPurchaseNotification(amountMad: number, amCredited: number): NotificationContent {
  return content(
    "AM_PURCHASE",
    "Achat d'AM",
    `Vous avez acheté ${formatAm(fromMinor(amCredited))} pour ${formatMad(fromMinor(amountMad))}.`,
  );
}

export function amRedemptionNotification(
  amountAm: number,
  madCredited: number,
): NotificationContent {
  return content(
    "AM_REDEMPTION",
    "Vente d'AM",
    `Vous avez vendu ${formatAm(fromMinor(amountAm))} et reçu ${formatMad(fromMinor(madCredited))}.`,
  );
}

export function listingPublishedNotification(listingTitle: string): NotificationContent {
  return content(
    "LISTING_PUBLISHED",
    "Annonce publiée",
    `Votre annonce « ${listingTitle} » est en ligne.`,
  );
}

export function listingPausedNotification(listingTitle: string): NotificationContent {
  return content(
    "LISTING_PAUSED",
    "Annonce mise en pause",
    `Votre annonce « ${listingTitle} » est en pause et ne reçoit plus de nouvelles offres.`,
  );
}

export function listingResumedNotification(listingTitle: string): NotificationContent {
  return content(
    "LISTING_RESUMED",
    "Annonce reprise",
    `Votre annonce « ${listingTitle} » est de nouveau en ligne.`,
  );
}

export function listingRemovedNotification(listingTitle: string): NotificationContent {
  return content(
    "LISTING_REMOVED",
    "Annonce retirée",
    `Votre annonce « ${listingTitle} » a été retirée.`,
  );
}

export function listingExpiredNotification(listingTitle: string): NotificationContent {
  return content(
    "LISTING_EXPIRED",
    "Annonce expirée",
    `Votre annonce « ${listingTitle} » a expiré.`,
  );
}

export function listingSoldNotification(listingTitle: string): NotificationContent {
  return content(
    "LISTING_SOLD",
    "Annonce vendue",
    `Votre annonce « ${listingTitle} » a été vendue.`,
  );
}

export function offerReceivedNotification(
  listingTitle: string,
  amountAm: number,
): NotificationContent {
  return content(
    "OFFER_RECEIVED",
    "Nouvelle offre reçue",
    `Vous avez reçu une offre de ${formatAm(fromMinor(amountAm))} pour « ${listingTitle} ».`,
  );
}

export function offerWithdrawnNotification(
  listingTitle: string,
  amountAm: number,
): NotificationContent {
  return content(
    "OFFER_WITHDRAWN",
    "Offre retirée",
    `L'acheteur a retiré son offre de ${formatAm(fromMinor(amountAm))} pour « ${listingTitle} ».`,
  );
}

export function offerRejectedNotification(
  listingTitle: string,
  amountAm: number,
): NotificationContent {
  return content(
    "OFFER_REJECTED",
    "Offre refusée",
    `Votre offre de ${formatAm(fromMinor(amountAm))} pour « ${listingTitle} » a été refusée.`,
  );
}

export function offerAcceptedNotification(
  listingTitle: string,
  amountAm: number,
): NotificationContent {
  return content(
    "OFFER_ACCEPTED",
    "Offre acceptée",
    `L'offre de ${formatAm(fromMinor(amountAm))} pour « ${listingTitle} » a été acceptée.`,
  );
}

export function offerCounteredNotification(
  listingTitle: string,
  amountAm: number,
): NotificationContent {
  return content(
    "OFFER_COUNTERED",
    "Contre-offre reçue",
    `Le vendeur propose ${formatAm(fromMinor(amountAm))} pour « ${listingTitle} ».`,
  );
}

export function offerExpiredNotification(
  listingTitle: string,
  amountAm: number,
): NotificationContent {
  return content(
    "OFFER_EXPIRED",
    "Offre expirée",
    `Votre offre de ${formatAm(fromMinor(amountAm))} pour « ${listingTitle} » a expiré.`,
  );
}

export function orderFundedNotification(
  listingTitle: string,
  totalAm: number,
): NotificationContent {
  return content(
    "ORDER_FUNDED",
    "Commande financée",
    `La commande pour « ${listingTitle} » (${formatAm(fromMinor(totalAm))}) est financée et en attente d'expédition.`,
  );
}

export function orderShippedNotification(
  listingTitle: string,
  carrier: string,
): NotificationContent {
  return content(
    "ORDER_SHIPPED",
    "Commande expédiée",
    `Votre commande « ${listingTitle} » a été expédiée par ${carrier}.`,
  );
}

export function orderDeliveredNotification(listingTitle: string): NotificationContent {
  return content(
    "ORDER_DELIVERED",
    "Commande livrée",
    `La commande « ${listingTitle} » a été livrée.`,
  );
}

export function orderCompletedNotification(
  listingTitle: string,
  totalAm: number,
): NotificationContent {
  return content(
    "ORDER_COMPLETED",
    "Commande terminée",
    `La commande « ${listingTitle} » (${formatAm(fromMinor(totalAm))}) est terminée.`,
  );
}

export function orderCancelledNotification(
  listingTitle: string,
  totalAm: number,
): NotificationContent {
  return content(
    "ORDER_CANCELLED",
    "Commande annulée",
    `La commande « ${listingTitle} » (${formatAm(fromMinor(totalAm))}) a été annulée.`,
  );
}

export function orderDisputedNotification(listingTitle: string): NotificationContent {
  return content(
    "ORDER_DISPUTED",
    "Litige ouvert",
    `Un litige a été ouvert pour la commande « ${listingTitle} ».`,
  );
}

export function disputeResolvedNotification(
  listingTitle: string,
  note: string,
): NotificationContent {
  return content(
    "DISPUTE_RESOLVED",
    "Litige résolu",
    `Le litige pour « ${listingTitle} » est résolu : ${note}`,
  );
}

export function reviewReceivedNotification(
  listingTitle: string,
  rating: number,
): NotificationContent {
  return content(
    "REVIEW_RECEIVED",
    "Nouvel avis reçu",
    `Vous avez reçu un avis de ${rating}/5 pour « ${listingTitle} ».`,
  );
}
