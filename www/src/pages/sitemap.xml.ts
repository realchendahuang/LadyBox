import type { APIRoute } from "astro";
import { guidePages, guideURL } from "../lib/guide";

function escapeXML(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export const GET: APIRoute = ({ site }) => {
  const origin = site ?? new URL("https://ladybox.chendahuang.com");
  const base = import.meta.env.BASE_URL;
  const routes = [base, `${base}privacy/`, ...guidePages.map((page) => guideURL(page.slug))];
  const uniqueURLs = [...new Set(routes.map((route) => new URL(route, origin).href))];
  const entries = uniqueURLs.map((loc) => `  <url><loc>${escapeXML(loc)}</loc></url>`).join("\n");
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    `${entries}\n` +
    `</urlset>\n`;
  return new Response(xml, {
    headers: { "Content-Type": "application/xml; charset=utf-8" },
  });
};
