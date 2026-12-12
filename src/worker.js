// src/worker.js
//
// Punto de entrada del Worker de Cloudflare. Cloudflare Workers usa un formato distinto
// al de las funciones de Netlify (acá se recibe un "request" y se responde con un "Response",
// en vez de exports.handler con event/callback).
//
// Rutas disponibles:
//   GET /lens-detect?imageUrl=<url-encodeada>   →  identifica la obra en la imagen via SerpApi/Google Lens
//   GET /tipo-detect?nombre=<nombre-encodeado>  →  identifica Manga/Manhwa/Manhua probando varias bases de datos
//   GET /portada-desde-url?url=<url-encodeada>  →  saca la portada (og:image, etc.) de la página de una obra
//   GET /buscar-portada?nombre=<nombre-encodeado> →  busca la portada por nombre en Olympus (zonaolympus.gettocaboca.com)

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Content-Type': 'application/json',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: CORS_HEADERS });
}

function normalizar(s) {
  return (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// --- Fuente 1: AniList (título romaji/inglés + verificación cruzada por escritura del nativo) ---
async function probarAniList(nombre) {
  try {
    const query = `query($s:String){Page(perPage:5){media(search:$s,type:MANGA,sort:SEARCH_MATCH){title{romaji english native}countryOfOrigin}}}`;
    const r = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ query, variables: { s: nombre } }),
    });
    const d = await r.json();
    const lista = d?.data?.Page?.media;
    if (!lista?.length) return null;

    const objetivo = normalizar(nombre);
    let mejor = lista[0], mejorScore = -1;
    for (const m of lista) {
      const candidatos = [m.title?.romaji, m.title?.english].filter(Boolean).map(normalizar);
      const score = candidatos.some(c => c === objetivo) ? 2
        : candidatos.some(c => c.includes(objetivo) || objetivo.includes(c)) ? 1 : 0;
      if (score > mejorScore) { mejorScore = score; mejor = m; }
    }
    if (mejorScore === 0) return null;

    const pais = mejor.countryOfOrigin;
    const nativo = mejor.title?.native || '';
    const tieneHangul = /[\uAC00-\uD7A3]/.test(nativo);
    const tieneKana = /[\u3040-\u30FF]/.test(nativo);
    const tieneHanzi = /[\u4E00-\u9FFF]/.test(nativo);
    let porEscritura = tieneHangul ? 'Manhwa' : tieneKana ? 'Manga' : tieneHanzi ? 'Manhua' : null;
    let porPais = pais === 'JP' ? 'Manga' : pais === 'KR' ? 'Manhwa' : (pais === 'CN' || pais === 'TW') ? 'Manhua' : null;
    const tipo = porEscritura || porPais;
    if (!tipo) return null;
    const contradiccion = porEscritura && porPais && porEscritura !== porPais;
    const confianza = (mejorScore === 2 && !contradiccion) ? 'alta' : 'media';
    return { tipo, confianza, fuente: 'AniList', obra: mejor.title?.romaji || mejor.title?.english };
  } catch (e) { return null; }
}

// --- Fuente 2: MangaDex (guarda títulos alternativos en muchos idiomas, incluido español) ---
async function probarMangaDex(nombre) {
  try {
    // limit=10: pedimos más candidatos, porque el orden de relevancia de MangaDex no siempre
    // pone primero la obra correcta cuando se busca en un idioma distinto al original.
    const r = await fetch('https://api.mangadex.org/manga?title=' + encodeURIComponent(nombre) + '&limit=10&order[relevance]=desc');
    if (!r.ok) return null;
    const d = await r.json();
    const lista = d?.data;
    if (!lista?.length) return null;

    const objetivo = normalizar(nombre);
    // Orden de prioridad de idiomas para desempatar cuando hay más de un título que coincide:
    // español latino y español van primero, como pediste.
    const ORDEN_IDIOMAS = ['es-la', 'es', 'en', 'ja-ro', 'ko-ro', 'zh-ro'];

    let mejor = null, mejorScore = -1, mejorObra = null;
    for (const m of lista) {
      const attrs = m.attributes || {};
      // "localizedTitles": el título principal (título en su idioma original, ej. {ja: "..."})
      // más TODOS los títulos alternativos (attrs.altTitles), cada uno como {idioma: texto}.
      // Acá es donde suelen vivir las traducciones hechas por la comunidad en español.
      const localizedTitles = [attrs.title, ...(attrs.altTitles || [])].filter(Boolean);
      let scoreObra = 0, obraNombre = null;
      for (const entry of localizedTitles) {
        for (const [idioma, texto] of Object.entries(entry)) {
          const t = normalizar(texto);
          if (!t) continue;
          const prioridad = ORDEN_IDIOMAS.includes(idioma) ? (ORDEN_IDIOMAS.length - ORDEN_IDIOMAS.indexOf(idioma)) : 0;
          let matchScore = t === objetivo ? 3 : (t.includes(objetivo) || objetivo.includes(t)) ? 2 : 0;
          if (matchScore === 0) continue;
          const total = matchScore * 10 + prioridad; // el match real pesa mucho más que el idioma; el idioma solo desempata
          if (total > scoreObra) { scoreObra = total; obraNombre = texto; }
        }
      }
      if (scoreObra > mejorScore) { mejorScore = scoreObra; mejor = m; mejorObra = obraNombre; }
    }

    // Si ninguna obra tuvo, en NINGÚN idioma, un título que coincida de verdad con lo buscado,
    // no arriesgamos una respuesta (mismo criterio que con AniList).
    if (!mejor || mejorScore <= 0) return null;

    const idioma = mejor.attributes?.originalLanguage;
    const tipo = idioma === 'ja' ? 'Manga' : idioma === 'ko' ? 'Manhwa' : (idioma === 'zh' || idioma === 'zh-hk') ? 'Manhua' : null;
    if (!tipo) return null;
    return { tipo, confianza: mejorScore >= 30 ? 'alta' : 'media', fuente: 'MangaDex', obra: mejorObra };
  } catch (e) { return null; }
}

// --- Fuente 3: Jikan (API no oficial de MyAnimeList) ---
async function probarJikan(nombre) {
  try {
    const r = await fetch('https://api.jikan.moe/v4/manga?q=' + encodeURIComponent(nombre) + '&limit=5');
    if (!r.ok) return null;
    const d = await r.json();
    const lista = d?.data;
    if (!lista?.length) return null;
    const objetivo = normalizar(nombre);
    let mejor = null;
    for (const m of lista) {
      const candidatos = [m.title, m.title_english].filter(Boolean).map(normalizar);
      if (candidatos.some(c => c === objetivo || c.includes(objetivo) || objetivo.includes(c))) { mejor = m; break; }
    }
    if (!mejor) mejor = lista[0];
    // Jikan expone el "type": Manga | Manhwa | Manhua | Doujinshi | ... directamente
    const tipoRaw = (mejor.type || '').toLowerCase();
    let tipo = null;
    if (tipoRaw === 'manga') tipo = 'Manga';
    else if (tipoRaw === 'manhwa') tipo = 'Manhwa';
    else if (tipoRaw === 'manhua') tipo = 'Manhua';
    if (!tipo) return null;
    return { tipo, confianza: 'media', fuente: 'Jikan (MyAnimeList)', obra: mejor.title };
  } catch (e) { return null; }
}

// --- Fuente 4: Kitsu ---
async function probarKitsu(nombre) {
  try {
    const r = await fetch('https://kitsu.io/api/edge/manga?filter[text]=' + encodeURIComponent(nombre) + '&page[limit]=5');
    if (!r.ok) return null;
    const d = await r.json();
    const mejor = d?.data?.[0];
    if (!mejor) return null;
    const subtipo = (mejor.attributes?.subtype || '').toLowerCase(); // 'manga' | 'manhwa' | 'manhua' | 'novel' | ...
    let tipo = null;
    if (subtipo === 'manga') tipo = 'Manga';
    else if (subtipo === 'manhwa') tipo = 'Manhwa';
    else if (subtipo === 'manhua') tipo = 'Manhua';
    if (!tipo) return null;
    const obra = mejor.attributes?.canonicalTitle;
    return { tipo, confianza: 'media', fuente: 'Kitsu', obra };
  } catch (e) { return null; }
}

async function handleTipoDetect(request) {
  const url = new URL(request.url);
  const nombre = url.searchParams.get('nombre');
  if (!nombre) return json({ error: 'Falta el parámetro nombre' }, 400);

  const intentos = [
    { fn: probarAniList, nombre: 'AniList' },
    { fn: probarMangaDex, nombre: 'MangaDex' },
    { fn: probarJikan, nombre: 'Jikan' },
    { fn: probarKitsu, nombre: 'Kitsu' },
  ];
  const probados = [];
  for (const intento of intentos) {
    const res = await intento.fn(nombre);
    probados.push(intento.nombre + (res ? ` → ${res.tipo}` : ' → sin resultado'));
    if (res) {
      return json({ ...res, intentos: probados });
    }
  }
  return json({ tipo: null, intentos: probados });
}

async function handleLensDetect(request, env) {
  const url = new URL(request.url);
  const imageUrl = url.searchParams.get('imageUrl');
  if (!imageUrl) {
    return json({ error: 'Falta el parámetro imageUrl' }, 400);
  }

  const apiKey = env.SERPAPI_API_KEY;
  if (!apiKey) {
    return json({ error: 'SERPAPI_API_KEY no está configurada en las variables de entorno del Worker' }, 500);
  }

  try {
    const serpUrl =
      'https://serpapi.com/search.json?engine=google_lens&url=' +
      encodeURIComponent(imageUrl) +
      '&api_key=' +
      apiKey;

    const r = await fetch(serpUrl);
    if (!r.ok) {
      return json({ error: 'SerpApi respondió con error ' + r.status }, 502);
    }
    const data = await r.json();

    const matches = data.visual_matches || [];
    if (!matches.length) {
      return json({ titulo: null });
    }

    const limpiar = (t) => {
      if (!t) return null;
      let s = t;
      s = s.split(/\s[-–—|]\s/)[0];
      // Palabras de ruido en varios idiomas ("leer" / "read" / etc, nombres de sitios genéricos)
      s = s.replace(/\b(read|manga|manhwa|manhua|online|chapter|capitulo|cap\.?|free|leer|читать)\b/gi, '');
      s = s.replace(/\s{2,}/g, ' ').trim();
      return s.length >= 2 ? s : null;
    };

    // Tomamos varios candidatos (no solo los primeros 2), porque a veces el resultado mejor
    // rankeado por Google no está en el idioma que AniList indexa (inglés/romaji), pero alguno
    // de los siguientes resultados sí. El frontend los va a probar en orden hasta que uno funcione.
    const candidatos = matches
      .slice(0, 8)
      .map(m => limpiar(m.title))
      .filter(Boolean)
      // Descartamos los que tienen muy pocas letras latinas (probablemente ruso/coreano/chino/etc,
      // que casi seguro tampoco va a matchear en AniList) — mejor priorizar los que sí tienen chance.
      .sort((a, b) => {
        const latino = (s) => (s.match(/[a-zA-Z]/g) || []).length / Math.max(s.length, 1);
        return latino(b) - latino(a);
      });
    // Sacamos duplicados manteniendo el orden
    const unicos = [...new Set(candidatos)];

    return json({ titulo: unicos[0] || null, candidatos: unicos.slice(0, 6) });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}


// --- Olympus (espejos) ---
const OLYMPUS_HOSTS = ['olympusxyz.com', 'zonaolympus.gettocaboca.com'];
function esOlympus(h) {
  return OLYMPUS_HOSTS.some(d => h === d || h.endsWith('.' + d));
}

// --- Portada desde el link de una página (capítulo o serie) ---
function urlDeSerie(url) {
  try {
    const u = new URL(url);
    const h = u.hostname;
    if (h.includes('mangacrab.org') || h.includes('mhscans.com')) {
      const m = url.match(/(https:\/\/[^/]+\/series\/[^/]+)\//);
      return m ? m[1] + '/' : url;
    }
    if (h.includes('olympusxyz.com')) {
      const m = url.match(/\/capitulo\/\d+\/([^/]+)/);
      if (m) return 'https://olympusxyz.com/series/' + m[1];
    }
    if (esOlympus(h)) {
      // Si pegaron un capítulo, volvemos a la página de la serie: /series/<slug>
      const m = url.match(/^(https?:\/\/[^/]+\/series\/[^/?#]+)/);
      if (m) return m[1];
    }
    return url;
  } catch (e) { return url; }
}

function absolutizar(u, base) {
  if (!u) return null;
  try { return new URL(u.replace(/&amp;/g, '&'), base).href; } catch (e) { return null; }
}

function extraerPortada(html, baseUrl) {
  const host = new URL(baseUrl).hostname;
  if (esOlympus(host)) {
    // Las portadas de Olympus viven en un CDN con la ruta /comics/covers/ (el dominio del CDN cambia entre espejos)
    const img = html.match(/["'](https?:\/\/[^"'\s]+\/comics\/covers\/[^"'\s]+\.(?:webp|jpg|jpeg|png))/i);
    if (img && img[1]) return img[1].replace(/\\\//g, '/');
  }
  const meta = (attr, name) =>
    html.match(new RegExp('<meta[^>]+' + attr + '=["\']' + name + '["\'][^>]+content=["\']([^"\']+)["\']', 'i')) ||
    html.match(new RegExp('<meta[^>]+content=["\']([^"\']+)["\'][^>]+' + attr + '=["\']' + name + '["\']', 'i'));
  const malo = /logo|icon|cropped|banner|favicon|avatar/i;
  for (const [a, n] of [['property', 'og:image'], ['property', 'og:image:url'], ['name', 'twitter:image'], ['property', 'twitter:image']]) {
    const m = meta(a, n);
    const u = m && absolutizar(m[1], baseUrl);
    if (u && !malo.test(u)) return u;
  }
  const ld = html.match(/"image"\s*:\s*"([^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i);
  if (ld) { const u = absolutizar(ld[1].replace(/\\\//g, '/'), baseUrl); if (u && !malo.test(u)) return u; }
  const pats = [
    /<img[^>]+class=["'][^"']*(?:wp-post-image|cover|portada|thumb|poster)[^"']*["'][^>]*(?:data-src|data-lazy-src|src)=["']([^"']+\.(?:jpg|jpeg|png|webp)[^"']*)/i,
    /<img[^>]+(?:data-src|data-lazy-src|src)=["']([^"']+\/(?:cover|thumb|covers|thumbs|uploads)[^"']+\.(?:jpg|jpeg|png|webp)[^"']*)/i,
  ];
  for (const p of pats) {
    const m = html.match(p);
    const u = m && absolutizar(m[1], baseUrl);
    if (u && !malo.test(u)) return u;
  }
  return null;
}

async function handlePortadaDesdeUrl(request) {
  const pageUrl = new URL(request.url).searchParams.get('url');
  if (!pageUrl || !/^https?:\/\//i.test(pageUrl)) return json({ error: 'URL inválida' }, 400);
  const destino = urlDeSerie(pageUrl);
  try {
    const r = await fetch(destino, {
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language': 'es-AR,es;q=0.9,en;q=0.8',
      },
    });
    if (!r.ok) return json({ error: 'La página devolvió ' + r.status }, 502);
    const html = (await r.text()).slice(0, 600000);
    const imagen = extraerPortada(html, r.url || destino);
    if (!imagen) return json({ error: 'No se encontró portada en la página' }, 404);
    return json({ imagen, url: destino });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// --- Buscar portada por NOMBRE en Olympus ---
function slugificar(s) {
  return (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

async function traerTexto(url, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || 7000);
  try {
    const r = await fetch(url, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml,*/*;q=0.8',
        'Accept-Language': 'es-AR,es;q=0.9,en;q=0.8',
      },
    });
    if (!r.ok) return null;
    return { texto: (await r.text()).slice(0, 600000), url: r.url || url };
  } catch (e) { return null; }
  finally { clearTimeout(t); }
}

// Palabras "importantes" de un texto (sin tildes, sin palabras de relleno)
function palabrasClave(txt) {
  const relleno = new Set(['de', 'la', 'el', 'los', 'las', 'en', 'un', 'una', 'y', 'a', 'del', 'con', 'por', 'para', 'que', 'se', 'su', 'mi', 'comic', 'manhwa', 'manga', 'manhua']);
  return slugificar(txt).split('-').filter(w => w.length > 1 && !relleno.has(w));
}
function similitud(a, b) {
  const A = new Set(palabrasClave(a)), B = new Set(palabrasClave(b));
  if (!A.size || !B.size) return 0;
  let comunes = 0;
  A.forEach(w => { if (B.has(w)) comunes++; });
  return comunes / Math.max(A.size, B.size);
}

// Confirma que la página realmente es la de la obra buscada (evita imágenes genéricas de páginas 404 que devuelven 200)
function paginaEsDeLaObra(html, nombre) {
  const t = (html.match(/<title[^>]*>([^<]*)/i) || [])[1] || '';
  const og = (html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) || [])[1] || '';
  return Math.max(similitud(nombre, t), similitud(nombre, og)) >= 0.6;
}

async function portadaDePagina(url, nombre, exigirTitulo) {
  const pag = await traerTexto(url, 7000);
  if (!pag) return null;
  if (exigirTitulo && !paginaEsDeLaObra(pag.texto, nombre)) return null;
  const img = extraerPortada(pag.texto, pag.url);
  return img ? { img, pagina: pag.url } : null;
}

async function buscarEnSitemap(host, nombre) {
  const raiz = await traerTexto('https://' + host + '/sitemap.xml', 7000);
  if (!raiz) return [];
  let urls = [];
  const locs = t => [...t.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map(m => m[1]);
  if (/<sitemapindex/i.test(raiz.texto)) {
    const hijos = locs(raiz.texto).slice(0, 5);
    const partes = await Promise.all(hijos.map(h => traerTexto(h, 7000)));
    partes.forEach(p => { if (p) urls.push(...locs(p.texto)); });
  } else {
    urls = locs(raiz.texto);
  }
  return urls
    .filter(u => /\/series\/[^/]+\/?$/.test(u))
    .map(u => ({ u, score: similitud(nombre, decodeURIComponent(u.split('/').filter(Boolean).pop()).replace(/-/g, ' ')) }))
    .filter(x => x.score >= 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(x => x.u);
}

async function handleBuscarPortada(request) {
  const nombre = (new URL(request.url).searchParams.get('nombre') || '').trim();
  if (!nombre) return json({ error: 'Falta el parámetro nombre' }, 400);
  const slug = slugificar(nombre);
  if (!slug) return json({ opciones: [] });

  const host = OLYMPUS_HOSTS[1];
  const prefijos = ['comic-', 'manhwa-', 'manga-', 'novela-', ''];

  // 1) Probar la dirección exacta: /series/comic-<nombre-en-slug>
  const directos = await Promise.all(
    prefijos.map(p => portadaDePagina('https://' + host + '/series/' + p + slug, nombre, true))
  );
  let hallados = directos.filter(Boolean);

  // 2) Si no, buscar en el sitemap del sitio por parecido de nombre
  if (!hallados.length) {
    try {
      const paginas = await buscarEnSitemap(host, nombre);
      const extra = await Promise.all(paginas.map(u => portadaDePagina(u, nombre, false)));
      hallados = extra.filter(Boolean);
    } catch (e) { /* seguimos sin resultados */ }
  }

  const opciones = [...new Set(hallados.map(h => h.img))].slice(0, 5);
  return json({ opciones, fuente: 'Olympus (por nombre)', paginas: hallados.map(h => h.pagina) });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response('', { status: 200, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    if (url.pathname === '/lens-detect') {
      return handleLensDetect(request, env);
    }
    if (url.pathname === '/buscar-portada') {
      return handleBuscarPortada(request);
    }
    if (url.pathname === '/portada-desde-url') {
      return handlePortadaDesdeUrl(request);
    }
    if (url.pathname === '/tipo-detect') {
      return handleTipoDetect(request);
    }

    return json({ error: 'Ruta no encontrada' }, 404);
  },
};
