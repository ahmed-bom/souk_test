# Credits and Licenses

## Product photography

Souk uses new free-license product photographs downloaded locally during M7-00. The intended source is Unsplash.

- License: [Unsplash License](https://unsplash.com/license)
- The license allows free use for commercial and non-commercial purposes.
- Attribution is not required, but this file records every source.
- The images are stored locally in `public/img/products/`; the app does not hotlink.
- No image is used to imply endorsement by the photographer or Unsplash.

The implementation task M7-00 will replace the table below with the exact file, photographer, and source URL for every downloaded image.

| Local file | Photographer | Source URL | Used for |
|---|---|---|---|
| `TBD` | `TBD` | `TBD` | `TBD` |

## Fonts

The UI uses the system font stack. No font files are bundled and no external font request is made.

## Icons

Inline SVG icons are original to the project. No third-party icon set is bundled.

## Reference projects

`A-Shop/` and `SMCshop/` remain in the parent directory as reference material. Souk does not copy their code, screenshots, or assets. Any product images reused from them would require a separate license review; the plan is to use new free-license photos instead.

## Software licenses

Third-party dependencies keep their own licenses. The dependency list is in `package.json` and `package-lock.json`. A dependency audit is part of `make audit` and M11.
