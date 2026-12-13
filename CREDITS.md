# Credits and Licenses

## Product photography

Souk uses free-license product photographs downloaded locally during M7-00. The images were found through [Openverse](https://openverse.org) and come from Stocksnap, Wikimedia Commons, Flickr, the WordPress Photo Directory, and Rawpixel.

- Licenses: [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/), [CC BY 2.0](https://creativecommons.org/licenses/by/2.0/), [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/), and [Public Domain Mark 1.0](https://creativecommons.org/publicdomain/mark/1.0/).
- These licenses allow free use, including commercial use. CC0 and Public Domain Mark do not require attribution; the CC BY images are attributed in the table below with creator and source. Every source is recorded.
- The images are stored locally in `public/img/products/`; the app does not hotlink.
- No image is used to imply endorsement by the creator, the source, or the people or brands shown in it.

| Local file | Creator | License | Source URL | Used for |
|---|---|---|---|---|
| `appareil-photo-argentique.webp` | Sebastian Pichler | CC0 1.0 | https://stocksnap.io/photo/camera-slr-4E9KGODWOF | Appareil photo argentique |
| `ballon-football.webp` | Michal Jarmoluk | CC0 1.0 | https://stocksnap.io/photo/soccer-ball-1Q2U0J72YG | Ballon de football |
| `baskets-blanches.webp` | Kristin Hardwick | CC0 1.0 | https://stocksnap.io/photo/sneakers-shoes-U20YIXFQBC | Baskets blanches |
| `casque-bluetooth.webp` | Burst | CC0 1.0 | https://stocksnap.io/photo/wireless-headphones-EXCBJA3FFQ | Casque Bluetooth à réduction de bruit |
| `casque-moto.webp` | Yam B Chhetri | CC0 1.0 | https://wordpress.org/photos/photo/87968da2fd/ | Casque de moto |
| `echarpe-laine.webp` | Kelly Sikkema | CC0 1.0 | https://stocksnap.io/photo/blanket-scarf-LQZSN13S95 | Écharpe en laine |
| `ecouteurs-sans-fil.webp` | Kamran Ahmed | CC0 1.0 | https://wordpress.org/photos/photo/57062c6b44/ | Écouteurs sans fil |
| `enceinte-portable.webp` | Matthew Henry | CC0 1.0 | https://stocksnap.io/photo/speaker-device-ONJQUPNPNL | Enceinte portable étanche |
| `huile-coco.webp` | Dana Tentis | CC0 1.0 | https://stocksnap.io/photo/oil-coconut-QYF5HNIQ7Z | Huile de coco |
| `lampe-bureau.webp` | Eneida Nieves | CC0 1.0 | https://stocksnap.io/photo/black-lamp-G8H5ZG3PAN | Lampe de bureau |
| `livre-ancien.webp` | Motilal Books | Public Domain Mark 1.0 | https://www.flickr.com/photos/145498752@N06/34894103510 | Livre ancien |
| `lunettes-soleil.webp` | Jakub Rostkowski | CC0 1.0 | https://stocksnap.io/photo/sunglasses-summer-EVAARS1W4M | Lunettes de soleil |
| `montre-connectee.webp` | One Idea LLC | CC0 1.0 | https://stocksnap.io/photo/apple-watch-6EMBFCXU0J | Montre connectée sport GPS |
| `parfum.webp` | Jessica Weiller | CC0 1.0 | https://stocksnap.io/photo/perfume-bottle-0BZ1W3NNQK | Parfum |
| `plante-interieur.webp` | Tran Mau Tri Tam | CC0 1.0 | https://stocksnap.io/photo/plant-pot-KMGC56X3AO | Plante d'intérieur |
| `raquette-tennis.webp` | nao2g | CC BY 3.0 | https://commons.wikimedia.org/w/index.php?curid=4217148 | Raquettes de tennis |
| `sac-cuir.webp` | Snufkin | CC0 1.0 | https://stocksnap.io/photo/leather-bag-4JYA4A4D64 | Sac en cuir |
| `savon-artisanal.webp` | Healthy Living | CC0 1.0 | https://stocksnap.io/photo/bath-soap-BAP2TUBT3D | Savon artisanal |
| `service-the.webp` | Reyes Martínez | CC0 1.0 | https://wordpress.org/photos/photo/7316225090/ | Service à thé artisanal |
| `smartphone-pixel.webp` | Syced | CC0 1.0 | https://commons.wikimedia.org/w/index.php?curid=139063385 | Smartphone Pixel 8 Pro 128 Go |
| `tagine-terre-cuite.webp` | Vineyi826 | CC0 1.0 | https://commons.wikimedia.org/w/index.php?curid=179924234 | Tajine en terre cuite |
| `tapis-berbere.webp` | Mike Prince | CC BY 2.0 | https://www.flickr.com/photos/70804987@N00/4803946247 | Tapis berbère fait main |
| `tapis-yoga.webp` | Sha89sha | CC0 1.0 | https://commons.wikimedia.org/w/index.php?curid=150031709 | Tapis de yoga |
| `velo-ville.webp` | Alisa Anton | CC0 1.0 | https://stocksnap.io/photo/bicycle-bike-Y2KCFMGHD1 | Vélo de ville |

## Fonts

The UI uses the system font stack. No font files are bundled and no external font request is made.

## Icons

Inline SVG icons are original to the project. No third-party icon set is bundled.

## Reference projects

`A-Shop/` and `SMCshop/` remain in the parent directory as reference material. Souk does not copy their code, screenshots, or assets. Any product images reused from them would require a separate license review; the plan is to use new free-license photos instead.

## Fonts

Self-hosted latin subsets in `public/fonts/` (no external font requests), SIL Open Font License 1.1:

- Cinzel 600/700 — display headings.
- Cormorant Garamond italic 500/600 — accent text.
- Inter 400/600/700 — body/UI text.

Downloaded from Google Fonts (latin subset, woff2) during M8-01.

## Software licenses

Third-party dependencies keep their own licenses. The dependency list is in `package.json` and `package-lock.json`. A dependency audit is part of `make audit` and M11.
