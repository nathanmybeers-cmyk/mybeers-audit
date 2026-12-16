// Edge Function « avis-google »
// Récupère les avis Google Business Profile, UNE FICHE À LA FOIS, en stockant les
// avis dans Supabase. À chaque mise à jour, TOUS les avis sont relus pour garder
// le statut « répondu » exact (une réponse ne change pas la date de l'avis). Recalcule les agrégats que l'API ne fournit
// pas (répartition par étoiles, taux de réponse) et fait ressortir les points
// négatifs récurrents par mots-clés. Détient le secret côté serveur.
//
// Appels :
//   GET (sans param)        → annuaire léger des fiches [{placeId, title, address}]
//   GET ?place=<placeId>    → données complètes d'une fiche (note, avis, agrégats, points négatifs)
//   &force=1                → ignore le cache résumé (6 h) et relit les avis chez Google
// L'historique mensuel de la note est recalculé à chaque relecture et conservé dans gmb_rating_history.
//
// Secrets requis : GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
}

const STAR: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 }
const DIRECTORY_TTL_MS = 24 * 60 * 60 * 1000 // 24 h
const SUMMARY_TTL_MS = 6 * 60 * 60 * 1000    // 6 h
const MAX_FETCH = 3000
const SB_PAGE = 1000   // Supabase renvoie au plus 1000 lignes par requête

// Thèmes des points NÉGATIFS (analysés sur les avis <= 3 ★, accents ignorés)
const NEG_THEMES: { key: string; kw: string[] }[] = [
  { key: "Attente / service",        kw: ["attente", "attendre", "attendu", "lent", "lente", "lents", "lenteur", "rapidite", "file", "queue", "patienter", "interminable", "jamais servi", "mal servi"] },
  { key: "Prix",                     kw: ["prix", "cher", "chere", "chers", "tarif", "couteux", "arnaque", "ruineux", "abuse", "hors de prix"] },
  { key: "Propreté / hygiène",       kw: ["sale", "salete", "proprete", "crasse", "toilette", "hygiene", "collant", "poisseux", "degueulasse", "degoutant"] },
  { key: "Bruit / ambiance",         kw: ["bruit", "bruyant", "sonore", "trop fort", "assourdissant", "vacarme"] },
  { key: "Accueil / personnel",      kw: ["desagreable", "agressif", "impoli", "antipathique", "mal recu", "malpoli", "meprisant", "personnel froid", "accueil froid", "pas aimable", "pas accueillant"] },
  { key: "Qualité bière / produits", kw: ["plate", "eventee", "tiede", "biere chaude", "gobelet", "plastique", "pas de mousse", "infecte", "fade", "mauvaise biere"] },
  { key: "Affluence / manque de place", kw: ["bonde", "trop de monde", "surcharge", "serre", "plus de place", "aucune place", "pas de place", "blinde"] },
  { key: "Organisation / horaires",  kw: ["reservation", "organisation", "ferme", "horaire", "erreur de commande", "oubli", "desorganise", "mal organise"] },
]

// Thèmes des points POSITIFS (analysés sur les avis >= 4 ★)
const POS_THEMES: { key: string; kw: string[] }[] = [
  { key: "Ambiance / cadre",         kw: ["ambiance", "cadre", "chaleureux", "convivial", "agreable", "cosy", "decor", "deco", "terrasse", "detente", "bonne ambiance"] },
  { key: "Accueil / personnel",      kw: ["accueil", "accueillant", "souriant", "aimable", "sympathique", "gentil", "personnel au top", "serveuse adorable", "serveur sympa", "attentionne", "service au top"] },
  { key: "Choix de bières",          kw: ["choix", "selection", "variete", "carte", "degustation", "artisanale", "large choix", "bonnes bieres", "belle carte"] },
  { key: "Rapport qualité-prix",     kw: ["rapport qualite", "qualite prix", "prix correct", "abordable", "raisonnable", "happy hour", "pas cher"] },
  { key: "Concept / animations",     kw: ["concept", "concert", "quiz", "animation", "evenement", "blind test", "karaoke", "retransmission", "match", "musique live"] },
  { key: "Très bon moment",          kw: ["super", "genial", "excellent", "parfait", "recommande", "incontournable", "adore", "formidable", "bon moment", "agreable moment"] },
]
const norm = (s: string) => (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")

// Ne conserve que la partie fran\u00e7aise d'un avis (Google ajoute souvent la traduction)
//  - \u00ab texte FR (Translated by Google) texte EN \u00bb      \u2192 on garde ce qui pr\u00e9c\u00e8de
//  - \u00ab (Translated by Google) texte EN (Original) FR \u00bb \u2192 on garde ce qui suit (Original)
function frenchOnly(text: string | null): string {
  if (!text) return ""
  const orig = text.indexOf("(Original)")
  if (orig !== -1) return text.slice(orig + "(Original)".length).trim()
  const trans = text.indexOf("(Translated by Google)")
  if (trans !== -1) return text.slice(0, trans).trim()
  return text.trim()
}

async function getAccessToken(): Promise<string> {
  const body = new URLSearchParams({
    client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "",
    client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "",
    refresh_token: Deno.env.get("GOOGLE_REFRESH_TOKEN") ?? "",
    grant_type: "refresh_token",
  })
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body,
  })
  if (!r.ok) throw new Error(`OAuth refresh ${r.status} : ${await r.text()}`)
  return (await r.json()).access_token as string
}

async function gget(url: string, token: string): Promise<any> {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
  const j = await r.json()
  if (!r.ok) throw new Error(`${url.split("?")[0]} → ${r.status} : ${JSON.stringify(j).slice(0, 200)}`)
  return j
}

// ── Supabase REST ────────────────────────────────────────────────────────────
const SB_URL = Deno.env.get("SUPABASE_URL") ?? ""
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
const sbHeaders = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" }

async function cacheGet(key: string, ttl: number): Promise<any | null> {
  try {
    const r = await fetch(`${SB_URL}/rest/v1/gmb_cache?cache_key=eq.${encodeURIComponent(key)}&select=data,updated_at`, { headers: sbHeaders })
    const rows = await r.json()
    if (!rows?.[0]) return null
    if (Date.now() - new Date(rows[0].updated_at).getTime() > ttl) return null
    return rows[0].data
  } catch { return null }
}
async function cachePut(key: string, data: unknown): Promise<void> {
  try {
    await fetch(`${SB_URL}/rest/v1/gmb_cache`, {
      method: "POST", headers: { ...sbHeaders, Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify([{ cache_key: key, data, updated_at: new Date().toISOString() }]),
    })
  } catch { /* best-effort */ }
}
async function reviewsMaxUpdate(placeId: string): Promise<number | null> {
  try {
    const r = await fetch(`${SB_URL}/rest/v1/gmb_reviews?place_id=eq.${encodeURIComponent(placeId)}&select=update_time&order=update_time.desc&limit=1`, { headers: sbHeaders })
    const rows = await r.json()
    return rows?.[0]?.update_time ? new Date(rows[0].update_time).getTime() : null
  } catch { return null }
}
async function reviewsUpsert(rows: any[]): Promise<void> {
  if (!rows.length) return
  for (let i = 0; i < rows.length; i += 500) {
    await fetch(`${SB_URL}/rest/v1/gmb_reviews`, {
      method: "POST", headers: { ...sbHeaders, Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify(rows.slice(i, i + 500)),
    })
  }
}
// Lecture paginée : au-delà de 1000 avis, une seule requête serait tronquée
async function sbAll(query: string): Promise<any[]> {
  let out: any[] = []
  for (let off = 0; off < MAX_FETCH; off += SB_PAGE) {
    const r = await fetch(`${SB_URL}/rest/v1/gmb_reviews?${query}&offset=${off}&limit=${SB_PAGE}`, { headers: sbHeaders })
    const rows = await r.json()
    if (!Array.isArray(rows)) break
    out = out.concat(rows)
    if (rows.length < SB_PAGE) break
  }
  return out
}
async function reviewsAll(placeId: string): Promise<any[]> {
  return sbAll(`place_id=eq.${encodeURIComponent(placeId)}&select=star,comment,author,create_time,update_time,has_reply&order=update_time.desc,review_id`)
}

async function paginate(baseUrl: string, token: string, field: string, cap = 2000): Promise<any[]> {
  let out: any[] = [], pageToken = ""
  do {
    const url = baseUrl + (baseUrl.includes("?") ? "&" : "?") + (pageToken ? `pageToken=${encodeURIComponent(pageToken)}` : "")
    const d = await gget(url, token)
    out = out.concat(d[field] ?? [])
    pageToken = d.nextPageToken ?? ""
  } while (pageToken && out.length < cap)
  return out
}

// ── Annuaire : placeId → { resource, title, address } (cache 24 h) ───────────
async function getDirectory(token: string, force: boolean): Promise<Record<string, any>> {
  if (!force) { const c = await cacheGet("directory", DIRECTORY_TTL_MS); if (c) return c }
  const accounts = await paginate("https://mybusinessaccountmanagement.googleapis.com/v1/accounts", token, "accounts")
  const dir: Record<string, any> = {}
  for (const acc of accounts) {
    try {
      const locs = await paginate(
        `https://mybusinessbusinessinformation.googleapis.com/v1/${acc.name}/locations?readMask=name,title,storefrontAddress,metadata&pageSize=100`,
        token, "locations",
      )
      for (const loc of locs) {
        const placeId = loc.metadata?.placeId
        if (!placeId) continue
        dir[placeId] = {
          resource: `${acc.name}/${loc.name}`,
          title: loc.title ?? "",
          address: [loc.storefrontAddress?.locality, loc.storefrontAddress?.postalCode].filter(Boolean).join(" "),
        }
      }
    } catch (e) { console.warn(`locations ${acc.name}: ${e instanceof Error ? e.message : e}`) }
  }
  await cachePut("directory", dir)
  return dir
}

// ── Synchro complète : relit TOUS les avis de la fiche à chaque mise à jour ──
// Une réponse du propriétaire ne modifie pas l'updateTime de l'avis : une synchro
// limitée aux avis récents laissait donc « sans réponse » des avis répondus après
// coup. On relit tout (≈ 1 appel Google par tranche de 50 avis) pour garder le
// statut de réponse exact et retirer les avis supprimés par Google.
async function syncReviews(token: string, placeId: string, info: any) {
  const storedMax = await reviewsMaxUpdate(placeId)
  let all: any[] = [], averageRating = 0, totalReviewCount = 0, pageToken = ""
  do {
    const url = `https://mybusiness.googleapis.com/v4/${info.resource}/reviews?pageSize=50&orderBy=updateTime desc` +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "")
    const d = await gget(url, token)
    averageRating = d.averageRating ?? averageRating
    totalReviewCount = d.totalReviewCount ?? totalReviewCount
    for (const rv of (d.reviews ?? [])) {
      const ut = rv.updateTime ? new Date(rv.updateTime).getTime() : 0
      all.push({
        place_id: placeId,
        review_id: rv.reviewId ?? rv.name ?? `${ut}`,
        star: STAR[rv.starRating] ?? null,
        comment: rv.comment ?? null,
        author: rv.reviewer?.displayName ?? "Anonyme",
        create_time: rv.createTime ?? null,
        update_time: rv.updateTime ?? null,
        has_reply: !!rv.reviewReply?.comment,
      })
    }
    pageToken = d.nextPageToken ?? ""
  } while (pageToken && all.length < MAX_FETCH)
  const complete = !pageToken   // liste Google lue jusqu'au bout
  await reviewsUpsert(all)
  if (complete) await reviewsDeleteMissing(placeId, new Set(all.map((r) => r.review_id)))
  const newCount = all.filter((r) => storedMax === null || (r.update_time && new Date(r.update_time).getTime() > storedMax)).length
  return { averageRating, totalReviewCount, newCount, firstSync: storedMax === null }
}

// Retire de Supabase les avis qui n'existent plus chez Google (supprimés par l'auteur ou par Google)
async function reviewsDeleteMissing(placeId: string, keep: Set<string>): Promise<void> {
  try {
    const stored = await sbAll(`place_id=eq.${encodeURIComponent(placeId)}&select=review_id&order=review_id`)
    const gone = stored.map((x) => x.review_id).filter((id) => !keep.has(id))
    for (let i = 0; i < gone.length; i += 50) {
      const ids = gone.slice(i, i + 50).map((id) => `"${String(id).replace(/"/g, '\\"')}"`).join(",")
      await fetch(`${SB_URL}/rest/v1/gmb_reviews?place_id=eq.${encodeURIComponent(placeId)}&review_id=in.(${encodeURIComponent(ids)})`, { method: "DELETE", headers: sbHeaders })
    }
  } catch { /* non bloquant : les agrégats restent calculés sur l'existant */ }
}

// ── Points récurrents par mots-clés (négatifs ou positifs) ──────────────────
// predicate sélectionne la tranche de notes ; total = avis de la tranche (avec
// ou sans texte) ; analyzedCount = ceux contenant un commentaire analysable.
function analyzeThemes(
  reviews: any[],
  themes: { key: string; kw: string[] }[],
  predicate: (s: number) => boolean,
) {
  const inBucket = reviews.filter((r) => predicate(r.star ?? 0))
  const withText = inBucket.filter((r) => r.comment)
  const acc = themes.map((t) => ({ key: t.key, count: 0, lastDate: null as string | null, samples: [] as any[] }))
  for (const r of withText) {
    const fr = frenchOnly(r.comment)
    const c = norm(fr)
    const d = r.create_time ?? r.update_time ?? null
    themes.forEach((t, i) => {
      if (t.kw.some((k) => c.includes(norm(k)))) {
        acc[i].count++
        if (d && (!acc[i].lastDate || new Date(d) > new Date(acc[i].lastDate as string))) acc[i].lastDate = d
        if (acc[i].samples.length < 1) acc[i].samples.push({ text: fr.replace(/\s+/g, " ").trim(), date: d, stars: r.star ?? 0 })
      }
    })
  }
  return {
    total: inBucket.length,
    analyzedCount: withText.length,
    themes: acc.filter((t) => t.count > 0).sort((a, b) => b.count - a.count),
  }
}

// ── Historique mensuel de la note (calculé depuis les dates de publication) ─
// avg_cumul = moyenne de tous les avis publiés jusqu'à la fin du mois (≈ note affichée par Google à cette date)
// avg_month = moyenne des avis publiés dans le mois. Les avis supprimés depuis ne sont plus comptés.
function ratingHistory(placeId: string, stored: any[]) {
  const byMonth: Record<string, { n: number; sum: number }> = {}
  for (const rv of stored) {
    const d = rv.create_time ?? rv.update_time
    if (!d || !rv.star) continue
    const m = String(d).slice(0, 7)
    ;(byMonth[m] ??= { n: 0, sum: 0 }); byMonth[m].n++; byMonth[m].sum += rv.star
  }
  const months = Object.keys(byMonth).sort()
  if (!months.length) return []
  const out: any[] = []
  const now = new Date().toISOString().slice(0, 7)
  let [y, mo] = months[0].split("-").map(Number), n = 0, sum = 0
  while (true) {
    const key = `${y}-${String(mo).padStart(2, "0")}`
    const cur = byMonth[key] ?? { n: 0, sum: 0 }
    n += cur.n; sum += cur.sum
    out.push({
      place_id: placeId, month: `${key}-01`,
      avg_cumul: n ? Math.round((sum / n) * 100) / 100 : null, count_cumul: n,
      avg_month: cur.n ? Math.round((cur.sum / cur.n) * 100) / 100 : null, count_month: cur.n,
    })
    if (key >= now) break
    mo++; if (mo > 12) { mo = 1; y++ }
  }
  return out
}
async function historyUpsert(rows: any[]): Promise<void> {
  try {
    for (let i = 0; i < rows.length; i += 500) {
      await fetch(`${SB_URL}/rest/v1/gmb_rating_history`, {
        method: "POST", headers: { ...sbHeaders, Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(rows.slice(i, i + 500).map((r) => ({ ...r, computed_at: new Date().toISOString() }))),
      })
    }
  } catch { /* non bloquant : la courbe reste dans la réponse */ }
}

// ── Agrégats sur l'ensemble stocké ───────────────────────────────────────────
function summarize(placeId: string, info: any, stored: any[], sync: any) {
  const dist: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
  let replied = 0, negativeNoReply = 0
  for (const rv of stored) {
    const s = rv.star ?? 0
    if (s) dist[s]++
    if (rv.has_reply) replied++
    if (s > 0 && s <= 3 && !rv.has_reply) negativeNoReply++
  }
  const recent = stored.slice(0, 8).map((rv) => ({
    author: rv.author ?? "Anonyme", stars: rv.star ?? 0,
    comment: frenchOnly(rv.comment).slice(0, 280), date: rv.create_time ?? rv.update_time ?? null,
    replied: !!rv.has_reply,
  }))
  return {
    placeId, title: info.title, address: info.address,
    averageRating: Number(sync.averageRating) || 0,
    totalReviewCount: Number(sync.totalReviewCount) || stored.length,
    fetchedCount: stored.length,
    distribution: dist, replied,
    responseRate: stored.length ? Math.round((replied / stored.length) * 100) : 0,
    negativeNoReply,
    negative: analyzeThemes(stored, NEG_THEMES, (s) => s > 0 && s <= 3),
    positive: analyzeThemes(stored, POS_THEMES, (s) => s >= 4),
    recent, newSinceLast: sync.newCount, ts: Date.now(),
    history: ratingHistory(placeId, stored).map(({ place_id: _p, ...h }) => h),
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS })
  const json = (obj: unknown, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } })
  try {
    const url = new URL(req.url)
    const place = url.searchParams.get("place")
    const force = url.searchParams.get("force") === "1"
    const token = await getAccessToken()

    if (!place) {
      const dir = await getDirectory(token, force)
      const list = Object.entries(dir).map(([placeId, v]: [string, any]) => ({ placeId, title: v.title, address: v.address }))
      return json({ locations: list, count: list.length })
    }

    const cacheKey = `loc_${place}`
    if (!force) { const c = await cacheGet(cacheKey, SUMMARY_TTL_MS); if (c) return json({ ...c, cached: true }) }
    const dir = await getDirectory(token, force)
    const info = dir[place]
    if (!info) return json({ error: "Fiche introuvable dans le compte Google (placeId non géré par ce compte)." }, 404)

    const sync = await syncReviews(token, place, info)   // relit tous les avis (statut de réponse à jour)
    const stored = await reviewsAll(place)               // ensemble complet conservé dans Supabase
    const summary = summarize(place, info, stored, sync)
    await historyUpsert(ratingHistory(place, stored))    // historique de la note, conservé en base
    await cachePut(cacheKey, summary)
    return json(summary)
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})
