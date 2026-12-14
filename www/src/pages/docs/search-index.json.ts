import type { APIRoute } from "astro";
import { guidePages, guideURL } from "../../lib/guide";

export const GET: APIRoute = () => {
  const search = guidePages.map((item) => ({
    title: item.title,
    description: item.description,
    url: guideURL(item.slug),
    text: `${item.keywords || ""} ${item.content.rawContent()}`,
  }));
  return new Response(JSON.stringify(search), {
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
};
