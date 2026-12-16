// Edge Function « ads-sync »
// Sauvegarde permanente des boosts Meta dans Supabase (table ads_boosts).
//
//  • Un boost TERMINÉ est enregistré une fois pour toutes, avec les totaux du boost entier.
//  • Un boost EN COURS n'est pas enregistré : il est renvoyé « en direct » à l'app et redemandé ensuite.
//  • Premier remplissage par tranches de 12 mois (partial=true tant que la tranche n'atteint pas aujourd'hui).
//  • ads_sync.synced_until = curseur : tout boost démarré avant a été lu. Au passage suivant, on ne demande à Meta
//    que les boosts démarrés depuis + ceux restés en cours (pending_ids). pending_from = début du plus ancien en cours.
//
// Appels :
//   GET ?pdv=<etablissements.id>   → synchronise l'établissement, renvoie { live:[boosts en cours], … }
//   GET ?cron=1&batch=2            → passage nocturne : les N établissements les moins récemment synchronisés
//
// Le token Meta est lu dans la table etablissements avec la clé service_role : il ne transite pas par l'app.
// Déploiement : éditeur web Supabase, sans vérification JWT (comme avis-google). Adresse réelle : /functions/v1/bright-handler

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
}
const GRAPH = "https://graph.facebook.com/v25.0/"
const SB_URL = Deno.env.get("SUPABASE_URL") ?? ""
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
const sbH = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" }
const HISTORY_MONTHS = 36          // Meta limite les statistiques à 37 mois
const WINDOW_MONTHS = 12
const RESYNC_AFTER_MS = 20 * 3600e3 // cron : un établissement synchronisé il y a moins de 20 h est sauté

// ── Dates (fuseau de Paris) ──────────────────────────────────────────────────
const parisDate = (d = new Date()) => d.toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" }) // YYYY-MM-DD
const addDays = (iso: string, n: number) => { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
const addMonths = (iso: string, n: number) => { const d = new Date(iso + "T12:00:00Z"); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 10) }

// ── Meta ─────────────────────────────────────────────────────────────────────
async function meta(path: string, token: string): Promise<any> {
  const url = (path.startsWith("http") ? path : GRAPH + path)
  const sep = url.includes("?") ? "&" : "?"
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(url.includes("access_token=") ? url : `${url}${sep}access_token=${token}`)
    const j = await r.json()
    if (!j.error) return j
    // Erreur passagère (code 1/2) : on réessaie ; quota (4/17/32/613) ou autre : on remonte l'erreur
    if (![1, 2].includes(j.error.code) || attempt === 2) throw new Error(`Meta ${j.error.code} : ${j.error.message}`)
    await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)))
  }
}
async function metaAll(path: string, token: string, cap = 3000): Promise<any[]> {
  let out: any[] = [], next: string | null = path
  while (next && out.length < cap) {
    const d = await meta(next, token)
    out = out.concat(d.data ?? [])
    next = d.paging?.next ?? null
  }
  return out
}

// ── Supabase REST ────────────────────────────────────────────────────────────
async function sb(path: string, init: RequestInit = {}): Promise<any> {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...init, headers: { ...sbH, ...(init.headers ?? {}) } })
  const t = await r.text()
  if (!r.ok) throw new Error(`Supabase ${r.status} : ${t.slice(0, 200)}`)
  return t ? JSON.parse(t) : null
}
const upsert = (table: string, rows: unknown[]) => rows.length
  ? sb(table, { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(rows) })
  : Promise.resolve()

// Ciblage réduit aux champs affichés dans l'app (âge, genre, zone, intérêts, audiences)
function slimTargeting(t: any = {}) {
  const gl = t.geo_locations ?? {}
  const pick = (arr: any[] | undefined, keys: string[]) => arr?.map((x) => Object.fromEntries(keys.filter((k) => x[k] !== undefined).map((k) => [k, x[k]])))
  return {
    age_min: t.age_min, age_max: t.age_max, genders: t.genders, publisher_platforms: t.publisher_platforms,
    geo_locations: {
      custom_locations: pick(gl.custom_locations, ["name", "address_string", "radius"]),
      cities: pick(gl.cities, ["name", "radius"]), regions: pick(gl.regions, ["name"]),
      places: pick(gl.places, ["key", "name", "radius"]), countries: gl.countries,
    },
    flexible_spec: (t.flexible_spec ?? []).map((spec: any) => Object.fromEntries(Object.entries(spec)
      .filter(([, v]) => Array.isArray(v)).map(([k, v]: [string, any]) => [k, v.map((x: any) => ({ name: x.name }))]))),
    custom_audiences: pick(t.custom_audiences, ["name"]),
  }
}

// ── Synchronisation d'un établissement ──────────────────────────────────────
async function syncPdv(pdv: any, allCfg: any[]) {
  const token = pdv.fb_token
  if (!pdv.ad_account_id || !token) throw new Error("Compte publicitaire ou token non configuré")
  const accounts = String(pdv.ad_account_id).split(",").map((s) => s.trim()).filter(Boolean)
  const today = parisDate()
  const state = (await sb(`ads_sync?pdv_id=eq.${encodeURIComponent(pdv.id)}&select=*`))?.[0] ?? null
  const coveredFrom = state?.covered_from ?? addDays(addMonths(today, -HISTORY_MONTHS), 1)
  const since = state?.synced_until ?? coveredFrom
  // Fenêtre de 12 mois au plus par appel (premier remplissage des gros comptes) ; l'app relance tant que partial=true
  const windowEnd = addMonths(since, WINDOW_MONTHS) < today ? addMonths(since, WINDOW_MONTHS) : today
  const ST_ALL = encodeURIComponent('["ACTIVE","PAUSED","ARCHIVED","CAMPAIGN_PAUSED","ADSET_PAUSED","IN_PROCESS","WITH_ISSUES"]')

  // 1. Campagnes démarrées dans la fenêtre [since, windowEnd]
  let list: any[] = []
  for (const acc of accounts) {
    list = list.concat(await metaAll(`${acc}/campaigns?fields=id,start_time&effective_status=${ST_ALL}&limit=200`, token, 5000))
  }
  // + les boosts restés en cours au passage précédent (redemandés jusqu'à ce qu'ils soient terminés)
  const from = addDays(since, -2)   // marge de 2 jours : un doublon est sans effet (upsert)
  const ids = [...new Set([
    ...list.filter((c) => c.start_time && c.start_time.slice(0, 10) >= from && c.start_time.slice(0, 10) <= windowEnd).map((c) => c.id),
    ...(state?.pending_ids ?? []),
  ])]

  // 2. Par lots de 25 : détails, ensembles + ciblage, créatifs, et statistiques du boost ENTIER (date_preset=maximum)
  const camps: Record<string, any> = {}
  const fields = "name,start_time,stop_time,status,effective_status,daily_budget,lifetime_budget,budget_remaining,promoted_object{page_id}," +
    "adsets.limit(25){name,end_time,targeting,promoted_object{page_id}}," +
    "ads.limit(10){creative{object_type,thumbnail_url,instagram_permalink_url,effective_object_story_id,object_story_spec{page_id,instagram_actor_id}}}," +
    "insights.date_preset(maximum){objective,spend,reach,impressions,actions}"
  const platMap: Record<string, Set<string>> = {}   // plateformes ayant réellement diffusé (Advantage+ : FB ET IG)
  for (let i = 0; i < ids.length; i += 25) {
    const chunk = ids.slice(i, i + 25).join(",")
    Object.assign(camps, await meta(`?ids=${chunk}&fields=${encodeURIComponent(fields)}`, token))
    const pl = await meta(`?ids=${chunk}&fields=${encodeURIComponent("insights.date_preset(maximum).breakdowns(publisher_platform){spend}")}`, token)
    for (const [id, v] of Object.entries<any>(pl)) {
      (v.insights?.data ?? []).forEach((r: any) => { if ((parseFloat(r.spend) || 0) > 0) (platMap[id] ??= new Set()).add(r.publisher_platform) })
    }
  }
  const insights = Object.entries<any>(camps).map(([id, c]) => c.insights?.data?.[0] ? { campaign_id: id, ...c.insights.data[0] } : null)
    .filter(Boolean) as any[]   // sans statistiques = jamais diffusée → ignorée (comme dans l'app)

  // 4. Filtre par Page (comptes partagés entre plusieurs bars) — même logique que l'app
  const filterPageId = pdv.filter_page_id || pdv.fb_page_id
  const instaId = pdv.instagram_account_id || ""
  const shared = allCfg.some((p) => p.id !== pdv.id && p.ad_account_id &&
    String(p.ad_account_id).split(",").map((s: string) => s.trim()).some((id: string) => accounts.includes(id)))
  let keep = (_c: any) => true
  if (filterPageId && shared) {
    const matches = (c: any) =>
      (c.adsets?.data ?? []).some((as: any) => as.promoted_object?.page_id === filterPageId) ||
      (c.ads?.data ?? []).some((ad: any) => {
        const cr = ad.creative ?? {}
        const sid = cr.effective_object_story_id || ""
        return sid.split("_")[0] === filterPageId || cr.object_story_spec?.page_id === filterPageId || (instaId && cr.object_story_spec?.instagram_actor_id === instaId)
      })
    if (Object.values(camps).some(matches)) keep = matches   // rien ne correspond → pas de filtre (évite un tableau vide)
  } else if (filterPageId) {
    keep = (c) => !c.promoted_object?.page_id || c.promoted_object.page_id === filterPageId
  }

  // 5. Dépenses d'hier (campagne active qui ne diffuse plus)
  const yesterdaySpend = new Set<string>()
  for (const acc of accounts) {
    try {
      const y = await metaAll(`${acc}/insights?fields=campaign_id,spend&date_preset=yesterday&level=campaign&limit=200`, token)
      y.forEach((r) => { if (parseFloat(r.spend) > 0) yesterdaySpend.add(r.campaign_id) })
    } catch { /* non bloquant */ }
  }

  // 6. Lignes au format de l'app
  const rows: any[] = []
  for (const ins of insights) {
    const c = camps[ins.campaign_id]
    if (!c || !keep(c)) continue
    const date_start = c.start_time ? c.start_time.slice(0, 10) : null
    if (!date_start) continue
    const adsets = c.adsets?.data ?? []
    const ads = c.ads?.data ?? []
    const cr = ads.find((a: any) => a.creative?.thumbnail_url)?.creative ?? {}
    const { date_start: _ds, date_stop: _de, ...stats } = ins   // dates de la fenêtre Meta, remplacées par celles de la campagne
    const row: any = {
      ...stats,
      _continuous: adsets.some((as: any) => !as.end_time),
      _video: ads.some((a: any) => a.creative?.object_type === "VIDEO"),
      _thumb: cr.thumbnail_url || "",
      _link: cr.instagram_permalink_url || (cr.effective_object_story_id ? "https://www.facebook.com/" + cr.effective_object_story_id : ""),
      _platforms: [...(platMap[ins.campaign_id] ?? [])],
      _adsets: adsets.map((as: any) => ({ name: as.name, targeting: slimTargeting(as.targeting) })),
      campaign_name: c.name || ins.campaign_id,
      date_start,
      date_stop: c.stop_time ? c.stop_time.slice(0, 10) : null,
      status: c.status || "—",
      effective_status: c.effective_status || c.status || "—",
      daily_budget: c.daily_budget ? parseInt(c.daily_budget) / 100 : null,
      lifetime_budget: c.lifetime_budget ? parseInt(c.lifetime_budget) / 100 : null,
      budget_remaining: c.budget_remaining ? parseInt(c.budget_remaining) / 100 : null,
    }
    if (row.status === "ACTIVE" && row.date_stop && row.date_stop >= today && !yesterdaySpend.has(ins.campaign_id)) row.effective_status = "NOT_DELIVERING"
    rows.push(row)
  }

  // 7. Terminé = date de fin passée, ou sans date de fin et plus active (en pause / archivée)
  const isFinished = (r: any) => r.date_stop ? r.date_stop < today : r.status !== "ACTIVE"
  const finished = rows.filter(isFinished)
  const live = rows.filter((r) => !isFinished(r))
  for (let i = 0; i < finished.length; i += 200) {
    await upsert("ads_boosts", finished.slice(i, i + 200).map((r) => ({
      pdv_id: pdv.id, campaign_id: r.campaign_id, date_start: r.date_start, date_stop: r.date_stop, data: r, saved_at: new Date().toISOString(),
    })))
  }

  // 8. Curseur : tout ce qui a démarré avant synced_until a été lu. Les boosts encore en cours sont
  //    mémorisés (pending_ids) ; pending_from = début du plus ancien d'entre eux (= « point d'arrêt » de la sauvegarde)
  const partial = windowEnd < today
  const syncedUntil = partial ? addDays(windowEnd, 1) : today
  const pendingFrom = live.length ? live.map((r) => r.date_start).sort()[0] : null
  const count = await fetch(`${SB_URL}/rest/v1/ads_boosts?pdv_id=eq.${encodeURIComponent(pdv.id)}&select=campaign_id`,
    { headers: { ...sbH, Prefer: "count=exact", Range: "0-0" } }).then((r) => Number((r.headers.get("content-range") ?? "/0").split("/")[1]) || 0).catch(() => 0)
  await upsert("ads_sync", [{ pdv_id: pdv.id, covered_from: coveredFrom, synced_until: syncedUntil, pending_from: pendingFrom, pending_ids: live.map((r) => r.campaign_id), history_complete: !partial || !!state?.history_complete, last_run: new Date().toISOString(), last_error: null, stored_count: count }])
  return { pdv_id: pdv.id, since, window_end: windowEnd, partial, synced_until: syncedUntil, pending_from: pendingFrom, covered_from: coveredFrom, saved: finished.length, live, stored_count: count }
}

// Enchaîne les tranches tant que l'historique n'est pas complet et qu'il reste du temps
// (limite d'exécution d'une Edge Function : on s'arrête bien avant)
const TIME_BUDGET_MS = 60_000
async function syncUntilDone(pdv: any, cfg: any[], t0: number) {
  let r = await syncPdv(pdv, cfg), saved = r.saved
  while (r.partial && Date.now() - t0 < TIME_BUDGET_MS) { r = await syncPdv(pdv, cfg); saved += r.saved }
  return { ...r, saved }
}
async function logError(pdv: any, e: unknown) {
  const msg = e instanceof Error ? e.message : String(e)
  await upsert("ads_sync", [{ pdv_id: pdv.id, last_error: msg, last_run: new Date().toISOString() }]).catch(() => {})
  return msg
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS })
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } })
  const url = new URL(req.url)
  const t0 = Date.now()
  try {
    const cfg: any[] = await sb("etablissements?select=id,nom,ad_account_id,fb_token,fb_page_id,filter_page_id,instagram_account_id")
    const pdvId = url.searchParams.get("pdv")

    // Ouverture d'un bar dans l'app : renvoie les boosts en cours (live) ; partial=true → l'app rappelle
    if (pdvId) {
      const pdv = cfg.find((p) => p.id === pdvId)
      if (!pdv) return json({ error: "Établissement introuvable" }, 404)
      try { return json(await syncUntilDone(pdv, cfg, t0)) }
      catch (e) { return json({ error: await logError(pdv, e) }, 502) }
    }

    // Passage nocturne : d'abord les historiques incomplets, puis les plus anciennes synchros (> 20 h)
    if (url.searchParams.get("cron") === "1") {
      const batch = Math.min(Number(url.searchParams.get("batch")) || 2, 10)
      const states: any[] = await sb("ads_sync?select=pdv_id,last_run,history_complete,last_error")
      const st: Record<string, any> = Object.fromEntries(states.map((s) => [s.pdv_id, s]))
      const lastRun = (id: string) => st[id]?.last_run ? new Date(st[id].last_run).getTime() : 0
      const incomplete = (id: string) => !st[id]?.history_complete
      const due = cfg.filter((p) => p.ad_account_id && p.fb_token &&
        ((incomplete(p.id) && !st[p.id]?.last_error) || Date.now() - lastRun(p.id) > RESYNC_AFTER_MS))
      const todo = due.sort((a, b) => lastRun(a.id) - lastRun(b.id)).slice(0, batch)
      const done: any[] = []
      for (const pdv of todo) {
        if (Date.now() - t0 > TIME_BUDGET_MS) break
        try { const r = await syncUntilDone(pdv, cfg, t0); done.push({ pdv: pdv.nom, saved: r.saved, live: r.live.length, partial: r.partial }) }
        catch (e) { done.push({ pdv: pdv.nom, error: await logError(pdv, e) }) }
      }
      return json({ done, due: due.length })
    }
    return json({ error: "Paramètre attendu : ?pdv=<id> ou ?cron=1" }, 400)
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})
