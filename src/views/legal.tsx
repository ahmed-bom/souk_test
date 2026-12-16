import type { AuthUser } from "../services/auth.service.js";
import { Alert } from "./components.js";
import { Layout, type NavCounts, type WalletPill } from "./layout.js";

type LegalSection = {
  heading: string;
  paragraphs: string[];
};

type LegalPageProps = {
  user: AuthUser | null;
  demoMode: boolean;
  demoNow?: number | undefined;
  csrfToken?: string | undefined;
  title: string;
  intro: string;
  sections: LegalSection[];
  walletPill?: WalletPill | undefined;
  navCounts?: NavCounts | undefined;
  currentPath?: string | undefined;
};

export function LegalPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  title,
  intro,
  sections,
}: LegalPageProps) {
  return (
    <Layout
      title={title}
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>{title}</h1>
      <p class="lede">{intro}</p>
      <Alert kind="info">
        Démonstration : cette page est un texte de démonstration sans valeur juridique.
      </Alert>
      <div class="legal-content">
        {sections.map((section) => (
          <section class="legal-section sk-card">
            <h2>{section.heading}</h2>
            {section.paragraphs.map((paragraph) => (
              <p>{paragraph}</p>
            ))}
          </section>
        ))}
      </div>
    </Layout>
  );
}

type LegalCommonProps = Omit<LegalPageProps, "title" | "intro" | "sections">;

export function LegalConditionsPage(props: LegalCommonProps) {
  return (
    <LegalPage
      {...props}
      title="Conditions d'utilisation"
      intro="Les règles du jeu de cette place de marché de démonstration : offres fermes, frais fixes et argent séquestré jusqu'à la livraison."
      sections={[
        {
          heading: "Objet de la démonstration",
          paragraphs: [
            "Souk est une démonstration locale : aucun paiement réel n'est effectué, les comptes, les soldes et les annonces sont fictifs. Les montants affichés en MAD et en AM n'ont aucune valeur monétaire.",
            "En utilisant cette démonstration, vous acceptez les présentes conditions. Si vous n'êtes pas d'accord, n'utilisez pas le service.",
          ],
        },
        {
          heading: "Comptes et vérification d'identité",
          paragraphs: [
            "Pour acheter ou vendre, un compte vérifié par e-mail puis une vérification d'identité (KYC) approuvée sont requis. La vérification est simulée : aucun contrôle réel n'est effectué sur les pièces envoyées.",
            "Vous êtes responsable de la confidentialité de votre mot de passe et des actions faites depuis votre compte.",
          ],
        },
        {
          heading: "Offres fermes et frais",
          paragraphs: [
            "Une offre est ferme : en la soumettant, le prix proposé, les frais de livraison et 2 AM de frais de service sont bloqués en séquestre. Les frais de service sont de 2 AM par offre et de 1 AM pour un achat immédiat.",
            "Le vendeur peut accepter, refuser ou faire une contre-offre sous 24 heures. En cas de refus, la moitié des frais de service est reversée ; sans réponse dans le délai, l'intégralité des frais est reversée et le séquestre est libéré.",
          ],
        },
        {
          heading: "Séquestre et paiement du vendeur",
          paragraphs: [
            "Lorsqu'une offre est acceptée, le montant bloqué passe en séquestre. Il n'est versé au vendeur qu'après confirmation de livraison et expiration du délai de litige de 7 jours.",
            "Souk est un intermédiaire et un séquestre, pas une partie à la vente. Le contrat de vente se forme entre l'acheteur et le vendeur.",
          ],
        },
        {
          heading: "Comportements interdits",
          paragraphs: [
            "Il est interdit de publier des annonces illicites, trompeuses ou contrefaisantes, de détourner le mécanisme de séquestre, ou de tenter d'accéder aux comptes d'autres utilisateurs.",
            "Un administrateur peut retirer une annonce et suspendre un compte en cas d'abus.",
          ],
        },
      ]}
    />
  );
}

export function LegalPrivacyPage(props: LegalCommonProps) {
  return (
    <LegalPage
      {...props}
      title="Confidentialité"
      intro="Quelles données cette démonstration conserve, pourquoi, et ce qui n'est jamais stocké."
      sections={[
        {
          heading: "Données collectées",
          paragraphs: [
            "Pour créer un compte : votre nom, votre adresse e-mail et un mot de passe haché. Pour vendre ou acheter : une pièce d'identité simulée (type, numéro et document envoyé) examinée dans le cadre de la vérification d'identité.",
            "Les annonces, offres, commandes, avis et transactions de démonstration sont conservés dans la base locale pour faire fonctionner le service.",
          ],
        },
        {
          heading: "Ce qui n'est jamais stocké",
          paragraphs: [
            "Aucune adresse postale n'est stockée : l'acheteur et le vendeur s'organisent directement à l'aide de l'adresse e-mail affichée sur la commande.",
            "Aucune donnée bancaire réelle n'est collectée : les rechargements sont fictifs.",
          ],
        },
        {
          heading: "Utilisation",
          paragraphs: [
            "Ces données servent uniquement à faire fonctionner la démonstration : authentification, vérification d'identité, séquestre, notifications dans l'application et journal d'audit consultable par l'administration de la démonstration.",
            "Elles ne sont ni vendues ni partagées avec des tiers.",
          ],
        },
        {
          heading: "Vos choix dans la démonstration",
          paragraphs: [
            "La réinitialisation de la démonstration efface toutes les données et repart d'un état connu. En dehors de ce cadre fictif, aucun droit d'accès ou de suppression ne peut être exercé auprès d'un service réel, puisqu'il n'y en a pas.",
          ],
        },
      ]}
    />
  );
}

export function LegalCookiesPage(props: LegalCommonProps) {
  return (
    <LegalPage
      {...props}
      title="Cookies"
      intro="Deux cookies techniques, rien d'autre : pas de mesure d'audience, pas de publicité ciblée."
      sections={[
        {
          heading: "Cookies utilisés",
          paragraphs: [
            "Un cookie de session (souk_session) vous garde connecté après la connexion. Un cookie csrf protège les formulaires contre les requêtes forgées. Tous deux sont techniques et indispensables au fonctionnement du service.",
          ],
        },
        {
          heading: "Ce qui n'est pas utilisé",
          paragraphs: [
            "Aucun cookie de suivi, de mesure d'audience ou de reciblage publicitaire n'est déposé. Aucun identifiant tiers n'est transmis.",
          ],
        },
        {
          heading: "Durée de vie",
          paragraphs: [
            "Ces cookies expirent avec la session ou après la durée de vie de la session configurée pour la démonstration. La déconnexion ou la réinitialisation de la démonstration les supprime.",
          ],
        },
      ]}
    />
  );
}

export function LegalReturnsPage(props: LegalCommonProps) {
  return (
    <LegalPage
      {...props}
      title="Retours et litiges"
      intro="Pas de retour direct entre particuliers : les désaccords passent par un litige tranché par un administrateur."
      sections={[
        {
          heading: "Pas de retour organisé par la plateforme",
          paragraphs: [
            "Souk n'organise pas de retour d'article et ne génère pas d'étiquette de retour. L'acheteur et le vendeur peuvent s'entendre directement, mais la plateforme ne stocke aucune adresse postale.",
          ],
        },
        {
          heading: "Ouvrir un litige",
          paragraphs: [
            "Si l'article livré est défectueux ou non conforme, l'acheteur peut ouvrir un litige depuis sa commande pendant la fenêtre de 7 jours suivant la livraison. Le montant reste bloqué en séquestre pendant l'instruction.",
          ],
        },
        {
          heading: "Décisions possibles",
          paragraphs: [
            "Un administrateur peut décider le remboursement intégral à l'acheteur, la libération du montant au vendeur, ou un partage moitié-moitié du séquestre. Les frais de service ne sont jamais reversés dans le cadre d'un litige.",
          ],
        },
        {
          heading: "Annulations avant expédition",
          paragraphs: [
            "L'acheteur peut annuler avant l'expédition : le séquestre est remboursé, les frais de service restent acquis à la plateforme. Si le vendeur n'expédie pas sous 3 jours ouvrés, la commande est annulée automatiquement et l'acheteur est intégralement remboursé du séquestre.",
          ],
        },
      ]}
    />
  );
}

export function LegalSellerPage(props: LegalCommonProps) {
  return (
    <LegalPage
      {...props}
      title="Vendeurs"
      intro="Les engagements d'un vendeur sur Souk : publier honnêtement, répondre aux offres et expédier à temps."
      sections={[
        {
          heading: "Conditions pour vendre",
          paragraphs: [
            "La vente exige une vérification d'identité approuvée. La publication d'une annonce coûte 2 AM ; une modification matérielle (prix, minimum, livraison, catégorie, état) coûte 2 AM, les retouches de texte, de photos ou de ville sont gratuites.",
          ],
        },
        {
          heading: "Prix, minimum et baisse de prix",
          paragraphs: [
            "Chaque annonce affiche un prix demandé et une offre minimum publique. Vous pouvez activer la baisse de prix : le prix demandé baisse de 1 AM par offre reçue, sans jamais descendre sous le minimum ni dépasser 50 % du prix initial.",
          ],
        },
        {
          heading: "Répondre aux offres",
          paragraphs: [
            "Vous disposez de 24 heures pour accepter, refuser ou contre-proposer. Sans réponse, l'offre expire et l'acheteur récupère son séquestre et l'intégralité de ses frais.",
            "Le retrait d'une annonce coûte 2 AM, ou 10 AM si des offres sont en attente.",
          ],
        },
        {
          heading: "Expédition",
          paragraphs: [
            "Après acceptation, vous devez expédier sous 3 jours ouvrés avec un numéro de suivi. Sans expédition, la commande est annulée et l'acheteur remboursé ; les frais de service restent acquis à la plateforme.",
            "Le paiement n'est libéré qu'après confirmation de livraison et expiration du délai de litige de 7 jours.",
          ],
        },
      ]}
    />
  );
}

export function LegalShippingPage(props: LegalCommonProps) {
  return (
    <LegalPage
      {...props}
      title="Livraison"
      intro="Qui expédie, qui paie les frais annoncés, et comment acheteur et vendeur s'organisent."
      sections={[
        {
          heading: "Frais de livraison annoncés",
          paragraphs: [
            "Chaque annonce indique ses frais de livraison. Pour une offre, le montant bloqué en séquestre couvre le prix proposé plus ces frais. Pour un achat immédiat, le total est le prix demandé plus la livraison.",
          ],
        },
        {
          heading: "Organisation entre particuliers",
          paragraphs: [
            "Souk ne stocke aucune adresse postale. L'adresse e-mail de votre acheteur ou de votre vendeur est affichée sur la commande pour que vous puissiez convenir du mode de remise (envoi postal ou remise en main propre).",
          ],
        },
        {
          heading: "Expédition et suivi",
          paragraphs: [
            "Le vendeur expédie sous 3 jours ouvrés et saisit le transporteur ainsi que le numéro de suivi sur la commande. L'acheteur peut alors suivre la remise de l'article.",
          ],
        },
        {
          heading: "Réception et confirmation",
          paragraphs: [
            "À la réception, l'acheteur confirme la livraison depuis sa commande. Sans confirmation, la commande peut être confirmée automatiquement après le délai prévu, puis le délai de litige de 7 jours s'applique avant le paiement du vendeur.",
          ],
        },
      ]}
    />
  );
}
