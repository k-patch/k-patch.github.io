import type { APIRoute } from 'astro';
import { loadPatchCatalog, toPatchDetail } from '../../../../utils/patches';

export async function getStaticPaths() {
  // Keyed by game id (latin, stable) and the per-game slug. The public page URL
  // uses the game title instead, so the two must not be confused: the client
  // builds this path from the patch key, never from the URL segment.
  const catalog = await loadPatchCatalog();
  return catalog.flatMap((group) =>
    group.patches.map((patch) => ({
      params: { game: group.id, slug: patch.slug },
      props: { detail: toPatchDetail(patch) },
    }))
  );
}

export const GET: APIRoute = ({ props }) =>
  new Response(JSON.stringify(props.detail), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
