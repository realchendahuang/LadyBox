import { animate, inView, press, stagger } from "motion";

const EASE_OUT: [number, number, number, number] = [0.23, 1, 0.32, 1];
const TONE_SPRING_SNAPPY = {
  type: "spring" as const,
  stiffness: 460,
  damping: 32,
  mass: 0.9,
};

export function prefersReducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function clearTransform(element: Element) {
  if (element instanceof HTMLElement) {
    element.style.removeProperty("transform");
    element.style.removeProperty("opacity");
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
  const defaultLabel = button.textContent || "复制指令";
  let resetTimer: number | undefined;

  button.addEventListener("click", () => {
    const text = code.textContent?.trim();
    if (!text || !navigator.clipboard) return;
    navigator.clipboard
      .writeText(text)
      .then(() => {
        button.dataset.copied = "true";
        button.textContent = "已复制 ✓";
        window.clearTimeout(resetTimer);
        resetTimer = window.setTimeout(() => {
          delete button.dataset.copied;
          button.textContent = defaultLabel;
        }, 2000);
      })
      .catch(() => {});
  });
}

export function initSiteMotion() {
  initScrollHeader();
  initPromptCopy();
  if (prefersReducedMotion()) return;

  // Immediate hero choreography (above the fold)
  const heroItems = document.querySelectorAll(".story-hero .story-copy > *");
  const heroArt = document.querySelector(".story-hero .character-stage");
  if (heroItems.length) {
    animate(
      heroItems,
      { opacity: [0.01, 1], y: [8, 0] },
      { duration: 0.28, delay: stagger(0.045), ease: EASE_OUT },
    )
      .finished.then(() => heroItems.forEach(clearTransform))
      .catch(() => {});
  }
  if (heroArt) {
    animate(
      heroArt,
      { opacity: [0.01, 1], y: [10, 0], scale: [0.99, 1] },
      { duration: 0.36, delay: 0.06, ease: EASE_OUT },
    )
      .finished.then(() => clearTransform(heroArt))
      .catch(() => {});
  }

  // Docs & secondary pages gentle entrance
  const secondaryHeader = document.querySelectorAll(
    ".guide-breadcrumb, .guide-title, .error-card, .privacy-page > h1",
  );
  if (secondaryHeader.length) {
    animate(
      secondaryHeader,
      { opacity: [0.01, 1], y: [6, 0] },
      { duration: 0.24, delay: stagger(0.04), ease: EASE_OUT },
    )
      .finished.then(() => secondaryHeader.forEach(clearTransform))
      .catch(() => {});
  }

  // Scroll-triggered staggered reveals (only pre-hide when strictly below fold)
  const cascadeContainers = document.querySelectorAll(
    ".key-features, .tool-list, .evidence-grid, .steps, .boundary-list, .doc-links",
  );
  cascadeContainers.forEach((container) => {
    const items = Array.from(container.children).filter(
      (child): child is HTMLElement => child instanceof HTMLElement,
    );
    if (!items.length) return;
    const rect = container.getBoundingClientRect();
    if (rect.top <= window.innerHeight * 0.94) return;
    items.forEach((item) => {
      item.style.opacity = "0";
      item.style.transform = "translateY(12px)";
    });
    inView(
      container,
      () => {
        animate(
          items,
          { opacity: [0, 1], y: [12, 0] },
          { duration: 0.28, delay: stagger(0.045), ease: EASE_OUT },
        )
          .finished.then(() => items.forEach(clearTransform))
          .catch(() => {});
      },
      { amount: 0.12 },
    );
  });

  const blockReveals = document.querySelectorAll(
    ".manifesto-copy, .prompt-panel, .download-box, .license",
  );
  blockReveals.forEach((block) => {
    if (!(block instanceof HTMLElement)) return;
    if (block.getBoundingClientRect().top <= window.innerHeight * 0.94) return;
    block.style.opacity = "0";
    block.style.transform = "translateY(12px)";
    inView(
      block,
      () => {
        animate(block, { opacity: [0, 1], y: [12, 0] }, { duration: 0.3, ease: EASE_OUT })
          .finished.then(() => clearTransform(block))
          .catch(() => {});
      },
      { amount: 0.14 },
    );
  });

  // Details / disclosure animations
  document
    .querySelectorAll<HTMLDetailsElement>("#site-language, .guide-mobile-menu, .article-outline")
    .forEach((details) => {
      details.addEventListener("toggle", () => {
        if (!details.open) return;
        const body = details.querySelector<HTMLElement>(".language-options, nav, img");
        if (!body) return;
        animate(body, { opacity: [0, 1], y: [-4, 0] }, { duration: 0.16, ease: EASE_OUT })
          .finished.then(() => clearTransform(body))
          .catch(() => {});
      });
    });

  // Tactile press feedback on interactive elements
  const pressSelectors = [
    ".button",
    ".nav-download",
    ".copy-prompt-btn",
    "header.nav nav a",
    ".guide-sidebar nav a",
    ".guide-pagination a",
    ".guide-mobile-menu summary",
    ".article-outline summary",
    ".search-heading button",
    ".dialog-close",
  ].join(", ");

  press(pressSelectors, (element) => {
    animate(element, { scale: 0.975 }, { duration: 0.075, ease: EASE_OUT });
    return () => {
      animate(element, { scale: 1 }, TONE_SPRING_SNAPPY)
        .finished.then(() => clearTransform(element))
        .catch(() => {});
    };
  });
}

export function animateDownloadDialog(dialog: HTMLDialogElement) {
  if (prefersReducedMotion()) return;
  animate(
    dialog,
    { opacity: [0, 1], y: [6, 0], scale: [0.975, 1] },
    { duration: 0.2, ease: EASE_OUT },
  )
    .finished.then(() => clearTransform(dialog))
    .catch(() => {});

  const options = dialog.querySelectorAll(".platform-option");
  if (options.length) {
    animate(
      options,
      { opacity: [0, 1], y: [6, 0] },
      { duration: 0.2, delay: stagger(0.03), ease: EASE_OUT },
    )
      .finished.then(() => options.forEach(clearTransform))
      .catch(() => {});
  }
}

export function animateSearchResults(list: HTMLUListElement) {
  if (prefersReducedMotion()) return;
  const items = list.querySelectorAll("li");
  if (!items.length) return;
  animate(
    items,
    { opacity: [0, 1], y: [6, 0] },
    { duration: 0.2, delay: stagger(0.025), ease: EASE_OUT },
  )
    .finished.then(() => items.forEach(clearTransform))
    .catch(() => {});
}
