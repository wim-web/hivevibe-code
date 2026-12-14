// Adapted from apps/web/src/index.css at T3 Code v0.1.12 (MIT).
import type { ThemeID } from "./contract";

type Pigments = Record<string, string>;
export const stageColors: Record<ThemeID, readonly [Pigments, Pigments]> = {
  "t3-code": [
    {
      "art-top": "oklch(0.782169 0.123386 240.226)",
      "art-mid": "oklch(0.616111 0.195824 259.735)",
      "art-bottom": "oklch(0.441553 0.232394 265.474)",
      "art-highlight": "oklch(0.951597 0.037289 215.482)",
      "art-secondary": "oklch(0.794668 0.12136 235.46)",
      "art-tertiary": "oklch(0.678991 0.170261 275.365)",
      "art-line": "oklch(0.959666 0.029238 218.179)",
      "art-celeste-highlight": "oklch(0.968763 0.045822 196.42)",
      "art-celeste-secondary": "oklch(0.827395 0.126071 211.26)",
      "art-violet-highlight": "oklch(0.895381 0.053248 286.447)",
      "art-grid-line": "oklch(0.966822 0.01757 239.99)",
      "night-base-top": "oklch(0.283792 0.117327 297.201)",
      "night-base-mid": "oklch(0.227147 0.086086 277.99)",
      "night-base-bottom": "oklch(0.200528 0.055699 261.216)",
      "night-top": "var(--stage-night-base-top)",
      "night-mid": "var(--stage-night-base-mid)",
      "night-bottom": "var(--stage-night-base-bottom)",
      "night-highlight": "oklch(0.707246 0.157418 252.091)",
      "night-secondary": "oklch(0.600473 0.182225 277.296)",
      "night-tertiary": "oklch(0.62583 0.210886 305.994)",
      "night-line": "oklch(0.938794 0.029114 273.103)",
      "night-glow-highlight": "oklch(0.553749 0.176543 271.958)",
      "night-glow-secondary": "oklch(0.345571 0.117466 273.568)",
      "night-sparkle": "oklch(0.880867 0.057747 269.011)"
    },
    {
      "art-top": "oklch(0.581473 0.149124 256.9)",
      "art-mid": "oklch(0.456509 0.159377 261.945)",
      "art-bottom": "oklch(0.291327 0.136578 267.649)"
    }
  ],
  "t3-chat": [
    {
      "art-top": "oklch(0.760675 0.141361 348.019)",
      "art-mid": "oklch(0.588093 0.188832 353.138)",
      "art-bottom": "oklch(0.383959 0.135096 348.656)",
      "art-highlight": "oklch(0.949689 0.034241 339.171)",
      "art-secondary": "oklch(0.763402 0.163836 352.525)",
      "art-tertiary": "oklch(0.70819 0.180285 311.949)",
      "art-line": "oklch(0.952158 0.034194 336.179)"
    },
    {
      "art-top": "oklch(0.540689 0.143665 347.587)",
      "art-mid": "oklch(0.396586 0.126592 347.6)",
      "art-bottom": "oklch(0.249959 0.079694 340.523)",
      "art-highlight": "oklch(0.921297 0.051708 343.229)",
      "art-secondary": "oklch(0.667398 0.165674 352.549)",
      "art-tertiary": "oklch(0.609315 0.163722 306.315)",
      "art-line": "oklch(0.945349 0.036045 341.433)"
    }
  ],
  "grove": [
    {
      "art-top": "oklch(0.751465 0.112731 157.313)",
      "art-mid": "oklch(0.567105 0.11099 158.859)",
      "art-bottom": "oklch(0.367918 0.067635 160.558)",
      "art-highlight": "oklch(0.976387 0.034353 161.456)",
      "art-secondary": "oklch(0.80968 0.117071 158.817)",
      "art-tertiary": "oklch(0.784102 0.108047 88.516)",
      "art-line": "oklch(0.981098 0.027812 158.718)",
      "night-top": "oklch(0.45805 0.079616 160.092)",
      "night-mid": "oklch(0.368483 0.065631 162.719)",
      "night-bottom": "oklch(0.264797 0.044397 168.088)",
      "night-highlight": "oklch(0.912563 0.055173 158.974)",
      "night-secondary": "oklch(0.665652 0.109731 156.599)",
      "night-tertiary": "oklch(0.698651 0.103024 89.828)",
      "night-line": "oklch(0.945336 0.041923 157.222)"
    },
    {
      "art-top": "oklch(0.58719 0.09869 157.426)",
      "art-mid": "oklch(0.454979 0.079031 159.756)",
      "art-bottom": "oklch(0.297856 0.050355 161.167)",
      "art-highlight": "oklch(0.952407 0.053872 158.44)",
      "art-secondary": "oklch(0.732591 0.120606 155.853)",
      "art-tertiary": "oklch(0.716282 0.116547 80.563)",
      "art-line": "oklch(0.961577 0.035285 157.03)",
      "night-top": "oklch(0.398632 0.065534 158.601)",
      "night-mid": "oklch(0.290561 0.049694 160.456)",
      "night-bottom": "oklch(0.210147 0.03173 169.818)",
      "night-highlight": "oklch(0.866303 0.057526 156.796)",
      "night-secondary": "oklch(0.586553 0.093722 157.365)",
      "night-tertiary": "oklch(0.6364 0.101769 82.985)",
      "night-line": "oklch(0.913292 0.035718 156.976)"
    }
  ],
  "ocean": [
    {
      "art-top": "oklch(0.792993 0.088072 220.421)",
      "art-mid": "oklch(0.590296 0.116841 243.184)",
      "art-bottom": "oklch(0.409123 0.093718 247.98)",
      "art-highlight": "oklch(0.971217 0.023008 213.615)",
      "art-secondary": "oklch(0.788391 0.090856 215.684)",
      "art-tertiary": "oklch(0.76441 0.099607 187.893)",
      "art-line": "oklch(0.976025 0.019647 212.543)"
    },
    {
      "art-top": "oklch(0.59663 0.089167 233.427)",
      "art-mid": "oklch(0.461094 0.084904 243.478)",
      "art-bottom": "oklch(0.294818 0.05947 250.526)",
      "art-highlight": "oklch(0.952907 0.032224 221.27)",
      "art-secondary": "oklch(0.732079 0.09296 224.414)",
      "art-tertiary": "oklch(0.720885 0.095495 190.903)",
      "art-line": "oklch(0.961039 0.027355 219.756)"
    }
  ],
  "ember": [
    {
      "art-top": "oklch(0.782439 0.118806 52.569)",
      "art-mid": "oklch(0.62863 0.15922 39.401)",
      "art-bottom": "oklch(0.404251 0.117664 30.424)",
      "art-highlight": "oklch(0.962469 0.02774 70.95)",
      "art-secondary": "oklch(0.815735 0.11904 53.659)",
      "art-tertiary": "oklch(0.69361 0.159346 24.787)",
      "art-line": "oklch(0.970313 0.02052 67.583)",
      "night-top": "oklch(0.470236 0.102322 39.355)",
      "night-mid": "oklch(0.345367 0.080697 33.217)",
      "night-bottom": "oklch(0.227386 0.056077 27.437)",
      "night-highlight": "oklch(0.903891 0.059281 56.181)",
      "night-secondary": "oklch(0.641705 0.126508 44.376)",
      "night-tertiary": "oklch(0.538694 0.129931 25.865)",
      "night-line": "oklch(0.926348 0.046029 58.73)"
    },
    {
      "art-top": "oklch(0.597533 0.120694 43.455)",
      "art-mid": "oklch(0.437763 0.101287 34.86)",
      "art-bottom": "oklch(0.264269 0.055858 26.548)",
      "art-highlight": "oklch(0.929214 0.042638 55.801)",
      "art-secondary": "oklch(0.705592 0.137369 43.176)",
      "art-tertiary": "oklch(0.629583 0.158322 24.088)",
      "art-line": "oklch(0.945058 0.033906 58.824)",
      "night-top": "oklch(0.392352 0.081287 36.444)",
      "night-mid": "oklch(0.271305 0.056352 31.135)",
      "night-bottom": "oklch(0.182126 0.028154 27.774)",
      "night-highlight": "oklch(0.851007 0.061294 53.805)",
      "night-secondary": "oklch(0.560789 0.10645 42.953)",
      "night-tertiary": "oklch(0.476228 0.106656 24.165)",
      "night-line": "oklch(0.884931 0.046607 56.556)"
    }
  ],
  "iris": [
    {
      "art-top": "oklch(0.738305 0.113454 298.926)",
      "art-mid": "oklch(0.551826 0.159189 294.531)",
      "art-bottom": "oklch(0.37147 0.133317 289.999)",
      "art-highlight": "oklch(0.949472 0.029204 303.081)",
      "art-secondary": "oklch(0.745085 0.125892 298.647)",
      "art-tertiary": "oklch(0.73066 0.167815 340.964)",
      "art-line": "oklch(0.960278 0.024064 306.969)"
    },
    {
      "art-top": "oklch(0.57297 0.145973 295.185)",
      "art-mid": "oklch(0.419499 0.13752 292.131)",
      "art-bottom": "oklch(0.274235 0.095798 286.608)",
      "art-highlight": "oklch(0.916698 0.047206 300.224)",
      "art-secondary": "oklch(0.670994 0.13095 296.689)",
      "art-tertiary": "oklch(0.679357 0.165376 340.439)",
      "art-line": "oklch(0.940582 0.032921 299.076)"
    }
  ]
};
