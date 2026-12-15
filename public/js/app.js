document.documentElement.classList.add("js");

import { initChrome } from "./chrome.js";
import { initConfirmDialogs } from "./confirm-dialog.js";
import { initCountUps } from "./count-up.js";
import { initCountdowns } from "./countdown.js";
import { initDemoClock } from "./demo-clock.js";
import { initFeeCalculator } from "./fee-calculator.js";
import { initImagePreviews } from "./image-preview.js";
import { initParallax } from "./parallax.js";
import { initReveal } from "./reveal.js";
import { initRipples } from "./ripple.js";
import { initToasts } from "./toast.js";

initFeeCalculator();
initImagePreviews();
initToasts();
initCountdowns();
initDemoClock();
initConfirmDialogs();
initReveal();
initCountUps();
initParallax();
initRipples();
initChrome();
