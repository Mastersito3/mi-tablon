/* Mi Tablón: entiende frases en español como
   "Tengo cita con el médico el jueves a las diez y media en el centro de salud, avísame una hora antes"
   y las convierte en un post-it { kind, title, place, at, alertBefore, repeat, notes }. */
(function (root) {
  const NUM = {
    un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10,
    once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, "dieciséis": 16, dieciseis: 16, diecisiete: 17,
    dieciocho: 18, diecinueve: 19, veinte: 20, veintiuno: 21, veintiuna: 21, "veintidós": 22, veintidos: 22,
    "veintitrés": 23, veintitres: 23, veinticuatro: 24, veinticinco: 25, treinta: 30, cuarenta: 40,
    cuarenta_y_cinco: 45, cincuenta: 50, media: 30, medio: 30,
  };
  const WORDS = Object.keys(NUM).filter((k) => !k.includes("_")).sort((a, b) => b.length - a.length).join("|");
  const N = "(\\d{1,2}|" + WORDS + ")";
  const num = (s) => (/^\d+$/.test(s) ? Number(s) : NUM[s]);
  const DOW = { domingo: 0, lunes: 1, martes: 2, "miércoles": 3, miercoles: 3, jueves: 4, viernes: 5, "sábado": 6, sabado: 6 };
  const DOWS = Object.keys(DOW).join("|");
  const MONTH = { enero: 0, febrero: 1, marzo: 2, abril: 3, mayo: 4, junio: 5, julio: 6, agosto: 7, septiembre: 8, setiembre: 8, octubre: 9, noviembre: 10, diciembre: 11 };
  const MONTHS = Object.keys(MONTH).join("|");
  const B = "(?<![a-záéíóúñü])"; // inicio de palabra (\b no sirve con tildes)
  const E = "(?![a-záéíóúñü])"; // fin de palabra
  const re = (src) => new RegExp(src.replace(/\\b<|\\b>/g, (x) => (x === "\\b<" ? B : E)), "i");

  const unitMs = (u, n, word) => {
    if (/^min/.test(u)) return n * 60e3;
    if (/^hora/.test(u)) return (word === "media" || word === "medio" ? 0.5 : n) * 3600e3;
    if (/^d[ií]a/.test(u)) return n * 86400e3;
    if (/^semana/.test(u)) return n * 7 * 86400e3;
    return 0;
  };

  function parse(text, now) {
    now = now ? new Date(now) : new Date();
    const original = String(text || "").trim();
    // "o" conserva las mayúsculas originales; "s" es la misma frase en minúsculas (mismas posiciones).
    let o = " " + original.replace(/[¿?¡!"«»]/g, "").replace(/\s+/g, " ") + " ";
    let s = o.toLowerCase();
    if (s.length !== o.length) o = s;
    let lastOrig = "";
    const cut = (r) => {
      const m = s.match(r);
      if (m) {
        lastOrig = o.slice(m.index, m.index + m[0].length);
        s = s.slice(0, m.index) + " " + s.slice(m.index + m[0].length);
        o = o.slice(0, m.index) + " " + o.slice(m.index + m[0].length);
      }
      return m;
    };

    let kind = "tarea";
    if (re("\\b<(cita|m[eé]dic[oa]|dentista|doctor|doctora|consulta|revisi[oó]n|reuni[oó]n|entrevista|peluquer[ií]a|fisio|fisioterapeuta|anal[ií]tica|veterinario|oculista|psic[oó]log[oa])\\b>").test(s)) kind = "cita";
    let notes = "";
    if (re("^\\s*(ap[uú]nta(me)?|anota|toma|guarda|crea)?\\s*(una\\s+)?nota\\b>").test(s)) {
      kind = "nota";
      cut(re("^\\s*(ap[uú]nta(me)?|anota|toma|guarda|crea)?\\s*(una\\s+)?nota\\b>\\s*(que\\s+)?:?"));
      const colon = s.indexOf(":");
      if (colon > -1) { notes = o.slice(colon + 1).trim(); s = s.slice(0, colon) + " "; o = o.slice(0, colon) + " "; }
    }

    // ---- Aviso ("avísame una hora antes", "media hora antes", "el día antes", "a la hora")
    let alertBefore = null;
    let m = cut(re("[,.]?\\s*(y\\s+)?(av[ií]same|recu[eé]rda(me|melo)|av[ií]sa)\\s+(justo\\s+)?(a la hora|en el momento)\\b>"));
    if (m) alertBefore = 0;
    // Puede haber dos: «avísame un día antes y una hora antes».
    const antes = [];
    if (alertBefore === 0) antes.push(0);
    for (let k = 0; k < 2; k++) {
      m = cut(re("[,.]?\\s*(y\\s+)?((av[ií]same|recu[eé]rda(me|melo)|av[ií]sa|con|otro|otra)\\s+)?(" + N + "\\s+|el\\s+|la\\s+)?(minutos?|min|horas?|d[ií]as?)\\s+antes\\b>"));
      if (!m) break;
      const word = m[6];
      const n = word ? num(word) : 1;
      antes.push(Math.round(unitMs(m[7], n, word) / 60e3));
    }
    let alert2 = null;
    if (antes.length) { antes.sort((a, b) => a - b); alertBefore = antes[0]; alert2 = antes.length > 1 && antes[1] !== antes[0] ? antes[1] : null; }
    const saidAlert = antes.length > 0;
    cut(re("[,.]?\\s*(y\\s+)?av[ií]same\\b>"));

    // ---- Repetición
    let repeat = "";
    let repeatDow = null;
    if (cut(re("\\b<(todos los d[ií]as|cada d[ií]a|a diario|diariamente)\\b>"))) repeat = "daily";
    else if ((m = cut(re("\\b<(todos los|cada)\\s+(" + DOWS + ")\\b>")))) { repeat = "weekly"; repeatDow = DOW[m[2]]; }
    else if (cut(re("\\b<(cada semana|todas las semanas|semanalmente)\\b>"))) repeat = "weekly";
    else if (cut(re("\\b<(cada mes|todos los meses|mensualmente)\\b>"))) repeat = "monthly";

    // ---- Momento relativo ("en 20 minutos", "dentro de dos horas", "en media hora", "dentro de 3 días")
    let relMs = null, dayOffset = null;
    m = cut(re("\\b<(en|dentro de)\\s+(" + N + "\\s+)?(minutos?|min|horas?|d[ií]as?|semanas?)\\b>"));
    if (m) {
      const word = m[3];
      const n = word ? num(word) : 1;
      if (/^(d[ií]a|semana)/.test(m[4])) dayOffset = Math.round(unitMs(m[4], n, word) / 86400e3);
      else relMs = unitMs(m[4], n, word);
    }

    // ---- Parte del día
    let dayPart = null, hour = null, minute = 0;
    if ((m = cut(re("\\b<(por|de|en)\\s+la\\s+(mañana|tarde|noche)\\b>")))) dayPart = m[2];
    if ((m = cut(re("\\b<est[ae]\\s+(mañana|tarde|noche)\\b>")))) { dayPart = m[1]; dayOffset = 0; }
    if (cut(re("\\b<(a|al|sobre el|para el)\\s+mediod[ií]a\\b>"))) { hour = 12; dayPart = "mediodia"; }

    // ---- Día
    let date = null;
    if (cut(re("\\b<pasado\\s+mañana\\b>"))) dayOffset = 2;
    else if (cut(re("\\b<mañana\\b>"))) dayOffset = 1;
    else if (cut(re("\\b<hoy\\b>"))) dayOffset = 0;
    if ((m = cut(re("\\b<(el\\s+)?(d[ií]a\\s+)?(\\d{1,2}|" + WORDS + ")\\s+de\\s+(" + MONTHS + ")(\\s+de\\s+\\d{4})?\\b>")))) {
      const d = num(m[3]), mo = MONTH[m[4]];
      let y = m[5] ? Number(m[5].replace(/\D/g, "")) : now.getFullYear();
      date = new Date(y, mo, d);
      if (!m[5] && date < new Date(now.getFullYear(), now.getMonth(), now.getDate())) date = new Date(y + 1, mo, d);
    } else if ((m = cut(re("\\b<el\\s+d[ií]a\\s+(\\d{1,2})\\b>")))) {
      const d = Number(m[1]);
      date = new Date(now.getFullYear(), now.getMonth(), d);
      if (date < new Date(now.getFullYear(), now.getMonth(), now.getDate())) date = new Date(now.getFullYear(), now.getMonth() + 1, d);
    } else if ((m = cut(re("\\b<(el\\s+|este\\s+)?(pr[oó]ximo\\s+)?(" + DOWS + ")(\\s+que\\s+viene|\\s+pr[oó]ximo)?\\b>")))) {
      const want = DOW[m[3]];
      let diff = (want - now.getDay() + 7) % 7;
      if (diff === 0) diff = 7;
      dayOffset = diff;
    }
    if (repeatDow != null && dayOffset == null && !date) {
      let diff = (repeatDow - now.getDay() + 7) % 7;
      dayOffset = diff;
    }

    // ---- Hora
    const HPRE = "(a\\s+las?|sobre\\s+las?|para\\s+las?|a\\s+eso\\s+de\\s+las?|hacia\\s+las?)";
    if ((m = cut(re("\\b<" + HPRE + "\\s+(\\d{1,2})(?:[:.h](\\d{2}))?\\s*(h|horas)?\\b>")))) {
      hour = Number(m[2]); minute = m[3] ? Number(m[3]) : 0;
      const tail = cut(re("^\\s*(y|menos)\\s+(cuarto|media|" + N + ")(\\s+minutos)?\\b>"));
      if (tail) applyTail(tail);
    } else if ((m = cut(re("\\b<" + HPRE + "\\s+(" + WORDS + ")(\\s+(y|menos)\\s+(cuarto|" + WORDS + ")(\\s+minutos)?)?(\\s+en\\s+punto)?\\b>")))) {
      hour = num(m[2]);
      if (m[3]) applyTail([null, m[4], m[5]]);
    } else if ((m = cut(re("\\b<(\\d{1,2})[:h](\\d{2})\\b>")))) {
      hour = Number(m[1]); minute = Number(m[2]);
    }
    function applyTail(t) {
      const sign = t[1] === "menos" ? -1 : 1;
      const v = t[2] === "cuarto" ? 15 : t[2] === "media" ? 30 : num(t[2]) || 0;
      if (sign < 0) { hour = hour - 1; minute = 60 - v; } else minute = v;
    }
    if ((m = cut(re("\\b<(de|por)\\s+la\\s+(mañana|tarde|noche)\\b>")))) dayPart = m[2];
    if ((m = cut(re("\\b<(de\\s+la\\s+)?madrugada\\b>")))) dayPart = "madrugada";

    if (hour != null && dayPart !== "mediodia") {
      if ((dayPart === "tarde" || dayPart === "noche") && hour < 12) hour += 12;
      else if (!dayPart && hour >= 1 && hour <= 7) hour += 12; // "a las 5" suele ser por la tarde
      if (hour === 24) hour = 0;
    }
    if (hour == null && dayPart) hour = { mañana: 9, tarde: 17, noche: 21, madrugada: 6 }[dayPart];

    // ---- Calcular la fecha final
    let at = null;
    if (kind !== "nota") {
      if (relMs != null) {
        at = new Date(now.getTime() + relMs); at.setSeconds(0, 0); at = at.getTime();
      } else if (date || dayOffset != null || hour != null) {
        const d = date ? new Date(date) : new Date(now.getFullYear(), now.getMonth(), now.getDate() + (dayOffset || 0));
        d.setHours(hour != null ? hour : 9, hour != null ? minute : 0, 0, 0);
        if (!date && dayOffset == null && d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
        at = d.getTime();
      }
    }
    if (at != null && alertBefore == null) alertBefore = kind === "cita" ? 60 : 0;
    // Las citas llevan dos avisos: el día antes y el que se haya dicho (si no se dijo nada, una hora antes).
    if (at != null && kind === "cita" && alert2 == null && alertBefore < 1440 && !(saidAlert && antes.length > 1)) alert2 = 1440;
    if (at == null) { alertBefore = null; alert2 = null; repeat = ""; }

    // ---- Lugar
    let place = "";
    const PLACE_WORDS = "centro|cl[ií]nica|hospital|consulta|consultorio|ambulatorio|oficina|casa|gimnasio|gym|colegio|instituto|universidad|restaurante|bar|cafeter[ií]a|calle|plaza|avenida|paseo|ayuntamiento|banco|farmacia|supermercado|mercadona|peluquer[ií]a|trabajo|estaci[oó]n|aeropuerto|parque|tienda";
    const STOP = "(?=\\s*(,|\\.|$|\\s+(a\\s+las?|el\\s+(" + DOWS + ")|para|con|y\\s+(av|recu)|que\\s+)))";
    if ((m = cut(re("\\b<en\\s+((el|la|los|las|mi|su)\\s+)?((" + PLACE_WORDS + ")\\b>[^,.]*?)" + STOP)))) {
      const start = m[0].indexOf(m[3]);
      place = lastOrig.slice(start, start + m[3].length).trim();
    }
    place = place.replace(/\s+/g, " ");
    if (place) place = place.charAt(0).toUpperCase() + place.slice(1);

    // ---- Título: lo que queda, sin muletillas
    let t = o.replace(/\s+/g, " ").trim();
    const LEAD = re("^(oye|vale|bueno|por favor|porfa|hola)[,\\s]+");
    const ASK = re("^(tengo que|tengo|recu[eé]rda(me|melo)( que)?|ap[uú]nta(me)?( que)?|anota( que)?|pon( que)?|a[ñn]ade|crea|hay que|debo|necesito|quiero)\\b>\\s*");
    for (let i = 0; i < 4; i++) { t = t.replace(LEAD, "").replace(ASK, "").trim(); }
    t = t.replace(/^(que|de|el|la|a|y|,)\s+/i, "").replace(/[\s,.;:]+(el|la|a|de|y|para|con|que|en)?[\s,.;:]*$/i, "").replace(/\s+,/g, ",").trim();
    if (!t) t = kind === "cita" ? "Cita" : kind === "nota" ? "Nota" : original;
    t = t.charAt(0).toUpperCase() + t.slice(1);
    if (t.length > 120) { notes = notes || original; t = t.slice(0, 117) + "…"; }

    // ---- Lista con casillas: «lista de la compra: leche, pan y huevos»
    let checklist = [];
    const LIST_START = /^(lista|la lista|una lista|haz una lista|compra|comprar|la compra|hacer la compra|llevar|maleta|cosas|para)\b/i;
    let listTitle = t, listText = "";
    const colonT = t.indexOf(":");
    if (colonT > -1) { listTitle = t.slice(0, colonT).trim(); listText = t.slice(colonT + 1).trim(); }
    else if (notes) listText = notes;
    if (listText && LIST_START.test(listTitle) && /,|\sy\s/.test(listText)) {
      checklist = listText.split(/\s*,\s*|\s+y\s+/).map((x) => x.replace(/[.;]+$/, "").trim()).filter(Boolean)
        .map((x, i) => ({ id: "c" + i + Math.random().toString(36).slice(2, 7), text: x.charAt(0).toUpperCase() + x.slice(1), done: false }));
      t = listTitle.charAt(0).toUpperCase() + listTitle.slice(1);
      if (listText === notes) notes = "";
    }
    // Una lista sin fecha es solo para ir tachando: sin avisos.
    if (checklist.length && at == null) { kind = "nota"; alertBefore = null; alert2 = null; repeat = ""; }

    return { kind, title: t, place, at, alertBefore, alert2, repeat, notes, checklist };
  }

  const api = { parse };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.TablonParser = api;
})(typeof window !== "undefined" ? window : globalThis);
