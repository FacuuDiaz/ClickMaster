// Panel (vista basica): estado general, prender/frenar todo, la peticion a
// Alaris (producto, pais, frecuencia, %) y pedir un rango a mano. Usa los
// mismos endpoints que las secciones avanzadas (/admin/status,
// /admin/actions, /admin/settings, /sync), asi que todo queda auditado igual.
(function () {
  "use strict";
  const { $, el, api, errorText, showBanner, fmtNum, fmtDate, fmtAgo } = CM;

  const REFRESH_MS = 10000;
  // Campo del formulario -> clave de configuracion.
  const FIELDS = [
    { id: "home-product", key: "edr.clientProductId", kind: "text" },
    { id: "home-country", key: "edr.country", kind: "text" },
    { id: "home-window", key: "scheduler.windowMinutes", kind: "select" },
  ];
  const RUN_STATUS = { success: "ok", partial: "parcial", failed: "fallo", running: "en curso" };

  let timer = null;
  let status = null;
  let settings = new Map(); // key -> vista de /admin/settings
  let policies = []; // de /admin/policies (puede haber varias activas)
  let workerConcurrency = 4; // para el aviso de capacidad
  let busy = false;

  // ---------- Estado ----------

  function overall(s) {
    const ingest = s.scheduler.enabled;
    const visits = s.worker.enabled;
    if (ingest && visits) return "on";
    if (!ingest && !visits) return "off";
    return "mixed";
  }

  function renderStatus(s) {
    status = s;
    const state = overall(s);
    const clicking = Boolean(s.clicks.current) || s.clicks.queued > 0;
    const dot = $("home-dot");
    const title = $("home-title");
    const sub = $("home-sub");
    const btn = $("home-toggle");
    if (state === "on") {
      dot.className = "home-dot ok";
      title.textContent = "Corriendo";
      sub.textContent = clicking
        ? "Trae SMS de Alaris; las visitas automaticas esperan a que terminen unos clicks manuales."
        : s.worker.outsideHours
          ? "Trae SMS de Alaris; fuera del horario de visitas, los links esperan en la cola."
          : "Trae SMS de Alaris y visita sus links.";
      btn.textContent = "Detener";
      btn.className = "btn big danger";
    } else if (state === "off") {
      dot.className = "home-dot bad";
      title.textContent = "Detenido";
      sub.textContent = "No pide SMS nuevos ni visita links. Al iniciar retoma donde quedo, sin saltear nada.";
      btn.textContent = "Iniciar";
      btn.className = "btn big primary";
    } else {
      dot.className = "home-dot warn";
      title.textContent = "Detenido a medias";
      sub.textContent = s.scheduler.enabled
        ? "Trae SMS de Alaris pero no visita links (quedan en cola)."
        : "Visita lo que hay en cola pero no pide SMS nuevos a Alaris.";
      btn.textContent = "Iniciar todo";
      btn.className = "btn big primary";
    }
    btn.disabled = busy;

    // Sin politica activa (o con activas mal configuradas) no corre nada, este prendido o no.
    const blocked = Boolean(s.policy && s.policy.problem);
    const waiting = !s.policy || !s.policy.active || blocked;
    $("home-policy").hidden = !waiting;
    $("home-policy").textContent = blocked ? "Corregir politicas" : "Elegir politica";
    $("home-sync-btn").disabled = waiting;
    $("home-sync-btn").title = waiting ? "No hay politica activa: no se le pide nada a Alaris" : "";
    if (waiting) {
      dot.className = "home-dot warn";
      title.textContent = "En espera";
      sub.textContent = "No hay politica activa: no se piden SMS a Alaris ni se visitan links. Cuando actives una, retoma donde quedo.";
    }
    if (blocked) {
      dot.className = "home-dot bad";
      title.textContent = "Bloqueado";
      sub.textContent = `Las politicas activas estan mal configuradas, asi que no se piden SMS a Alaris ni se visitan links hasta corregirlas (retoma donde quedo). ${s.policy.problem}.`;
      $("home-sync-btn").title = "Politicas activas mal configuradas: no se le pide nada a Alaris";
    }

    const run = s.lastRun;
    const q = s.queue;
    const tick = s.scheduler.lastTick;
    const facts = [
      activesFact(s.policy),
      ["Consulta a Alaris", s.scheduler.windowMinutes ? `cada ${windowText(s.scheduler.windowMinutes)}` : "—"],
      ["Ultima consulta", run ? `${fmtAgo(run.finishedAt || run.startedAt || run.windowEnd)} · ${RUN_STATUS[run.status] || run.status}` : "todavia ninguna"],
      ["SMS en la ultima", run ? fmtNum(run.recordsReceived) : "—"],
      ["Esperando visita", q ? fmtNum(q.pending + q.retry + q.processing) : "—"],
      memoryFact(s.memory),
      crashesFact(s.restarts),
    ];
    if (tick && tick.error) facts.push(["Ultimo error", tick.error]);
    const dl = $("home-facts");
    dl.replaceChildren(
      ...facts.map(([k, v, cls, tip]) => {
        const box = el("div");
        const dd = el("dd", cls ? { class: cls } : null, v);
        if (tip) dd.title = tip;
        box.append(el("dt", null, k), dd);
        return box;
      })
    );
    $("home-updated").textContent = `Actualizado ${fmtDate(s.generatedAt)}`;
  }

  function activesFact(policy) {
    const list = (policy && policy.actives) || (policy && policy.active ? [policy.active] : []);
    if (!list.length) return ["Politicas activas", "ninguna (en espera)"];
    return [list.length === 1 ? "Politica activa" : `Politicas activas (${list.length})`, list.map((p) => p.name).join(", ")];
  }

  // Heap de Node: si llega al 100 % la app se cae y Docker la reinicia.
  const MEMORY_CLASS = { ok: "", alto: "warn", critico: "bad" };
  function memoryFact(m) {
    if (!m) return ["Memoria", "—"];
    const text = `${fmtNum(m.heapUsedMb)} MB de ${fmtNum(m.heapLimitMb)} MB (${Math.round(m.heapPct)} %)`;
    const tip = `Memoria de la app (heap de Node). Si llega al limite la app se cae y se reinicia sola.` +
      ` Proceso completo: ${fmtNum(m.rssMb)} MB` + (m.containerLimitMb ? ` de ${fmtNum(m.containerLimitMb)} MB del container.` : ".");
    return ["Memoria", text, MEMORY_CLASS[m.level] || "", tip];
  }

  function crashesFact(r) {
    if (!r) return ["Caidas (7 dias)", "—"];
    const label = `Caidas (${r.days} dias)`;
    const since = r.startedAt ? ` Prendida desde ${fmtDate(r.startedAt)}.` : "";
    const tip = `Veces que la app se cayo sin apagarse (por ejemplo, sin memoria). Arranques en el periodo: ${r.starts}.${since}`;
    if (!r.crashes) return [label, "ninguna", "", tip];
    return [label, `${r.crashes} · ultima ${fmtAgo(r.lastCrashAt)}`, "bad", tip];
  }

  function windowText(min) {
    if (min < 60) return `${min} min`;
    if (min === 60) return "1 hora";
    if (min < 1440) return `${min / 60} horas`;
    return "dia";
  }

  async function refresh() {
    clearTimeout(timer);
    try {
      const [st, cmp] = await Promise.all([api("/admin/status"), api("/dashboard/compliance", { params: { days: 1 } }).catch(() => null)]);
      renderStatus(st);
      fillToday(st, cmp);
    } catch (err) {
      if (!err.auth) showBanner(errorText(err), { error: true });
    }
    if (CM.currentView() === "inicio") timer = setTimeout(refresh, REFRESH_MS);
  }

  async function toggleAll() {
    if (!status) return;
    const stop = overall(status) === "on";
    if (stop && !confirm("¿Detener ClickMaster? Deja de pedir SMS a Alaris y de visitar links hasta que lo inicies de nuevo (sobrevive a un reinicio).")) return;
    busy = true;
    $("home-toggle").disabled = true;
    const op = stop ? "pause" : "resume";
    try {
      // Solo se toca lo que hace falta: "Iniciar todo" desde "a medias" no
      // re-audita la pieza que ya estaba prendida.
      for (const target of ["scheduler", "worker"]) {
        const enabled = status[target].enabled;
        if (stop ? enabled : !enabled) await api(`/admin/actions/${target}/${op}`, { method: "POST" });
      }
    } catch (err) {
      if (!err.auth) showBanner(errorText(err), { error: true });
    } finally {
      busy = false;
      await refresh();
      CM.refreshSideStatus();
    }
  }

  // ---------- Peticion a Alaris ----------

  function inputValue(f) {
    const node = $(f.id);
    const text = node.value.trim();
    if (f.kind === "text") return text === "" ? null : text;
    if (f.kind === "select") return Number(text);
    return text === "" ? NaN : Number(text);
  }

  function fillForm() {
    for (const f of FIELDS) {
      const s = settings.get(f.key);
      if (!s) continue;
      const node = $(f.id);
      if (f.kind === "select") {
        node.replaceChildren(...Object.entries(s.options || {}).map(([v, label]) => el("option", { value: v }, label)));
      }
      if (f.kind === "number") {
        if (s.min !== null) node.min = s.min;
        if (s.max !== null) node.max = s.max;
      }
      node.value = s.value === null || s.value === undefined ? "" : String(s.value);
    }
    markChanges();
  }

  /** Devuelve { set, errors } con solo lo que cambio respecto de lo vigente. */
  function collect() {
    const set = {};
    const errors = [];
    for (const f of FIELDS) {
      const s = settings.get(f.key);
      if (!s) continue;
      const v = inputValue(f);
      const label = $(f.id).closest(".field");
      let error = null;
      if (f.kind === "number" && (!Number.isFinite(v) || (s.min !== null && v < s.min) || (s.max !== null && v > s.max))) {
        error = `entre ${s.min ?? 0} y ${s.max ?? 100}`;
      }
      let errNode = label.querySelector(".err");
      if (error) {
        if (!errNode) label.append((errNode = el("span", { class: "err" })));
        errNode.textContent = error;
      } else if (errNode) {
        errNode.remove();
      }
      const changed = !error && JSON.stringify(v) !== JSON.stringify(s.value ?? null);
      label.classList.toggle("changed", changed);
      if (error) errors.push(`${s.label}: ${error}`);
      else if (changed) set[f.key] = v;
    }
    return { set, errors };
  }

  // ---------- Politicas activas (una por cliente o campana) y su porcentaje ----------

  const BASE_TEXT = {
    ventana: "de cada ventana",
    dia_vencido: "del dia anterior (se elige al cerrar el dia)",
    semana_anterior: "del mismo dia de la semana anterior, repartido en el dia",
    dia_anterior: "de lo que se mando ayer, hora por hora",
    semana_referencia: "de la misma hora y dia de la semana de referencia",
  };
  const isVisiting = (p) => p.rules.selection.action === "visitar";
  // La semana de referencia del grafico: la primera activa con esa base.
  const weekPolicy = () => policies.find((p) => p.enabled && isVisiting(p) && p.rules.selection.base === "semana_referencia") || null;

  function describe(p) {
    const sel = p.rules.selection;
    const m = p.rules.match;
    const who = [...m.clients, ...m.senders, ...m.domains];
    const scope = who.length ? `Toma: ${who.slice(0, 3).join(", ")}${who.length > 3 ? "…" : ""}. ` : "Toma todos los SMS con link. ";
    if (!isVisiting(p)) return `${scope}No visita los SMS que toma.`;
    return `${scope}Visita ese porcentaje ${BASE_TEXT[sel.base]}.`;
  }

  /** Una fila por politica: interruptor, nombre y porcentaje. */
  function fillPolicy() {
    const box = $("home-policies");
    if (!policies.length) {
      box.replaceChildren(el("p", { class: "muted" }, "No hay politicas. Crealas en la vista avanzada (Politicas)."));
      return;
    }
    box.replaceChildren(
      ...policies.map((p) => {
        const row = el("div", { class: "home-pol", "data-id": String(p.id) });
        const sw = el("label", { class: "switch", title: "Activa: decide que se visita de los SMS que toma" });
        const cb = el("input", { type: "checkbox", "data-pol-on": "", "aria-label": `${p.name} activa` });
        cb.checked = p.enabled;
        sw.append(cb, el("span", { class: "track" }));
        const pct = el("input", { type: "number", min: "0", max: "100", step: "0.1", "data-pol-pct": "", "aria-label": `Porcentaje de ${p.name}` });
        pct.disabled = !isVisiting(p);
        pct.value = isVisiting(p) ? String(p.rules.selection.percentage) : "";
        const name = el("div", { class: "home-pol-name" });
        name.append(el("b", null, p.name), el("span", { class: "muted" }, describe(p)));
        const shadow = p.enabled ? CM.shadowedBy(policies, p) : null;
        if (shadow) name.append(el("span", { class: "bad-text" }, `Nunca recibe SMS: "${shadow.name}" esta antes y toma todo. Cambia el orden en Politicas.`));
        // Avance de hoy (se completa en cada refresco, sin rehacer la fila).
        name.append(el("span", { class: "home-pol-today", "data-pol-today": "" }));
        const pctBox = el("label", { class: "home-pol-pct" });
        pctBox.append(pct, document.createTextNode("%"));
        row.append(sw, name, pctBox);
        return row;
      })
    );
  }

  let lastToday = null;
  /** "Hoy: 120 de 500 clicks (24 %) · 300 en cola · 85 visitas en la ultima hora" en cada fila. */
  function fillToday(st, cmp) {
    if (st && cmp) lastToday = { st, cmp };
    if (!lastToday) return;
    const today = new Map(((lastToday.cmp.days && lastToday.cmp.days[0] && lastToday.cmp.days[0].policies) || []).map((c) => [c.policyId, c]));
    const worker = new Map((lastToday.st.worker.byPolicy || []).map((w) => [w.policyId, w]));
    for (const row of $("home-policies").querySelectorAll(".home-pol")) {
      const id = Number(row.dataset.id);
      const span = row.querySelector("[data-pol-today]");
      const p = policies.find((x) => x.id === id);
      if (!span || !p) continue;
      const c = today.get(id);
      const w = worker.get(id);
      const parts = [];
      if (c) {
        if (c.state === "esperando_cierre") parts.push(`hoy: ${fmtNum(c.stats.candidates)} SMS, se eligen al cerrar el dia`);
        else parts.push(`hoy: ${fmtNum(c.stats.clickedSms)} de ${fmtNum(c.target)} clicks${c.compliance === null ? "" : ` (${Math.round(c.compliance * 100)} %)`}`);
        if (c.stats.queued) parts.push(`${fmtNum(c.stats.queued)} en cola`);
      }
      if (w && (w.lastHour || w.current)) parts.push(`${fmtNum(w.lastHour)} visitas en la ultima hora${w.current ? ` · visitando ${w.current}` : ""}`);
      if (!parts.length && p.enabled) parts.push("hoy: todavia sin SMS");
      span.textContent = parts.length ? parts.join(" · ") : "";
      const behind = c && c.projection && !c.projection.onTrack;
      span.classList.toggle("warn", Boolean(behind));
      span.title = behind ? "Con el ritmo de la ultima hora el worker no llega a visitar la cola antes del cierre" : "";
    }
  }

  /** Cambios respecto de lo vigente y errores de los porcentajes. */
  function policyState() {
    const changes = [];
    const errors = [];
    for (const row of $("home-policies").querySelectorAll(".home-pol")) {
      const p = policies.find((x) => String(x.id) === row.dataset.id);
      if (!p) continue;
      const enabled = row.querySelector("[data-pol-on]").checked;
      const input = row.querySelector("[data-pol-pct]");
      let pct = null;
      let error = null;
      if (isVisiting(p)) {
        const text = input.value.trim();
        pct = text === "" ? NaN : Number(text);
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) error = `${p.name}: porcentaje entre 0 y 100`;
      }
      const toggled = enabled !== p.enabled;
      const pctChanged = !error && pct !== null && pct !== p.rules.selection.percentage;
      row.classList.toggle("changed", toggled || pctChanged);
      input.classList.toggle("bad", Boolean(error));
      if (error) errors.push(error);
      else if (toggled || pctChanged) changes.push({ policy: p, enabled, pct, toggled, pctChanged });
    }
    return { changes, errors };
  }

  /**
   * Aplica los cambios de politicas de a uno, con el mismo aviso que en
   * Politicas (apagar no pregunta). Devuelve cuantos aplico, o null si se
   * cancelo antes de aplicar alguno.
   */
  async function savePolicy(state) {
    // Antes de tocar nada: como quedarian las politicas. Si no se pueden usar
    // se bloquea (modal con el arreglo, si hay); si pasan la capacidad, confirmar.
    const byId = new Map(state.changes.map((c) => [c.policy.id, c]));
    const next = policies.map((p) => {
      const c = byId.get(p.id);
      if (!c) return p;
      return { ...p, enabled: c.enabled, rules: { ...p.rules, selection: { ...p.rules.selection, ...(c.pctChanged ? { percentage: c.pct } : {}) } } };
    });
    const guard = await CM.guardActiveSet(next, { concurrency: workerConcurrency, verb: "Guardar" });
    if (!guard.ok) return null;
    let order = guard.order;
    let applied = 0;
    // Primero los que se apagan: prender uno antes de apagar el que lo tapa seria invalido.
    const changes = [...state.changes].sort((a, b) => Number(a.enabled) - Number(b.enabled));
    for (const { policy: p, enabled, pct, toggled, pctChanged } of changes) {
      const rules = { ...p.rules, selection: { ...p.rules.selection, ...(pctChanged ? { percentage: pct } : {}) } };
      if (!enabled) {
        if (pctChanged) await api(`/admin/policies/${p.id}`, { method: "PUT", body: { name: p.name, enabled: false, rules, repeatMode: "igual" } });
        else await api(`/admin/policies/${p.id}/enabled`, { method: "POST", body: { enabled: false, repeatMode: "igual" } });
        applied++;
        continue;
      }
      const verb = toggled ? `Activar "${p.name}"` : `Cambiar el porcentaje de "${p.name}"`;
      const repeatMode = await CM.confirmPolicyChange(toggled ? null : p, { ...p, rules }, verb);
      if (!repeatMode) return applied ? applied : null; // cancelado
      if (order) {
        // El arreglo del orden elegido en el modal, justo antes de prender.
        await api("/admin/policies/reorder", { method: "POST", body: { ids: order } });
        order = null;
      }
      if (pctChanged) await api(`/admin/policies/${p.id}`, { method: "PUT", body: { name: p.name, enabled: true, rules, repeatMode } });
      else await api(`/admin/policies/${p.id}/enabled`, { method: "POST", body: { enabled: true, repeatMode } });
      applied++;
    }
    return applied;
  }

  function markChanges() {
    const { set, errors } = collect();
    const pol = policyState();
    errors.push(...pol.errors);
    const n = Object.keys(set).length + pol.changes.length;
    $("home-save").disabled = n === 0 || errors.length > 0;
    $("home-undo").disabled = n === 0 && errors.length === 0;
    $("home-form-result").textContent = errors.length ? "" : n ? `${n} cambio${n === 1 ? "" : "s"} sin guardar` : "";
    $("home-form-result").className = "result";
  }

  async function loadSettings() {
    try {
      const [data, pol] = await Promise.all([api("/admin/settings"), api("/admin/policies")]);
      settings = new Map(data.settings.map((s) => [s.key, s]));
      policies = pol.policies;
      workerConcurrency = pol.workerConcurrency || workerConcurrency;
      fillPolicy();
      fillToday();
      fillForm();
      CM.homeWeek.load(weekPolicy());
    } catch (err) {
      if (!err.auth) showBanner(errorText(err), { error: true });
    }
  }

  async function save(e) {
    e.preventDefault();
    const { set, errors } = collect();
    const pol = policyState();
    if (errors.length || pol.errors.length) return;
    if (Object.keys(set).length === 0 && pol.changes.length === 0) return;
    $("home-save").disabled = true;
    try {
      // Primero la politica (puede cancelarse en el aviso); despues la peticion.
      let policyResult;
      try {
        policyResult = await savePolicy(pol);
      } catch (err) {
        if (!CM.isActiveSetError(err)) throw err;
        await CM.showActiveSetError(err);
        await loadSettings();
        $("home-save").disabled = false;
        return;
      }
      if (policyResult === null) {
        $("home-save").disabled = false;
        return;
      }
      if (Object.keys(set).length) await api("/admin/settings", { method: "PUT", body: { set } });
      await loadSettings();
      CM.refreshSideStatus();
      $("home-form-result").textContent = policyResult ? "Guardado. El cambio de politica se aplica sobre el contenido de hoy." : "Guardado y aplicado";
      $("home-form-result").className = "result";
      refresh();
    } catch (err) {
      $("home-form-result").textContent = errorText(err);
      $("home-form-result").className = "result bad";
      $("home-save").disabled = false;
    }
  }

  // ---------- Pedir un rango ----------

  function toLocalInput(d) {
    const off = d.getTimezoneOffset() * 60000;
    return new Date(d.getTime() - off).toISOString().slice(0, 16);
  }

  function presetRange(minutes) {
    const end = new Date(Math.floor(Date.now() / 60000) * 60000);
    $("home-sync-start").value = toLocalInput(new Date(end.getTime() - minutes * 60000));
    $("home-sync-end").value = toLocalInput(end);
  }

  function syncResult(text, bad) {
    $("home-sync-result").textContent = text;
    $("home-sync-result").className = `result${bad ? " bad" : ""}`;
  }

  async function sync(e) {
    e.preventDefault();
    const start = new Date($("home-sync-start").value);
    const end = new Date($("home-sync-end").value);
    if (!(end > start)) return syncResult("El fin tiene que ser posterior al inicio", true);
    $("home-sync-btn").disabled = true;
    syncResult("Pidiendo a Alaris (puede tardar unos minutos)…");
    try {
      const run = await api("/sync", { method: "POST", body: { start: start.toISOString(), end: end.toISOString() } });
      syncResult(`Listo: ${fmtNum(run.recordsReceived)} SMS recibidos, ${fmtNum(run.smsNew)} nuevos, ${fmtNum(run.jobsCreated)} para visitar.`);
    } catch (err) {
      const run = err.data && err.data.runId ? err.data : null;
      syncResult(run ? `Fallo: ${run.error}` : errorText(err), true);
    } finally {
      $("home-sync-btn").disabled = false;
      refresh();
    }
  }

  // ---------- Eventos ----------

  $("home-toggle").addEventListener("click", toggleAll);
  $("home-form").addEventListener("input", markChanges);
  $("home-form").addEventListener("change", markChanges);
  $("home-form").addEventListener("submit", save);
  $("home-undo").addEventListener("click", () => {
    fillPolicy();
    fillForm();
  });
  $("home-sync").addEventListener("submit", sync);
  for (const b of document.querySelectorAll("[data-home-range]")) {
    b.addEventListener("click", () => presetRange(Number(b.dataset.homeRange)));
  }
  // En espera: las politicas se prenden en el mismo Panel.
  $("home-policy").addEventListener("click", () => {
    $("home-policies").scrollIntoView({ block: "center" });
    const first = $("home-policies").querySelector("[data-pol-on]");
    if (first) first.focus();
  });
  $("home-advanced").addEventListener("click", (e) => {
    e.preventDefault();
    CM.setUiMode("avanzada");
    CM.go("operacion", "estado");
  });

  CM.onEnter("inicio", () => {
    if (!$("home-sync-start").value) presetRange(30);
    refresh();
    loadSettings();
  });
  CM.onLeave("inicio", () => clearTimeout(timer));
})();
