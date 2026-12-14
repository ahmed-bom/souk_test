import { readFileSync } from "node:fs";
import path from "node:path";
import { addBusinessDays } from "../domain/business-days.js";
import { FEE_AM } from "../domain/fees.js";
import type { LedgerAccountRef } from "../domain/ledger.js";
import { listingExpiresAt } from "../domain/listing.js";
import {
  emailVerificationNotification,
  kycApprovedNotification,
  kycRejectedNotification,
  kycSubmittedNotification,
  listingPublishedNotification,
  listingSoldNotification,
  offerAcceptedNotification,
  offerCounteredNotification,
  offerReceivedNotification,
  orderCancelledNotification,
  orderCompletedNotification,
  orderDeliveredNotification,
  orderDisputedNotification,
  orderFundedNotification,
  orderShippedNotification,
  reviewReceivedNotification,
} from "../domain/notification.js";
import { COUNTER_TTL_MS, encodeListingSnapshot, OFFER_TTL_MS } from "../domain/offer.js";
import type { Clock } from "../lib/clock.js";
import type { Crypto } from "../lib/crypto.js";
import type { Files } from "../lib/files.js";
import { createLedgerService } from "../services/ledger.service.js";
import { notify } from "../services/notification.service.js";
import { type DbClient, type SoukDb, withTransaction } from "./client.js";
import {
  auditLog,
  categories,
  disputes,
  kycSubmissions,
  listingImages,
  listings,
  offers,
  orders,
  reviews,
  users,
} from "./schema.js";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const WELCOME_BONUS_MAD = 100_000;

export const DEMO_PASSWORD = "Demo1234!";

function seedId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function days(n: number): number {
  return n * DAY_MS;
}

type UserKey =
  | "admin"
  | "amina"
  | "youssef"
  | "salma"
  | "karim"
  | "fatima"
  | "mehdi"
  | "nadia"
  | "hamza";

type UserPlan = {
  key: UserKey;
  id: string;
  email: string;
  name: string;
  role: "ADMIN" | "USER";
  verified: boolean;
  kycStatus: "APPROVED" | "PENDING";
  targetMad: number;
  targetAmAvailable: number;
};

const USERS: UserPlan[] = [
  {
    key: "admin",
    id: seedId(1001),
    email: "admin@souk.ma",
    name: "Admin Souk",
    role: "ADMIN",
    verified: true,
    kycStatus: "APPROVED",
    targetMad: 0,
    targetAmAvailable: 0,
  },
  {
    key: "amina",
    id: seedId(1002),
    email: "amina@souk.ma",
    name: "Amina El Fassi",
    role: "USER",
    verified: true,
    kycStatus: "APPROVED",
    targetMad: 500_000,
    targetAmAvailable: 100_000,
  },
  {
    key: "youssef",
    id: seedId(1003),
    email: "youssef@souk.ma",
    name: "Youssef Bennani",
    role: "USER",
    verified: true,
    kycStatus: "APPROVED",
    targetMad: 400_000,
    targetAmAvailable: 80_000,
  },
  {
    key: "salma",
    id: seedId(1004),
    email: "salma@souk.ma",
    name: "Salma Ait Ali",
    role: "USER",
    verified: true,
    kycStatus: "APPROVED",
    targetMad: 600_000,
    targetAmAvailable: 150_000,
  },
  {
    key: "karim",
    id: seedId(1005),
    email: "karim@souk.ma",
    name: "Karim Haddad",
    role: "USER",
    verified: true,
    kycStatus: "APPROVED",
    targetMad: 2_000_000,
    targetAmAvailable: 200_000,
  },
  {
    key: "fatima",
    id: seedId(1006),
    email: "fatima@souk.ma",
    name: "Fatima Zahra",
    role: "USER",
    verified: true,
    kycStatus: "APPROVED",
    targetMad: 1_500_000,
    targetAmAvailable: 120_000,
  },
  {
    key: "mehdi",
    id: seedId(1007),
    email: "mehdi@souk.ma",
    name: "Mehdi Alaoui",
    role: "USER",
    verified: true,
    kycStatus: "APPROVED",
    targetMad: 1_000_000,
    targetAmAvailable: 80_000,
  },
  {
    key: "nadia",
    id: seedId(1008),
    email: "nadia@souk.ma",
    name: "Nadia Berrada",
    role: "USER",
    verified: true,
    kycStatus: "APPROVED",
    targetMad: 2_500_000,
    targetAmAvailable: 300_000,
  },
  {
    key: "hamza",
    id: seedId(1009),
    email: "hamza@souk.ma",
    name: "Hamza Idrissi",
    role: "USER",
    verified: false,
    kycStatus: "PENDING",
    targetMad: 0,
    targetAmAvailable: 0,
  },
];

export const DEMO_ADMIN_ID = seedId(1001);
export const DEMO_HAMZA_ID = seedId(1009);
export const DEMO_VERIFIED_EMAILS = USERS.filter((user) => user.verified).map((user) => user.email);

type ListingPlan = {
  key: string;
  id: string;
  title: string;
  description: string;
  seller: UserKey;
  categorySlug: string;
  condition: string;
  city: string;
  askAm: number;
  initialAskAm: number;
  minOfferAm: number;
  shippingAm: number;
  priceDropEnabled: boolean;
  status: string;
  durationDays: number;
  createdAgoMs: number;
  photo: string;
  soldAgoMs?: number;
  removedAgoMs?: number;
  removalReason?: string;
};

const LISTINGS: ListingPlan[] = [
  {
    key: "casque",
    id: seedId(2001),
    title: "Casque Bluetooth à réduction de bruit",
    description:
      "Casque Bluetooth à réduction de bruit active, autonomie longue et son immersif. État excellent, livré avec son câble de charge.",
    seller: "amina",
    categorySlug: "electronique",
    condition: "COMME_NEUF",
    city: "Casablanca",
    askAm: 44_800,
    initialAskAm: 45_000,
    minOfferAm: 25_000,
    shippingAm: 3_000,
    priceDropEnabled: true,
    status: "ACTIVE",
    durationDays: 14,
    createdAgoMs: days(6),
    photo: "casque-bluetooth.webp",
  },
  {
    key: "montre",
    id: seedId(2002),
    title: "Montre connectée sport GPS",
    description:
      "Montre connectée sport avec GPS intégré, suivi de course et étanchéité. Bracelet en bon état, livrée avec son chargeur.",
    seller: "youssef",
    categorySlug: "mode",
    condition: "COMME_NEUF",
    city: "Rabat",
    askAm: 90_000,
    initialAskAm: 90_000,
    minOfferAm: 50_000,
    shippingAm: 4_000,
    priceDropEnabled: false,
    status: "ACTIVE",
    durationDays: 14,
    createdAgoMs: days(6),
    photo: "montre-connectee.webp",
  },
  {
    key: "tapis",
    id: seedId(2003),
    title: "Tapis berbère fait main 200x300",
    description:
      "Tapis berbère tissé main, laine naturelle aux motifs traditionnels, dimensions 200 x 300 cm. Pièce unique confectionnée au Maroc.",
    seller: "salma",
    categorySlug: "maison",
    condition: "NEUF",
    city: "Marrakech",
    askAm: 120_000,
    initialAskAm: 120_000,
    minOfferAm: 80_000,
    shippingAm: 8_000,
    priceDropEnabled: false,
    status: "ACTIVE",
    durationDays: 30,
    createdAgoMs: days(5),
    photo: "tapis-berbere.webp",
  },
  {
    key: "smartphone",
    id: seedId(2004),
    title: "Smartphone Pixel 8 Pro 128 Go",
    description:
      "Smartphone Pixel 8 Pro 128 Go, écran impeccable et batterie en très bon état. Appareil débloqué, livré avec sa boîte d'origine.",
    seller: "amina",
    categorySlug: "electronique",
    condition: "NEUF",
    city: "Casablanca",
    askAm: 450_000,
    initialAskAm: 450_000,
    minOfferAm: 300_000,
    shippingAm: 5_000,
    priceDropEnabled: false,
    status: "ACTIVE",
    durationDays: 14,
    createdAgoMs: days(4),
    photo: "smartphone-pixel.webp",
  },
  {
    key: "enceinte",
    id: seedId(2005),
    title: "Enceinte portable étanche",
    description:
      "Enceinte portable étanche Bluetooth avec basses puissantes et autonomie de plusieurs heures. Idéale pour les sorties en plein air.",
    seller: "youssef",
    categorySlug: "electronique",
    condition: "NEUF",
    city: "Rabat",
    askAm: 35_000,
    initialAskAm: 35_000,
    minOfferAm: 20_000,
    shippingAm: 3_000,
    priceDropEnabled: false,
    status: "ACTIVE",
    durationDays: 7,
    createdAgoMs: days(3),
    photo: "enceinte-portable.webp",
  },
  {
    key: "the",
    id: seedId(2006),
    title: "Service à thé artisanal 12 pièces",
    description:
      "Service à thé artisanal marocain en métal gravé, douze pièces avec plateau assorti. Finition traditionnelle faite main à Fès.",
    seller: "salma",
    categorySlug: "maison",
    condition: "NEUF",
    city: "Marrakech",
    askAm: 28_000,
    initialAskAm: 28_000,
    minOfferAm: 18_000,
    shippingAm: 4_000,
    priceDropEnabled: false,
    status: "ACTIVE",
    durationDays: 30,
    createdAgoMs: days(6),
    photo: "service-the.webp",
  },
  {
    key: "lampe",
    id: seedId(2007),
    title: "Lampe de bureau en bois",
    description:
      "Lampe de bureau en bois massif au design simple et chaleureux. Éclairage doux, parfaite pour un bureau ou une table de chevet.",
    seller: "salma",
    categorySlug: "maison",
    condition: "COMME_NEUF",
    city: "Marrakech",
    askAm: 50_000,
    initialAskAm: 50_000,
    minOfferAm: 30_000,
    shippingAm: 2_500,
    priceDropEnabled: false,
    status: "ACTIVE",
    durationDays: 14,
    createdAgoMs: days(5),
    photo: "lampe-bureau.webp",
  },
  {
    key: "velo",
    id: seedId(2008),
    title: "Vélo de ville robuste",
    description:
      "Vélo de ville robuste à cadre en acier, vitesses fluides et freins fiables. Révisé et prêt à rouler en ville au quotidien.",
    seller: "amina",
    categorySlug: "sport",
    condition: "BON_ETAT",
    city: "Casablanca",
    askAm: 60_000,
    initialAskAm: 60_000,
    minOfferAm: 30_000,
    shippingAm: 4_000,
    priceDropEnabled: false,
    status: "SOLD",
    durationDays: 30,
    createdAgoMs: days(3),
    photo: "velo-ville.webp",
    soldAgoMs: days(1),
  },
  {
    key: "appareil",
    id: seedId(2009),
    title: "Appareil photo argentique mécanique",
    description:
      "Appareil photo argentique mécanique avec objectif lumineux, fonctionne parfaitement. Idéal pour les amateurs de photographie ancienne.",
    seller: "youssef",
    categorySlug: "collection",
    condition: "BON_ETAT",
    city: "Rabat",
    askAm: 80_000,
    initialAskAm: 80_000,
    minOfferAm: 40_000,
    shippingAm: 5_000,
    priceDropEnabled: false,
    status: "SOLD",
    durationDays: 30,
    createdAgoMs: days(5),
    photo: "appareil-photo-argentique.webp",
    soldAgoMs: days(3),
  },
  {
    key: "sac",
    id: seedId(2010),
    title: "Sac en cuir véritable marocain",
    description:
      "Sac en cuir véritable marocain, finition soignée et bandoulière confortable. Cuir souple patiné avec le temps, très bon état général.",
    seller: "salma",
    categorySlug: "mode",
    condition: "COMME_NEUF",
    city: "Marrakech",
    askAm: 70_000,
    initialAskAm: 70_000,
    minOfferAm: 40_000,
    shippingAm: 3_500,
    priceDropEnabled: false,
    status: "SOLD",
    durationDays: 30,
    createdAgoMs: days(12),
    photo: "sac-cuir.webp",
    soldAgoMs: days(10),
  },
  {
    key: "ecouteurs",
    id: seedId(2011),
    title: "Écouteurs sans fil Bluetooth",
    description:
      "Écouteurs sans fil Bluetooth avec boîtier de charge rapide et son clair. Appairage facile et maintien confortable dans l'oreille.",
    seller: "amina",
    categorySlug: "electronique",
    condition: "NEUF",
    city: "Casablanca",
    askAm: 25_000,
    initialAskAm: 25_000,
    minOfferAm: 15_000,
    shippingAm: 2_000,
    priceDropEnabled: false,
    status: "SOLD",
    durationDays: 30,
    createdAgoMs: days(26),
    photo: "ecouteurs-sans-fil.webp",
    soldAgoMs: days(24),
  },
  {
    key: "casque-moto",
    id: seedId(2012),
    title: "Casque de moto intégral homologué",
    description:
      "Casque de moto intégral homologué, visière antireflet et ventilation efficace. Taille confortable avec intérieur amovible et lavable.",
    seller: "youssef",
    categorySlug: "auto",
    condition: "NEUF",
    city: "Rabat",
    askAm: 90_000,
    initialAskAm: 90_000,
    minOfferAm: 50_000,
    shippingAm: 6_000,
    priceDropEnabled: false,
    status: "SOLD",
    durationDays: 30,
    createdAgoMs: days(25),
    photo: "casque-moto.webp",
    soldAgoMs: days(23),
  },
  {
    key: "plante",
    id: seedId(2013),
    title: "Plante d'intérieur en pot terre cuite",
    description:
      "Plante d'intérieur verte en pot en terre cuite, feuillage dense et sain. Facile d'entretien, parfaite pour égayer un salon lumineux.",
    seller: "salma",
    categorySlug: "maison",
    condition: "COMME_NEUF",
    city: "Marrakech",
    askAm: 18_000,
    initialAskAm: 18_000,
    minOfferAm: 10_000,
    shippingAm: 2_500,
    priceDropEnabled: false,
    status: "SOLD",
    durationDays: 30,
    createdAgoMs: days(8),
    photo: "plante-interieur.webp",
    soldAgoMs: days(6),
  },
  {
    key: "livre",
    id: seedId(2014),
    title: "Livre ancien relié en cuir",
    description:
      "Livre ancien relié en cuir à dorure sur tranche, édition illustrée en français. Bel exemplaire pour les amateurs de livres rares.",
    seller: "amina",
    categorySlug: "autres",
    condition: "BON_ETAT",
    city: "Fès",
    askAm: 12_000,
    initialAskAm: 12_000,
    minOfferAm: 7_000,
    shippingAm: 1_500,
    priceDropEnabled: false,
    status: "SOLD",
    durationDays: 30,
    createdAgoMs: days(14),
    photo: "livre-ancien.webp",
    soldAgoMs: days(12),
  },
  {
    key: "huile",
    id: seedId(2015),
    title: "Huile de coco naturelle 500 ml",
    description:
      "Huile de coco naturelle pressée à froid, format familial de 500 ml. Idéale pour la cuisine, les cheveux et les soins du corps.",
    seller: "salma",
    categorySlug: "beaute",
    condition: "NEUF",
    city: "Agadir",
    askAm: 9_000,
    initialAskAm: 9_000,
    minOfferAm: 5_000,
    shippingAm: 1_500,
    priceDropEnabled: true,
    status: "ACTIVE",
    durationDays: 14,
    createdAgoMs: days(2),
    photo: "huile-coco.webp",
  },
  {
    key: "baskets",
    id: seedId(2016),
    title: "Baskets blanches en cuir premium",
    description:
      "Baskets blanches en cuir, portées quelques fois seulement et nettoyées avec soin. Semelles en excellent état, finition premium.",
    seller: "amina",
    categorySlug: "mode",
    condition: "COMME_NEUF",
    city: "Tanger",
    askAm: 45_000,
    initialAskAm: 45_000,
    minOfferAm: 25_000,
    shippingAm: 3_500,
    priceDropEnabled: true,
    status: "ACTIVE",
    durationDays: 30,
    createdAgoMs: days(3),
    photo: "baskets-blanches.webp",
  },
  {
    key: "raquette",
    id: seedId(2017),
    title: "Raquette de tennis en carbone",
    description:
      "Raquette de tennis en carbone léger avec grip récent et cordage en bon état. Équilibre polyvalent adapté aux joueurs intermédiaires.",
    seller: "youssef",
    categorySlug: "sport",
    condition: "BON_ETAT",
    city: "Casablanca",
    askAm: 38_000,
    initialAskAm: 38_000,
    minOfferAm: 20_000,
    shippingAm: 3_000,
    priceDropEnabled: false,
    status: "ACTIVE",
    durationDays: 7,
    createdAgoMs: days(1),
    photo: "raquette-tennis.webp",
  },
  {
    key: "yoga",
    id: seedId(2018),
    title: "Tapis de yoga antidérapant épais",
    description:
      "Tapis de yoga antidérapant épais avec sangle de transport assortie. Surface stable et confortable pour la pratique quotidienne.",
    seller: "youssef",
    categorySlug: "sport",
    condition: "NEUF",
    city: "Rabat",
    askAm: 15_000,
    initialAskAm: 15_000,
    minOfferAm: 8_000,
    shippingAm: 2_000,
    priceDropEnabled: false,
    status: "PAUSED",
    durationDays: 14,
    createdAgoMs: days(4),
    photo: "tapis-yoga.webp",
  },
  {
    key: "echarpe",
    id: seedId(2019),
    title: "Écharpe en laine tissée main",
    description:
      "Écharpe en laine tissée main aux couleurs chaudes, très douce et chaude pour l'hiver. Motifs traditionnels marocains tissés avec soin.",
    seller: "salma",
    categorySlug: "mode",
    condition: "COMME_NEUF",
    city: "Fès",
    askAm: 6_000,
    initialAskAm: 6_000,
    minOfferAm: 3_500,
    shippingAm: 1_000,
    priceDropEnabled: false,
    status: "EXPIRED",
    durationDays: 7,
    createdAgoMs: days(20),
    photo: "echarpe-laine.webp",
  },
  {
    key: "savon",
    id: seedId(2020),
    title: "Savon artisanal à l'huile d'argan",
    description:
      "Savon artisanal à l'huile d'argan et au rhassoul, séché naturellement. Barre douce et parfumée, fabriquée artisanalement au Maroc.",
    seller: "amina",
    categorySlug: "beaute",
    condition: "NEUF",
    city: "Marrakech",
    askAm: 4_000,
    initialAskAm: 4_000,
    minOfferAm: 2_500,
    shippingAm: 1_000,
    priceDropEnabled: false,
    status: "REMOVED",
    durationDays: 14,
    createdAgoMs: days(10),
    photo: "savon-artisanal.webp",
    removedAgoMs: days(5),
    removalReason: "Annonce retirée par l'administration : photographies non conformes au produit.",
  },
];

type OfferPlan = {
  key: string;
  id: string;
  listingKey: string;
  buyer: UserKey;
  amountAm: number;
  kind: "BUYER_OFFER" | "SELLER_COUNTER";
  status: string;
  createdAgoMs: number;
  parentKey?: string;
  respondedAgoMs?: number;
  snapshotAskAm?: number;
};

const OFFERS: OfferPlan[] = [
  {
    key: "casque-fatima",
    id: seedId(4001),
    listingKey: "casque",
    buyer: "fatima",
    amountAm: 30_000,
    kind: "BUYER_OFFER",
    status: "PENDING",
    createdAgoMs: HOUR_MS,
    snapshotAskAm: 45_000,
  },
  {
    key: "casque-mehdi",
    id: seedId(4002),
    listingKey: "casque",
    buyer: "mehdi",
    amountAm: 28_000,
    kind: "BUYER_OFFER",
    status: "PENDING",
    createdAgoMs: HOUR_MS,
    snapshotAskAm: 44_900,
  },
  {
    key: "pixel-nadia",
    id: seedId(4003),
    listingKey: "smartphone",
    buyer: "nadia",
    amountAm: 380_000,
    kind: "BUYER_OFFER",
    status: "PENDING",
    createdAgoMs: 2 * HOUR_MS,
  },
  {
    key: "tapis-karim",
    id: seedId(4004),
    listingKey: "tapis",
    buyer: "karim",
    amountAm: 85_000,
    kind: "BUYER_OFFER",
    status: "PENDING",
    createdAgoMs: 3 * HOUR_MS,
  },
  {
    key: "lampe-youssef",
    id: seedId(4005),
    listingKey: "lampe",
    buyer: "youssef",
    amountAm: 40_000,
    kind: "BUYER_OFFER",
    status: "PENDING",
    createdAgoMs: 4 * HOUR_MS,
  },
  {
    key: "montre-parent",
    id: seedId(4006),
    listingKey: "montre",
    buyer: "karim",
    amountAm: 55_000,
    kind: "BUYER_OFFER",
    status: "COUNTERED",
    createdAgoMs: 2 * HOUR_MS,
    respondedAgoMs: HOUR_MS,
  },
  {
    key: "montre-counter",
    id: seedId(4007),
    listingKey: "montre",
    buyer: "karim",
    amountAm: 65_000,
    kind: "SELLER_COUNTER",
    status: "PENDING",
    createdAgoMs: HOUR_MS,
    parentKey: "montre-parent",
  },
  {
    key: "enceinte-parent",
    id: seedId(4008),
    listingKey: "enceinte",
    buyer: "fatima",
    amountAm: 25_000,
    kind: "BUYER_OFFER",
    status: "COUNTERED",
    createdAgoMs: 2 * HOUR_MS,
    respondedAgoMs: HOUR_MS,
  },
  {
    key: "enceinte-counter",
    id: seedId(4009),
    listingKey: "enceinte",
    buyer: "fatima",
    amountAm: 30_000,
    kind: "SELLER_COUNTER",
    status: "PENDING",
    createdAgoMs: HOUR_MS,
    parentKey: "enceinte-parent",
  },
  {
    key: "velo-karim",
    id: seedId(4010),
    listingKey: "velo",
    buyer: "karim",
    amountAm: 50_000,
    kind: "BUYER_OFFER",
    status: "ACCEPTED",
    createdAgoMs: days(1) + HOUR_MS,
    respondedAgoMs: days(1),
  },
  {
    key: "sac-mehdi",
    id: seedId(4011),
    listingKey: "sac",
    buyer: "mehdi",
    amountAm: 60_000,
    kind: "BUYER_OFFER",
    status: "ACCEPTED",
    createdAgoMs: days(10) + HOUR_MS,
    respondedAgoMs: days(10),
  },
  {
    key: "ecouteurs-nadia",
    id: seedId(4012),
    listingKey: "ecouteurs",
    buyer: "nadia",
    amountAm: 20_000,
    kind: "BUYER_OFFER",
    status: "ACCEPTED",
    createdAgoMs: days(24) + HOUR_MS,
    respondedAgoMs: days(24),
  },
  {
    key: "moto-parent",
    id: seedId(4013),
    listingKey: "casque-moto",
    buyer: "karim",
    amountAm: 70_000,
    kind: "BUYER_OFFER",
    status: "COUNTERED",
    createdAgoMs: days(23) + 2 * HOUR_MS,
    respondedAgoMs: days(23) + HOUR_MS,
  },
  {
    key: "moto-counter",
    id: seedId(4014),
    listingKey: "casque-moto",
    buyer: "karim",
    amountAm: 80_000,
    kind: "SELLER_COUNTER",
    status: "ACCEPTED",
    createdAgoMs: days(23) + HOUR_MS,
    parentKey: "moto-parent",
    respondedAgoMs: days(23),
  },
  {
    key: "plante-fatima",
    id: seedId(4015),
    listingKey: "plante",
    buyer: "fatima",
    amountAm: 15_000,
    kind: "BUYER_OFFER",
    status: "ACCEPTED",
    createdAgoMs: days(6) + HOUR_MS,
    respondedAgoMs: days(6),
  },
  {
    key: "livre-mehdi",
    id: seedId(4016),
    listingKey: "livre",
    buyer: "mehdi",
    amountAm: 10_000,
    kind: "BUYER_OFFER",
    status: "ACCEPTED",
    createdAgoMs: days(12) + HOUR_MS,
    respondedAgoMs: days(12),
  },
];

type OrderPlan = {
  key: string;
  id: string;
  listingKey: string;
  offerKey: string | null;
  buyer: UserKey;
  seller: UserKey;
  itemPriceAm: number;
  feeAm: number;
  status: string;
  createdAgoMs: number;
  shippedAgoMs?: number;
  deliveredAgoMs?: number;
  cancelledAgoMs?: number;
  cancelReason?: string;
  carrier?: string;
  trackingNumber?: string;
};

const ORDERS: OrderPlan[] = [
  {
    key: "order1",
    id: seedId(5001),
    listingKey: "velo",
    offerKey: "velo-karim",
    buyer: "karim",
    seller: "amina",
    itemPriceAm: 50_000,
    feeAm: 200,
    status: "FUNDED",
    createdAgoMs: days(1),
  },
  {
    key: "order2",
    id: seedId(5002),
    listingKey: "appareil",
    offerKey: null,
    buyer: "fatima",
    seller: "youssef",
    itemPriceAm: 80_000,
    feeAm: 100,
    status: "SHIPPED",
    createdAgoMs: days(3),
    shippedAgoMs: days(1),
    carrier: "Amana",
    trackingNumber: "SOUK-2026-0824",
  },
  {
    key: "order3",
    id: seedId(5003),
    listingKey: "sac",
    offerKey: "sac-mehdi",
    buyer: "mehdi",
    seller: "salma",
    itemPriceAm: 60_000,
    feeAm: 200,
    status: "DISPUTED",
    createdAgoMs: days(10),
    shippedAgoMs: days(8),
    deliveredAgoMs: days(3),
    carrier: "Amana",
    trackingNumber: "SOUK-2026-0719",
  },
  {
    key: "order4",
    id: seedId(5004),
    listingKey: "ecouteurs",
    offerKey: "ecouteurs-nadia",
    buyer: "nadia",
    seller: "amina",
    itemPriceAm: 20_000,
    feeAm: 200,
    status: "COMPLETED",
    createdAgoMs: days(24),
    shippedAgoMs: days(22),
    deliveredAgoMs: days(21),
    carrier: "Amana",
    trackingNumber: "SOUK-2026-0441",
  },
  {
    key: "order5",
    id: seedId(5005),
    listingKey: "casque-moto",
    offerKey: "moto-counter",
    buyer: "karim",
    seller: "youssef",
    itemPriceAm: 80_000,
    feeAm: 200,
    status: "COMPLETED",
    createdAgoMs: days(23),
    shippedAgoMs: days(21),
    deliveredAgoMs: days(20),
    carrier: "Aramex",
    trackingNumber: "SOUK-2026-0517",
  },
  {
    key: "order6",
    id: seedId(5006),
    listingKey: "plante",
    offerKey: "plante-fatima",
    buyer: "fatima",
    seller: "salma",
    itemPriceAm: 15_000,
    feeAm: 200,
    status: "CANCELLED",
    createdAgoMs: days(6),
    cancelledAgoMs: days(4),
    cancelReason: "BUYER_CANCELLED",
  },
  {
    key: "order7",
    id: seedId(5007),
    listingKey: "livre",
    offerKey: "livre-mehdi",
    buyer: "mehdi",
    seller: "amina",
    itemPriceAm: 10_000,
    feeAm: 200,
    status: "CANCELLED",
    createdAgoMs: days(12),
    cancelReason: "SHIP_DEADLINE_MISSED",
  },
];

const DISPUTE = {
  id: seedId(6001),
  orderKey: "order3",
  reason: "NOT_AS_DESCRIBED",
  description:
    "L'article reçu ne correspond pas à la description : le modèle diffère de la photo de l'annonce.",
  createdAgoMs: days(2),
};

const REVIEWS = [
  {
    id: seedId(6002),
    orderKey: "order4",
    rating: 5,
    comment: "Produit conforme à la description et envoi très rapide. Je recommande ce vendeur.",
    createdAgoMs: days(13),
  },
  {
    id: seedId(6003),
    orderKey: "order5",
    rating: 4,
    comment: "Bon produit, conforme à l'annonce. Envoi un peu lent mais vendeur sérieux.",
    createdAgoMs: days(12),
  },
];

const NADIA_REJECTION_REASON = "Document illisible : veuillez fournir une image nette.";

type KycPlan = {
  id: string;
  user: UserKey;
  status: "APPROVED" | "REJECTED" | "PENDING";
  idNumber: string;
  submittedAgoMs: number;
  reviewedAgoMs?: number;
  rejectionReason?: string;
};

const KYC_PLAN: KycPlan[] = [
  {
    id: seedId(7001),
    user: "amina",
    status: "APPROVED",
    idNumber: "BK483920",
    submittedAgoMs: days(28),
    reviewedAgoMs: days(27),
  },
  {
    id: seedId(7002),
    user: "youssef",
    status: "APPROVED",
    idNumber: "BL729184",
    submittedAgoMs: days(28),
    reviewedAgoMs: days(27),
  },
  {
    id: seedId(7003),
    user: "salma",
    status: "APPROVED",
    idNumber: "BK915372",
    submittedAgoMs: days(28),
    reviewedAgoMs: days(27),
  },
  {
    id: seedId(7004),
    user: "karim",
    status: "APPROVED",
    idNumber: "BE204618",
    submittedAgoMs: days(28),
    reviewedAgoMs: days(27),
  },
  {
    id: seedId(7005),
    user: "fatima",
    status: "APPROVED",
    idNumber: "BH667251",
    submittedAgoMs: days(28),
    reviewedAgoMs: days(27),
  },
  {
    id: seedId(7006),
    user: "mehdi",
    status: "APPROVED",
    idNumber: "BF530987",
    submittedAgoMs: days(28),
    reviewedAgoMs: days(27),
  },
  {
    id: seedId(7007),
    user: "nadia",
    status: "REJECTED",
    idNumber: "BK772410",
    submittedAgoMs: days(28),
    reviewedAgoMs: days(27),
    rejectionReason: NADIA_REJECTION_REASON,
  },
  {
    id: seedId(7008),
    user: "nadia",
    status: "APPROVED",
    idNumber: "BK772410",
    submittedAgoMs: days(20),
    reviewedAgoMs: days(19),
  },
  {
    id: seedId(7009),
    user: "hamza",
    status: "PENDING",
    idNumber: "BK118645",
    submittedAgoMs: days(2),
  },
];

const KYC_JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

const SYSTEM_MAD: LedgerAccountRef = {
  ownerType: "SYSTEM",
  ownerId: "SYSTEM",
  kind: "SYSTEM_MAD",
  currency: "MAD",
};
const SYSTEM_AM: LedgerAccountRef = {
  ownerType: "SYSTEM",
  ownerId: "SYSTEM",
  kind: "SYSTEM_AM",
  currency: "AM",
};
const PLATFORM_REVENUE: LedgerAccountRef = {
  ownerType: "PLATFORM",
  ownerId: "PLATFORM",
  kind: "PLATFORM_AM_REVENUE",
  currency: "AM",
};
const PLATFORM_ESCROW: LedgerAccountRef = {
  ownerType: "PLATFORM",
  ownerId: "PLATFORM",
  kind: "PLATFORM_AM_ESCROW",
  currency: "AM",
};

function userMad(userId: string): LedgerAccountRef {
  return { ownerType: "USER", ownerId: userId, kind: "USER_MAD", currency: "MAD" };
}
function userAvail(userId: string): LedgerAccountRef {
  return { ownerType: "USER", ownerId: userId, kind: "USER_AM_AVAILABLE", currency: "AM" };
}
function userHeld(userId: string): LedgerAccountRef {
  return { ownerType: "USER", ownerId: userId, kind: "USER_AM_HELD", currency: "AM" };
}

export type DemoSeedCounts = { users: number; listings: number; offers: number; orders: number };

export type SeedDemoOptions = { clock: Clock; crypto: Crypto; files: Files };

type ResolvedListing = ListingPlan & {
  sellerId: string;
  categoryId: string;
  createdAt: number;
  expiresAt: number;
  soldAt: number | null;
  removedAt: number | null;
  offerCount: number;
  imageId: string;
};

type ResolvedOffer = OfferPlan & {
  listingId: string;
  buyerId: string;
  sellerId: string;
  shippingAm: number;
  feeAm: number;
  parentOfferId: string | null;
  createdAt: number;
  expiresAt: number;
  respondedAt: number | null;
  snapshotJson: string;
};

type ResolvedOrder = OrderPlan & {
  listingId: string;
  offerId: string | null;
  buyerId: string;
  sellerId: string;
  shippingAm: number;
  totalAm: number;
  createdAt: number;
  shipByAt: number;
  shippedAt: number | null;
  deliveredAt: number | null;
  autoConfirmAt: number | null;
  disputeWindowEndsAt: number | null;
  completedAt: number | null;
  cancelledAt: number | null;
};

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new Error(`Demo seed plan is missing ${label}`);
  }
  return value;
}

export function seedDemoDatabase(client: DbClient, options: SeedDemoOptions): DemoSeedCounts {
  const { clock, crypto, files } = options;
  const now = clock.now();
  const passwordHash = crypto.hashPassword(DEMO_PASSWORD);
  const userByKey = new Map(USERS.map((user) => [user.key, user]));
  const userId = (key: UserKey): string => must(userByKey.get(key), `user ${key}`).id;

  const categoryBySlug = new Map(
    client.db
      .select()
      .from(categories)
      .all()
      .map((row) => [row.slug, row.id]),
  );

  const offerCountByListing = new Map<string, number>();
  for (const offer of OFFERS) {
    if (offer.kind !== "BUYER_OFFER") continue;
    offerCountByListing.set(offer.listingKey, (offerCountByListing.get(offer.listingKey) ?? 0) + 1);
  }

  const listingsResolved: ResolvedListing[] = LISTINGS.map((plan, index) => {
    const createdAt = now - plan.createdAgoMs;
    return {
      ...plan,
      sellerId: userId(plan.seller),
      categoryId: must(categoryBySlug.get(plan.categorySlug), `category ${plan.categorySlug}`),
      createdAt,
      expiresAt: listingExpiresAt(createdAt, plan.durationDays as 7 | 14 | 30),
      soldAt: plan.soldAgoMs === undefined ? null : now - plan.soldAgoMs,
      removedAt: plan.removedAgoMs === undefined ? null : now - plan.removedAgoMs,
      offerCount: offerCountByListing.get(plan.key) ?? 0,
      imageId: seedId(3001 + index),
    };
  });
  const listingByKey = new Map(listingsResolved.map((row) => [row.key, row]));

  const snapshotByOfferKey = new Map<string, string>();
  const offersResolved: ResolvedOffer[] = OFFERS.map((plan) => {
    const listing = must(listingByKey.get(plan.listingKey), `listing ${plan.listingKey}`);
    const createdAt = now - plan.createdAgoMs;
    let snapshotJson: string;
    if (plan.kind === "SELLER_COUNTER") {
      snapshotJson = must(
        snapshotByOfferKey.get(plan.parentKey ?? ""),
        `parent snapshot for ${plan.key}`,
      );
    } else {
      snapshotJson = encodeListingSnapshot({
        listing_id: listing.id,
        seller_id: listing.sellerId,
        category_id: listing.categoryId,
        title: listing.title,
        description: listing.description,
        condition: listing.condition,
        city: listing.city,
        ask_am: plan.snapshotAskAm ?? listing.askAm,
        min_offer_am: listing.minOfferAm,
        shipping_am: listing.shippingAm,
        initial_ask_am: listing.initialAskAm,
        status: "ACTIVE",
        expires_at: listing.expiresAt,
      });
      snapshotByOfferKey.set(plan.key, snapshotJson);
    }
    return {
      ...plan,
      listingId: listing.id,
      buyerId: userId(plan.buyer),
      sellerId: listing.sellerId,
      shippingAm: listing.shippingAm,
      feeAm: plan.kind === "BUYER_OFFER" ? FEE_AM.offer : 0,
      parentOfferId:
        plan.parentKey === undefined
          ? null
          : must(
              OFFERS.find((row) => row.key === plan.parentKey),
              `parent offer ${plan.parentKey}`,
            ).id,
      createdAt,
      expiresAt: createdAt + (plan.kind === "BUYER_OFFER" ? OFFER_TTL_MS : COUNTER_TTL_MS),
      respondedAt: plan.respondedAgoMs === undefined ? null : now - plan.respondedAgoMs,
      snapshotJson,
    };
  });
  const offerByKey = new Map(offersResolved.map((row) => [row.key, row]));

  const ordersResolved: ResolvedOrder[] = ORDERS.map((plan) => {
    const listing = must(listingByKey.get(plan.listingKey), `listing ${plan.listingKey}`);
    const offer =
      plan.offerKey === null ? null : must(offerByKey.get(plan.offerKey), `offer ${plan.offerKey}`);
    const createdAt = now - plan.createdAgoMs;
    const shipByAt = addBusinessDays(createdAt, 3);
    const shippedAt = plan.shippedAgoMs === undefined ? null : now - plan.shippedAgoMs;
    const deliveredAt = plan.deliveredAgoMs === undefined ? null : now - plan.deliveredAgoMs;
    const completedAt =
      deliveredAt === null ? null : plan.status === "COMPLETED" ? deliveredAt + days(7) : null;
    const cancelledAt =
      plan.cancelReason === "SHIP_DEADLINE_MISSED"
        ? shipByAt
        : plan.cancelledAgoMs === undefined
          ? null
          : now - plan.cancelledAgoMs;
    return {
      ...plan,
      listingId: listing.id,
      offerId: offer?.id ?? null,
      buyerId: userId(plan.buyer),
      sellerId: userId(plan.seller),
      shippingAm: listing.shippingAm,
      totalAm: plan.itemPriceAm + listing.shippingAm,
      createdAt,
      shipByAt,
      shippedAt,
      deliveredAt,
      autoConfirmAt: shippedAt === null ? null : shippedAt + days(14),
      disputeWindowEndsAt: deliveredAt === null ? null : deliveredAt + days(7),
      completedAt,
      cancelledAt,
    };
  });
  const orderByKey = new Map(ordersResolved.map((row) => [row.key, row]));

  // Solve each wallet from the planned non-issuance delta D. Issuance runs
  // first (welcome MAD, demo top-up, buy AM) so no intermediate user balance
  // can go negative during the fee/hold/escrow postings.
  const issuanceByUser = new Map<string, { buyAm: number; topupMad: number }>();
  for (const user of USERS) {
    if (user.key === "admin" || user.key === "hamza") continue;
    let delta = 0;
    for (const listing of listingsResolved) {
      if (listing.sellerId === user.id) delta -= FEE_AM.listing;
    }
    for (const offer of offersResolved) {
      if (offer.buyerId !== user.id || offer.kind !== "BUYER_OFFER") continue;
      delta -= offer.feeAm;
      delta -= offer.amountAm + offer.shippingAm;
    }
    for (const order of ordersResolved) {
      if (order.offerId === null) {
        if (order.buyerId === user.id) delta -= order.totalAm + order.feeAm;
      } else {
        const offer = must(
          offersResolved.find((row) => row.id === order.offerId),
          "order offer",
        );
        if (order.buyerId === user.id && offer.kind === "BUYER_OFFER") {
          const release = offer.amountAm - order.itemPriceAm;
          if (release > 0) delta += release;
        }
        if (order.buyerId === user.id && offer.kind === "SELLER_COUNTER") {
          const parent = must(
            offersResolved.find((row) => row.id === offer.parentOfferId),
            "counter parent",
          );
          const difference = order.totalAm - (parent.amountAm + parent.shippingAm);
          if (difference > 0) delta -= difference;
          else if (difference < 0) delta += -difference;
        }
      }
      if (order.status === "COMPLETED" && order.sellerId === user.id) delta += order.totalAm;
      if (order.status === "CANCELLED" && order.buyerId === user.id) delta += order.totalAm;
    }
    const buyAm = user.targetAmAvailable - delta + FEE_AM.topUp;
    const topupMad = user.targetMad - WELCOME_BONUS_MAD + buyAm;
    if (
      !Number.isSafeInteger(buyAm) ||
      buyAm <= FEE_AM.topUp ||
      !Number.isSafeInteger(topupMad) ||
      topupMad <= 0
    ) {
      throw new Error(
        `Demo seed cannot solve issuance for ${user.email}: buyAm=${buyAm} topupMad=${topupMad}`,
      );
    }
    issuanceByUser.set(user.id, { buyAm, topupMad });
  }

  // Listing photos: copy the bytes from public/img/products (cwd-relative)
  // into the upload directory under fixed seed filenames.
  const productBytes = new Map<string, Uint8Array>();
  for (const listing of listingsResolved) {
    if (!productBytes.has(listing.photo)) {
      const source = path.join(process.cwd(), "public", "img", "products", listing.photo);
      productBytes.set(listing.photo, new Uint8Array(readFileSync(source)));
    }
  }
  for (const listing of listingsResolved) {
    files.save(
      `listings/${listing.imageId}.webp`,
      must(productBytes.get(listing.photo), listing.photo),
    );
  }
  for (const submission of KYC_PLAN) {
    files.save(`kyc/${submission.id}.jpg`, KYC_JPEG_BYTES);
  }

  const ledger = createLedgerService(client);
  let auditSeq = 8000;
  const nextAuditId = (): string => seedId(++auditSeq);

  return withTransaction(client, (db: SoukDb) => {
    const verifiedAt = now - days(29);
    db.insert(users)
      .values(
        USERS.map((user) => ({
          id: user.id,
          email: user.email,
          passwordHash,
          name: user.name,
          role: user.role,
          status: "ACTIVE",
          emailVerifiedAt: user.verified ? verifiedAt : null,
          kycStatus: user.kycStatus,
          defaultAddressJson: null,
          welcomeBonusGrantedAt: user.verified ? verifiedAt : null,
          createdAt: now - days(30),
          updatedAt: now - days(30),
        })),
      )
      .run();

    db.insert(kycSubmissions)
      .values(
        KYC_PLAN.map((submission) => ({
          id: submission.id,
          userId: userId(submission.user),
          fullName: must(userByKey.get(submission.user), submission.user).name,
          idType: "CIN",
          idNumber: submission.idNumber,
          documentPath: `kyc/${submission.id}.jpg`,
          documentMime: "image/jpeg",
          status: submission.status,
          rejectionReason: submission.rejectionReason ?? null,
          reviewedBy: submission.reviewedAgoMs === undefined ? null : userId("admin"),
          reviewedAt:
            submission.reviewedAgoMs === undefined ? null : now - submission.reviewedAgoMs,
          createdAt: now - submission.submittedAgoMs,
        })),
      )
      .run();

    db.insert(listings)
      .values(
        listingsResolved.map((listing) => ({
          id: listing.id,
          sellerId: listing.sellerId,
          categoryId: listing.categoryId,
          title: listing.title,
          description: listing.description,
          condition: listing.condition,
          city: listing.city,
          askAm: listing.askAm,
          minOfferAm: listing.minOfferAm,
          shippingAm: listing.shippingAm,
          initialAskAm: listing.initialAskAm,
          offerCount: listing.offerCount,
          priceDropEnabled: listing.priceDropEnabled ? 1 : 0,
          status: listing.status,
          expiresAt: listing.expiresAt,
          soldAt: listing.soldAt,
          removedAt: listing.removedAt,
          removalReason: listing.removalReason ?? null,
          createdAt: listing.createdAt,
          updatedAt: listing.createdAt,
        })),
      )
      .run();

    db.insert(listingImages)
      .values(
        listingsResolved.map((listing) => ({
          id: listing.imageId,
          listingId: listing.id,
          path: `listings/${listing.imageId}.webp`,
          mime: "image/webp",
          sizeBytes: must(productBytes.get(listing.photo), listing.photo).length,
          sortOrder: 0,
        })),
      )
      .run();

    db.insert(offers)
      .values(
        offersResolved.map((offer) => ({
          id: offer.id,
          listingId: offer.listingId,
          buyerId: offer.buyerId,
          sellerId: offer.sellerId,
          amountAm: offer.amountAm,
          shippingAm: offer.shippingAm,
          feeAm: offer.feeAm,
          kind: offer.kind,
          parentOfferId: offer.parentOfferId,
          status: offer.status,
          expiresAt: offer.expiresAt,
          respondedAt: offer.respondedAt,
          listingSnapshotJson: offer.snapshotJson,
          createdAt: offer.createdAt,
          updatedAt: offer.respondedAt ?? offer.createdAt,
        })),
      )
      .run();

    db.insert(orders)
      .values(
        ordersResolved.map((order) => ({
          id: order.id,
          listingId: order.listingId,
          offerId: order.offerId,
          buyerId: order.buyerId,
          sellerId: order.sellerId,
          itemPriceAm: order.itemPriceAm,
          shippingAm: order.shippingAm,
          totalAm: order.totalAm,
          feeAm: order.feeAm,
          status: order.status,
          carrier: order.carrier ?? null,
          trackingNumber: order.trackingNumber ?? null,
          shipByAt: order.shipByAt,
          shippedAt: order.shippedAt,
          deliveredAt: order.deliveredAt,
          autoConfirmAt: order.autoConfirmAt,
          disputeWindowEndsAt: order.disputeWindowEndsAt,
          completedAt: order.completedAt,
          cancelledAt: order.cancelledAt,
          cancelReason: order.cancelReason ?? null,
          createdAt: order.createdAt,
          updatedAt: order.createdAt,
        })),
      )
      .run();

    const disputeOrder = must(orderByKey.get(DISPUTE.orderKey), "dispute order");
    db.insert(disputes)
      .values({
        id: DISPUTE.id,
        orderId: disputeOrder.id,
        openedBy: disputeOrder.buyerId,
        reason: DISPUTE.reason,
        description: DISPUTE.description,
        status: "OPEN",
        resolution: null,
        resolutionNote: null,
        resolvedBy: null,
        resolvedAt: null,
        createdAt: now - DISPUTE.createdAgoMs,
      })
      .run();

    db.insert(reviews)
      .values(
        REVIEWS.map((review) => {
          const order = must(orderByKey.get(review.orderKey), `review order ${review.orderKey}`);
          return {
            id: review.id,
            orderId: order.id,
            buyerId: order.buyerId,
            sellerId: order.sellerId,
            rating: review.rating,
            comment: review.comment,
            createdAt: now - review.createdAgoMs,
          };
        }),
      )
      .run();

    // Issuance first: welcome bonus, demo top-up, then AM purchase.
    for (const user of USERS) {
      const issuance = issuanceByUser.get(user.id);
      if (issuance === undefined) continue;
      ledger.post({
        type: "WELCOME_BONUS_MAD",
        referenceType: "USER",
        referenceId: user.id,
        description: "Bonus de bienvenue",
        lines: [
          { account: userMad(user.id), amount: WELCOME_BONUS_MAD },
          { account: SYSTEM_MAD, amount: -WELCOME_BONUS_MAD },
        ],
      });
      ledger.post({
        type: "DEMO_TOPUP_MAD",
        referenceType: "WALLET_TOPUP",
        referenceId: crypto.randomUuid(),
        description: "Rechargement de démonstration",
        createdBy: user.id,
        lines: [
          { account: userMad(user.id), amount: issuance.topupMad },
          { account: SYSTEM_MAD, amount: -issuance.topupMad },
        ],
      });
      ledger.post({
        type: "BUY_AM",
        referenceType: "WALLET_CONVERSION",
        referenceId: crypto.randomUuid(),
        description: "Achat d'AM",
        createdBy: user.id,
        lines: [
          { account: userMad(user.id), amount: -issuance.buyAm },
          { account: SYSTEM_MAD, amount: issuance.buyAm },
          { account: userAvail(user.id), amount: issuance.buyAm - FEE_AM.topUp },
          { account: PLATFORM_REVENUE, amount: FEE_AM.topUp },
          { account: SYSTEM_AM, amount: -issuance.buyAm },
        ],
      });
    }

    // Escrow credits first so seller/buyer balances cover later fee/hold debits.
    for (const order of ordersResolved) {
      if (order.status === "COMPLETED") {
        ledger.post({
          type: "ESCROW_RELEASE",
          referenceType: "ORDER",
          referenceId: order.id,
          description: "Versement du séquestre au vendeur",
          lines: [
            { account: PLATFORM_ESCROW, amount: -order.totalAm },
            { account: userAvail(order.sellerId), amount: order.totalAm },
          ],
        });
      }
      if (order.status === "CANCELLED") {
        ledger.post({
          type: "ESCROW_REFUND",
          referenceType: "ORDER",
          referenceId: order.id,
          description: "Remboursement du séquestre de la commande",
          ...(order.cancelReason === "BUYER_CANCELLED" ? { createdBy: order.buyerId } : {}),
          lines: [
            { account: PLATFORM_ESCROW, amount: -order.totalAm },
            { account: userAvail(order.buyerId), amount: order.totalAm },
          ],
        });
      }
    }

    for (const listing of listingsResolved) {
      ledger.post({
        type: "LISTING_FEE",
        referenceType: "LISTING",
        referenceId: listing.id,
        description: "Frais de publication",
        createdBy: listing.sellerId,
        lines: [
          { account: userAvail(listing.sellerId), amount: -FEE_AM.listing },
          { account: PLATFORM_REVENUE, amount: FEE_AM.listing },
        ],
      });
    }

    for (const offer of offersResolved) {
      if (offer.kind !== "BUYER_OFFER") continue;
      ledger.post({
        type: "OFFER_FEE",
        referenceType: "OFFER",
        referenceId: offer.id,
        description: "Frais d'offre",
        createdBy: offer.buyerId,
        lines: [
          { account: userAvail(offer.buyerId), amount: -offer.feeAm },
          { account: PLATFORM_REVENUE, amount: offer.feeAm },
        ],
      });
      ledger.post({
        type: "OFFER_HOLD",
        referenceType: "OFFER",
        referenceId: offer.id,
        description: "Retenue d'offre",
        createdBy: offer.buyerId,
        lines: [
          { account: userAvail(offer.buyerId), amount: -(offer.amountAm + offer.shippingAm) },
          { account: userHeld(offer.buyerId), amount: offer.amountAm + offer.shippingAm },
        ],
      });
    }

    for (const order of ordersResolved) {
      if (order.offerId === null) {
        ledger.post({
          type: "BUY_NOW_ESCROW",
          referenceType: "LISTING",
          referenceId: order.listingId,
          description: "Achat immédiat : séquestre",
          createdBy: order.buyerId,
          lines: [
            { account: userAvail(order.buyerId), amount: -(order.totalAm + order.feeAm) },
            { account: PLATFORM_ESCROW, amount: order.totalAm },
            { account: PLATFORM_REVENUE, amount: order.feeAm },
          ],
        });
        continue;
      }
      const offer = must(
        offersResolved.find((row) => row.id === order.offerId),
        "order offer",
      );
      if (offer.kind === "BUYER_OFFER") {
        const release = offer.amountAm - order.itemPriceAm;
        if (release > 0) {
          ledger.post({
            type: "OFFER_HOLD_DIFFERENCE",
            referenceType: "OFFER",
            referenceId: offer.id,
            description: "Libération du surplus de retenue d'offre acceptée",
            createdBy: order.sellerId,
            lines: [
              { account: userAvail(order.buyerId), amount: release },
              { account: userHeld(order.buyerId), amount: -release },
            ],
          });
        }
        ledger.post({
          type: "OFFER_HOLD_TO_ESCROW",
          referenceType: "OFFER",
          referenceId: offer.id,
          description: "Retenue d'offre acceptée vers le séquestre",
          createdBy: order.sellerId,
          lines: [
            { account: userHeld(order.buyerId), amount: -order.totalAm },
            { account: PLATFORM_ESCROW, amount: order.totalAm },
          ],
        });
      } else {
        const parent = must(
          offersResolved.find((row) => row.id === offer.parentOfferId),
          "counter parent",
        );
        const difference = order.totalAm - (parent.amountAm + parent.shippingAm);
        if (difference > 0) {
          ledger.post({
            type: "OFFER_HOLD_DIFFERENCE",
            referenceType: "OFFER",
            referenceId: offer.id,
            description: "Complément de retenue de contre-offre",
            createdBy: order.buyerId,
            lines: [
              { account: userAvail(order.buyerId), amount: -difference },
              { account: userHeld(order.buyerId), amount: difference },
            ],
          });
        } else if (difference < 0) {
          ledger.post({
            type: "OFFER_HOLD_DIFFERENCE",
            referenceType: "OFFER",
            referenceId: offer.id,
            description: "Libération du surplus de retenue de contre-offre",
            createdBy: order.buyerId,
            lines: [
              { account: userAvail(order.buyerId), amount: -difference },
              { account: userHeld(order.buyerId), amount: difference },
            ],
          });
        }
        ledger.post({
          type: "OFFER_HOLD_TO_ESCROW",
          referenceType: "OFFER",
          referenceId: offer.id,
          description: "Retenue de contre-offre vers le séquestre",
          createdBy: order.buyerId,
          lines: [
            { account: userHeld(order.buyerId), amount: -order.totalAm },
            { account: PLATFORM_ESCROW, amount: order.totalAm },
          ],
        });
      }
    }

    // Lifecycle audit rows mirroring the real order services and sweep.
    const audit = (
      actorId: string | null,
      action: string,
      entityId: string,
      createdAt: number,
      metadata: Record<string, unknown> | null,
    ): void => {
      db.insert(auditLog)
        .values({
          id: nextAuditId(),
          actorId,
          action,
          entityType: "ORDER",
          entityId,
          metadataJson: metadata === null ? null : JSON.stringify(metadata),
          createdAt,
        })
        .run();
    };
    for (const order of ordersResolved) {
      const offer =
        order.offerId === null
          ? null
          : must(
              offersResolved.find((row) => row.id === order.offerId),
              "order offer",
            );
      const fundedActor =
        offer?.kind === "SELLER_COUNTER" || offer === null ? order.buyerId : order.sellerId;
      audit(fundedActor, "ORDER_FUNDED", order.id, order.createdAt, null);
      if (order.shippedAt !== null)
        audit(order.sellerId, "ORDER_SHIPPED", order.id, order.shippedAt, null);
      if (order.deliveredAt !== null)
        audit(order.buyerId, "ORDER_DELIVERED", order.id, order.deliveredAt, null);
      if (order.status === "DISPUTED") {
        audit(order.buyerId, "ORDER_DISPUTED", order.id, now - DISPUTE.createdAgoMs, {
          reason: DISPUTE.reason,
        });
      }
      if (order.status === "COMPLETED" && order.completedAt !== null) {
        audit(null, "ORDER_COMPLETED", order.id, order.completedAt, null);
      }
      if (
        order.status === "CANCELLED" &&
        order.cancelReason === "BUYER_CANCELLED" &&
        order.cancelledAt !== null
      ) {
        audit(order.buyerId, "ORDER_CANCELLED", order.id, order.cancelledAt, null);
      }
      if (
        order.status === "CANCELLED" &&
        order.cancelReason === "SHIP_DEADLINE_MISSED" &&
        order.cancelledAt !== null
      ) {
        audit(null, "ORDER_AUTO_CANCELLED", order.id, order.cancelledAt, null);
      }
    }
    for (const review of REVIEWS) {
      const order = must(orderByKey.get(review.orderKey), "review order");
      audit(order.buyerId, "REVIEW_RECEIVED", order.id, now - review.createdAgoMs, {
        rating: review.rating,
      });
    }

    db.insert(auditLog)
      .values({
        id: nextAuditId(),
        actorId: userId("admin"),
        action: "DEMO_RESET",
        entityType: "APP",
        entityId: "demo",
        metadataJson: null,
        createdAt: now,
      })
      .run();

    // Notifications with the pinned recipients and links.
    const send = (
      recipientId: string,
      link: string | null,
      at: number,
      content: ReturnType<typeof emailVerificationNotification>,
    ): void => {
      notify(db, crypto, { userId: recipientId, link, now: at, content });
    };

    for (const user of USERS) {
      if (user.verified) send(user.id, "/connexion", verifiedAt, emailVerificationNotification());
    }
    for (const submission of KYC_PLAN) {
      const recipientId = userId(submission.user);
      if (submission.status === "APPROVED") {
        send(recipientId, "/kyc", now - (submission.reviewedAgoMs ?? 0), kycApprovedNotification());
      } else if (submission.status === "REJECTED") {
        send(
          recipientId,
          "/kyc",
          now - (submission.reviewedAgoMs ?? 0),
          kycRejectedNotification(submission.rejectionReason ?? NADIA_REJECTION_REASON),
        );
      } else {
        send(recipientId, "/kyc", now - submission.submittedAgoMs, kycSubmittedNotification());
      }
    }
    for (const listing of listingsResolved) {
      send(
        listing.sellerId,
        `/annonces/${listing.id}`,
        listing.createdAt,
        listingPublishedNotification(listing.title),
      );
    }
    for (const offer of offersResolved) {
      const listing = must(listingByKey.get(offer.listingKey), "offer listing");
      if (offer.kind === "BUYER_OFFER" && offer.status === "PENDING") {
        send(
          offer.sellerId,
          "/vendre/offres",
          offer.createdAt,
          offerReceivedNotification(listing.title, offer.amountAm),
        );
      }
      if (offer.kind === "SELLER_COUNTER" && offer.status === "PENDING") {
        send(
          offer.buyerId,
          `/offres/${offer.parentOfferId}`,
          offer.createdAt,
          offerCounteredNotification(listing.title, offer.amountAm),
        );
      }
    }
    for (const order of ordersResolved) {
      const listing = must(
        listingsResolved.find((row) => row.id === order.listingId),
        "order listing",
      );
      const funded = orderFundedNotification(listing.title, order.totalAm);
      send(order.buyerId, `/commandes/${order.id}`, order.createdAt, funded);
      send(order.sellerId, `/commandes/${order.id}`, order.createdAt, funded);
      if (order.offerId !== null) {
        const offer = must(
          offersResolved.find((row) => row.id === order.offerId),
          "order offer",
        );
        if (offer.kind === "BUYER_OFFER") {
          send(
            order.buyerId,
            `/offres/${offer.id}`,
            order.createdAt,
            offerAcceptedNotification(listing.title, order.itemPriceAm),
          );
        } else {
          send(
            order.sellerId,
            "/vendre/offres",
            order.createdAt,
            offerAcceptedNotification(listing.title, order.itemPriceAm),
          );
        }
      }
    }
    for (const order of ordersResolved.slice(0, 5)) {
      const listing = must(
        listingsResolved.find((row) => row.id === order.listingId),
        "order listing",
      );
      send(
        order.sellerId,
        `/annonces/${order.listingId}`,
        order.createdAt,
        listingSoldNotification(listing.title),
      );
    }
    for (const order of ordersResolved) {
      const listing = must(
        listingsResolved.find((row) => row.id === order.listingId),
        "order listing",
      );
      if (order.shippedAt !== null && order.status === "SHIPPED") {
        send(
          order.buyerId,
          `/commandes/${order.id}`,
          order.shippedAt,
          orderShippedNotification(listing.title, order.carrier ?? ""),
        );
      }
      if (order.deliveredAt !== null) {
        send(
          order.sellerId,
          `/commandes/${order.id}`,
          order.deliveredAt,
          orderDeliveredNotification(listing.title),
        );
      }
      if (order.status === "COMPLETED" && order.completedAt !== null) {
        const completed = orderCompletedNotification(listing.title, order.totalAm);
        send(order.buyerId, `/commandes/${order.id}`, order.completedAt, completed);
        send(order.sellerId, `/commandes/${order.id}`, order.completedAt, completed);
      }
      if (order.status === "CANCELLED" && order.cancelledAt !== null) {
        const cancelled = orderCancelledNotification(listing.title, order.totalAm);
        if (order.cancelReason === "BUYER_CANCELLED") {
          send(order.sellerId, `/commandes/${order.id}`, order.cancelledAt, cancelled);
        } else {
          send(order.buyerId, `/commandes/${order.id}`, order.cancelledAt, cancelled);
        }
      }
      if (order.status === "DISPUTED") {
        send(
          order.sellerId,
          `/litiges/${DISPUTE.id}`,
          now - DISPUTE.createdAgoMs,
          orderDisputedNotification(listing.title),
        );
      }
    }
    for (const review of REVIEWS) {
      const order = must(orderByKey.get(review.orderKey), "review order");
      const listing = must(
        listingsResolved.find((row) => row.id === order.listingId),
        "review listing",
      );
      send(
        order.sellerId,
        `/commandes/${order.id}`,
        now - review.createdAgoMs,
        reviewReceivedNotification(listing.title, review.rating),
      );
    }

    return {
      users: USERS.length,
      listings: LISTINGS.length,
      offers: OFFERS.length,
      orders: ORDERS.length,
    };
  });
}
