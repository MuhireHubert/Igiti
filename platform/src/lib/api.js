// Vercel proxies this path to the staging API. Keeping the explicit variable
// first allows other hosts to opt into a different API without changing code.
const API_BASE = (import.meta.env.VITE_API_BASE_URL || "/api").replace(/\/$/, "");
let cachedCatalogue = null;
let cachedCatalogueAt = 0;
const GAMES_CACHE_MS = 60_000;

const previewGames = [
  {
    id: "africa-landmarks",
    title: "Africa: Landmarks & Wonders",
    category: "Geography",
    description: "Piece together the places and landmarks that tell Africa's story.",
    difficulty: "Relaxed",
    pieces: 60,
    accent: "terracotta",
    image: "https://images.unsplash.com/photo-1516026672322-bc52d61a55d5?auto=format&fit=crop&w=1200&q=85",
    status: "available",
  },
];

export async function getGames({ signal, detail = false } = {}) {
  if (!API_BASE) return { data: previewGames, source: "preview" };
  // Only cache the compact catalogue. A game detail has full artwork and all
  // per-piece facts, so it must be freshly loaded when the player opens it.
  if (!detail && cachedCatalogue && Date.now() - cachedCatalogueAt < GAMES_CACHE_MS) return cachedCatalogue;

  const endpoint = `${API_BASE}/v1/games${detail ? "?detail=1" : ""}`;
  // A Render service can still be waking immediately after an inactive period.
  // Retry the compact catalogue once so a temporary first response never leaves
  // a player with only the locally-rendered A-54 card.
  let response;
  let failure;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      response = await fetch(endpoint, { headers: { Accept: "application/json" }, signal, cache: "no-store" });
      if (response.ok) break;
      failure = new Error("The game library could not be loaded.");
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      failure = error;
    }
    if (attempt < 3) await new Promise((resolve) => window.setTimeout(resolve, 1000 * (2 ** attempt)));
  }
  if (!response?.ok) throw failure || new Error("The game library could not be loaded.");
  const payload = await response.json();
  const games = (payload.data ?? []).flatMap((game) => {
    // A published game becomes visible only when it has an active puzzle.
    // Players never see a placeholder or a time-limited "coming soon" card.
    if (!game.puzzles?.length) return [];
    return game.puzzles.map((puzzle) => ({
      id: puzzle.id,
      // A game can have several puzzles that intentionally share its title.
      // Do not present a duplicated heading such as "Rwanda: Rwanda".
      title: game.puzzles.length === 1 || puzzle.title.trim().toLowerCase() === game.title.trim().toLowerCase()
        ? game.title
        : `${game.title}: ${puzzle.title}`,
      category: game.category,
      description: game.description,
      difficulty: ({
        RELAXED: "Relaxed",
        CURIOUS: "Curious",
        CHALLENGING: "Challenging",
        EXPERT: "Challenging",
      })[puzzle.difficulty] || "Curious",
      pieces: puzzle.pieceCount,
      image: puzzle.imageUrl || game.thumbnailUrl || null,
      status: "available",
      gameId: game.id,
      gameSlug: game.slug,
      puzzleSlug: puzzle.slug,
      funFact: typeof puzzle.metadata?.funFact === "string" ? puzzle.metadata.funFact : "",
      funFacts: Array.isArray(puzzle.metadata?.funFacts) ? puzzle.metadata.funFacts.filter((fact) => typeof fact === "string") : [],
      allowedDifficulties: Array.isArray(puzzle.metadata?.allowedDifficulties) ? puzzle.metadata.allowedDifficulties : [puzzle.difficulty],
      price: puzzle.metadata?.pricing || null,
      requiresPurchase: Boolean(puzzle.requiresPurchase),
    }));
  });
  const result = { data: games, source: "api" };
  if (!detail) {
    cachedCatalogue = result;
    cachedCatalogueAt = Date.now();
  }
  return result;
}

export async function getGameById(id, options) {
  const { data } = await getGames({ ...options, detail: true });
  return data.find((game) => game.id === id) ?? null;
}

export function getApiBaseUrl() {
  return API_BASE;
}
