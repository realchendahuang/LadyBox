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

export function initSiteMotion() {
  if (prefersReducedMotion()) return;

  // Immediate hero choreography (above the fold)
  const heroItems = document.querySelectorAll(".story-hero .story-copy > *");
  const heroArt = document.querySelector(".story-hero .character");
  if (heroItems.length) {
    animate(
      heroItems,
      { opacity: [0.01, 1], y: [10, 0] },
      { duration: 0.34, delay: stagger(0.05), ease: EASE_OUT },
    )
      .finished.then(() => heroItems.forEach(clearTransform))
      .catch(() => {});
  }
  if (heroArt) {
    animate(
      heroArt,
      { opacity: [0.01, 1], y: [12, 0], scale: [0.985, 1] },
      { duration: 0.42, delay: 0.08, ease: EASE_OUT },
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
      { opacity: [0.01, 1], y: [8, 0] },
      { duration: 0.28, delay: stagger(0.045), ease: EASE_OUT },
    )
      .finished.then(() => secondaryHeader.forEach(clearTransform))
      .catch(() => {});
  }

  // Scroll-triggered staggered reveals (only pre-hide when strictly below fold)
  const cascadeContainers = document.querySelectorAll(
    ".tool-list, .evidence-grid, .steps, .boundary-list, .doc-links",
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
      item.style.transform = "translateY(14px)";
    });
    inView(
      container,
      () => {
        animate(
          items,
          { opacity: [0, 1], y: [14, 0] },
          { duration: 0.34, delay: stagger(0.055), ease: EASE_OUT },
        )
          .finished.then(() => items.forEach(clearTransform))
          .catch(() => {});
      },
      { amount: 0.12 },
    );
  });

  const blockReveals = document.querySelectorAll(".manifesto, .product, .download-box, .license");
  blockReveals.forEach((block) => {
    if (!(block instanceof HTMLElement)) return;
    if (block.getBoundingClientRect().top <= window.innerHeight * 0.94) return;
    block.style.opacity = "0";
    block.style.transform = "translateY(14px)";
    inView(
      block,
      () => {
        animate(block, { opacity: [0, 1], y: [14, 0] }, { duration: 0.36, ease: EASE_OUT })
          .finished.then(() => clearTransform(block))
          .catch(() => {});
      },
      { amount: 0.14 },
    );
  });

  // Details / disclosure animations (non-blocking; keeps synchronous open attribute)
  document
    .querySelectorAll<HTMLDetailsElement>(
      "#site-language, .first-look, .guide-mobile-menu, .article-outline",
    )
    .forEach((details) => {
      details.addEventListener("toggle", () => {
        if (!details.open) return;
        const body = details.querySelector<HTMLElement>(".language-options, nav, img");
        if (!body) return;
        animate(body, { opacity: [0, 1], y: [-4, 0] }, { duration: 0.18, ease: EASE_OUT })
          .finished.then(() => clearTransform(body))
          .catch(() => {});
      });
    });

  // Tactile click/press feedback on interactive elements
  const pressSelectors = [
    ".button",
    "header.nav nav a",
    ".guide-sidebar nav a",
    ".guide-pagination a",
    ".guide-mobile-menu summary",
    ".article-outline summary",
    ".search-heading button",
    ".dialog-close",
  ].join(", ");

  press(pressSelectors, (element) => {
    animate(element, { scale: 0.97 }, { duration: 0.08, ease: EASE_OUT });
    return () => {
      animate(element, { scale: 1 }, TONE_SPRING_SNAPPY)
        .finished.then(() => clearTransform(element))
        .catch(() => {});
    };
  });

  // Subtle pointer Fresnel specular tracking on Tier 2/3 Liquid Glass cards & buttons
  const glintTargets = document.querySelectorAll<HTMLElement>(
    ".tool-list article, .evidence-card, .steps article, .boundary-list article, .community-docs .doc-links li, .download-box, .button, .nav-download",
  );
  glintTargets.forEach((node) => {
    node.addEventListener("pointermove", (event) => {
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const x = Math.max(0, Math.min(100, ((event.clientX - rect.left) / rect.width) * 100));
      const y = Math.max(0, Math.min(100, ((event.clientY - rect.top) / rect.height) * 100));
      node.style.setProperty("--tone-glint-x", `${x.toFixed(1)}%`);
      node.style.setProperty("--tone-glint-y", `${y.toFixed(1)}%`);
    });
  });
}

export function animateDownloadDialog(dialog: HTMLDialogElement) {
  if (prefersReducedMotion()) return;
  animate(
    dialog,
    { opacity: [0, 1], y: [10, 0], scale: [0.975, 1] },
    { duration: 0.22, ease: EASE_OUT },
  )
    .finished.then(() => clearTransform(dialog))
    .catch(() => {});

  const options = dialog.querySelectorAll(".platform-option");
  if (options.length) {
    animate(
      options,
      { opacity: [0, 1], y: [8, 0] },
      { duration: 0.22, delay: stagger(0.035), ease: EASE_OUT },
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
    { opacity: [0, 1], y: [8, 0] },
    { duration: 0.22, delay: stagger(0.03), ease: EASE_OUT },
  )
    .finished.then(() => items.forEach(clearTransform))
    .catch(() => {});
}
