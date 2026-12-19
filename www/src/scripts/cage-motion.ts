import { animate, press, stagger } from "motion";

const EASE_OUT: [number, number, number, number] = [0.23, 1, 0.32, 1];
const TONE_SPRING_SNAPPY = {
  type: "spring" as const,
  stiffness: 520,
  damping: 38,
  mass: 0.9,
};
const THEME_STORAGE_KEY = "ladybox-theme";

export function prefersReducedMotion(): boolean {
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (root.dataset.toneMotion === "instant" || root.dataset.reducedMotion === "true") {
      return true;
    }
  }
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function clearTransform(element: Element) {
  if (element instanceof HTMLElement) {
    element.style.removeProperty("transform");
    element.style.removeProperty("opacity");
  }
}

function resolveCurrentTheme(): "light" | "dark" {
  const explicit = document.documentElement.dataset.toneMode;
  if (explicit === "light" || explicit === "dark") return explicit;
  if (typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

function applyTheme(mode: "light" | "dark", persist: boolean) {
  const root = document.documentElement;
  root.dataset.toneMode = mode;
  root.classList.toggle("dark", mode === "dark");
  root.classList.toggle("light", mode === "light");
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, mode);
    } catch {
      // Ignore storage access restrictions.
    }
  }
  const toggleButtons = document.querySelectorAll<HTMLButtonElement>("[data-theme-toggle]");
  const nextLabel = mode === "dark" ? "切换到浅色外观" : "切换到深色外观";
  toggleButtons.forEach((button) => {
    button.setAttribute("aria-label", nextLabel);
    button.setAttribute("title", nextLabel);
    button.setAttribute("aria-pressed", mode === "dark" ? "true" : "false");
  });
}

function initThemeToggle() {
  const buttons = document.querySelectorAll<HTMLButtonElement>("[data-theme-toggle]");
  if (!buttons.length) return;

  const syncLabels = () => {
    const mode = resolveCurrentTheme();
    const nextLabel = mode === "dark" ? "切换到浅色外观" : "切换到深色外观";
    buttons.forEach((button) => {
      button.setAttribute("aria-label", nextLabel);
      button.setAttribute("title", nextLabel);
      button.setAttribute("aria-pressed", mode === "dark" ? "true" : "false");
    });
  };
  syncLabels();

  buttons.forEach((button) => {
    button.addEventListener("click", () => {
      const nextMode = resolveCurrentTheme() === "dark" ? "light" : "dark";
      applyTheme(nextMode, true);
    });
  });

  if (typeof matchMedia === "function") {
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
      if (!document.documentElement.dataset.toneMode) syncLabels();
    });
  }
}

function initScrollHeader() {
  const header = document.querySelector<HTMLElement>("header.nav");
  if (!header) return;
  const syncScrollState = () => {
    header.dataset.scrolled = window.scrollY > 12 ? "true" : "false";
  };
  syncScrollState();
  window.addEventListener("scroll", syncScrollState, { passive: true });
}

function initPromptCopy() {
  const button = document.querySelector<HTMLButtonElement>("[data-copy-prompt]");
  const code = document.querySelector<HTMLElement>("#agent-prompt-code");
  if (!button || !code) return;
  const labelNode = button.querySelector<HTMLElement>("[data-copy-label]");
  const defaultLabel = labelNode?.textContent || button.textContent || "复制";
  let resetTimer: number | undefined;

  button.addEventListener("click", () => {
    const text = code.textContent?.trim();
    if (!text || !navigator.clipboard) return;
    navigator.clipboard
      .writeText(text)
      .then(() => {
        button.dataset.copied = "true";
        if (labelNode) labelNode.textContent = "已复制";
        else button.textContent = "已复制";
        window.clearTimeout(resetTimer);
        resetTimer = window.setTimeout(() => {
          delete button.dataset.copied;
          if (labelNode) labelNode.textContent = defaultLabel;
          else button.textContent = defaultLabel;
        }, 2000);
      })
      .catch(() => {});
  });
}

export function initSiteMotion() {
  initThemeToggle();
  initScrollHeader();
  initPromptCopy();

  // Immediate hero choreography (above the fold, strictly <= 230ms total including stagger, zero pre-hidden below-fold content)
  if (!prefersReducedMotion()) {
    const heroItems = document.querySelectorAll(".story-hero .story-copy > *");
    const heroArt = document.querySelector(".story-hero .character-stage");
    if (heroItems.length) {
      animate(
        heroItems,
        { opacity: [0.01, 1], y: [8, 0] },
        { duration: 0.18, delay: stagger(0.025), ease: EASE_OUT },
      )
        .finished.then(() => heroItems.forEach(clearTransform))
        .catch(() => {});
    }
    if (heroArt) {
      animate(
        heroArt,
        { opacity: [0.01, 1], y: [8, 0], scale: [0.99, 1] },
        { duration: 0.2, delay: 0.02, ease: EASE_OUT },
      )
        .finished.then(() => clearTransform(heroArt))
        .catch(() => {});
    }

    const secondaryHeader = document.querySelectorAll(
      ".guide-breadcrumb, .guide-title, .error-card, .privacy-page > h1",
    );
    if (secondaryHeader.length) {
      animate(
        secondaryHeader,
        { opacity: [0.01, 1], y: [6, 0] },
        { duration: 0.16, delay: stagger(0.02), ease: EASE_OUT },
      )
        .finished.then(() => secondaryHeader.forEach(clearTransform))
        .catch(() => {});
    }
  }

  // Details / disclosure animations (respect live instant / reduced-motion state)
  document
    .querySelectorAll<HTMLDetailsElement>("#site-language, .guide-mobile-menu, .article-outline")
    .forEach((details) => {
      details.addEventListener("toggle", () => {
        if (!details.open || prefersReducedMotion()) return;
        const body = details.querySelector<HTMLElement>(".language-options, nav, img");
        if (!body) return;
        animate(body, { opacity: [0, 1], y: [-4, 0] }, { duration: 0.16, ease: EASE_OUT })
          .finished.then(() => clearTransform(body))
          .catch(() => {});
      });
    });

  // Sync data-pressed on CTA controls so tactile press feedback works reliably across pointer & unfocused-window states
  document
    .querySelectorAll<HTMLElement>(".button, .nav-download, .copy-prompt-btn, .dialog-close")
    .forEach((control) => {
      const clearPressed = () => {
        delete control.dataset.pressed;
      };
      control.addEventListener("pointerdown", () => {
        control.dataset.pressed = "true";
        window.addEventListener("pointerup", clearPressed, { once: true });
        window.addEventListener("pointercancel", clearPressed, { once: true });
      });
      control.addEventListener("blur", clearPressed);
    });

  // Tactile spring press feedback on non-CSS-active disclosure & nav links (CTA buttons use CSS :active/[data-pressed] directly)
  const pressSelectors = [
    "header.nav nav a:not(.nav-download)",
    ".doc-links li a",
    ".guide-mobile-menu summary",
    ".article-outline summary",
  ].join(", ");

  press(pressSelectors, (element) => {
    if (prefersReducedMotion()) return;
    animate(element, { scale: 0.98 }, { duration: 0.09, ease: EASE_OUT });
    return () => {
      if (prefersReducedMotion()) {
        clearTransform(element);
        return;
      }
      animate(element, { scale: 1 }, TONE_SPRING_SNAPPY)
        .finished.then(() => clearTransform(element))
        .catch(() => {});
    };
  });
}

export function openDownloadDialog(dialog: HTMLDialogElement) {
  if (dialog.open && dialog.dataset.state !== "closing") return;
  if (prefersReducedMotion()) {
    dialog.dataset.state = "open";
    if (!dialog.open) dialog.showModal();
    return;
  }
  dialog.dataset.state = "opening";
  if (!dialog.open) dialog.showModal();
  void dialog.offsetWidth;
  dialog.dataset.state = "open";
}

export function closeDownloadDialog(dialog: HTMLDialogElement) {
  if (!dialog.open || dialog.dataset.state === "closing") return;
  if (prefersReducedMotion()) {
    delete dialog.dataset.state;
    dialog.close();
    return;
  }
  dialog.dataset.state = "closing";
  const duration = Number.parseFloat(getComputedStyle(dialog).transitionDuration);
  if (!Number.isFinite(duration) || duration <= 0) {
    delete dialog.dataset.state;
    dialog.close();
    return;
  }
  const finish = (event: TransitionEvent) => {
    if (event.target !== dialog || event.propertyName !== "opacity") return;
    dialog.removeEventListener("transitionend", finish);
    dialog.removeEventListener("transitioncancel", cancel);
    if (dialog.dataset.state === "closing") {
      delete dialog.dataset.state;
      if (dialog.open) dialog.close();
    }
  };
  const cancel = (event: TransitionEvent) => {
    if (event.target !== dialog || event.propertyName !== "opacity") return;
    dialog.removeEventListener("transitionend", finish);
    dialog.removeEventListener("transitioncancel", cancel);
    if (dialog.dataset.state === "closing") {
      delete dialog.dataset.state;
      if (dialog.open) dialog.close();
    }
  };
  dialog.addEventListener("transitionend", finish);
  dialog.addEventListener("transitioncancel", cancel);
}

export function animateSearchResults(list: HTMLUListElement) {
  if (prefersReducedMotion()) return;
  const items = list.querySelectorAll("li");
  if (!items.length) return;
  animate(
    items,
    { opacity: [0, 1], y: [6, 0] },
    { duration: 0.18, delay: stagger(0.025), ease: EASE_OUT },
  )
    .finished.then(() => items.forEach(clearTransform))
    .catch(() => {});
}
