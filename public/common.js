// Utilidades compartidas por las secciones, sidebar y navegacion por hash
// (#seccion/pestana). Sin dependencias.
(function () {
  "use strict";

  // Secciones, sus pestanas y su grupo en el sidebar. Cada pestana con panel
  // tiene un [data-panel="seccion/pestana"] en index.html.
  const ICONS = {
    inicio: '<path d="M3 11 12 4l9 7"/><path d="M5 10v10h14V10"/><path d="M10 20v-6h4v6"/>',
    guia: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14"/><path d="M12 17h.01"/>',
    reportes: '<path d="M4 20V10"/><path d="M10 20V4"/><path d="M16 20v-7"/><path d="M22 20H2"/>',
    operacion: '<path d="M12 3v3"/><path d="M12 18v3"/><path d="m4.9 4.9 2.1 2.1"/><path d="m17 17 2.1 2.1"/><path d="M3 12h3"/><path d="M18 12h3"/><circle cx="12" cy="12" r="4"/>',
    politicas: '<path d="M4 6h16"/><path d="M7 12h10"/><path d="M10 18h4"/>',
    capturas: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18"/><path d="M8 15h3"/>',
    configuracion: '<path d="M4 7h10"/><path d="M18 7h2"/><circle cx="16" cy="7" r="2"/><path d="M4 17h2"/><path d="M10 17h10"/><circle cx="8" cy="17" r="2"/>',
    entorno: '<rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
    historial: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  };
  // basic: true = aparece tambien en la vista basica. La basica es solo una
  // simplificacion de la interfaz, NO un control de acceso: cualquiera puede
  // pasar a la avanzada (el acceso lo sigue cuidando ADMIN_TOKEN).
  const NAV = [
    { group: "Inicio", items: [
      { id: "inicio", label: "Panel", basic: true, tabs: [["panel", "Panel"]] },
    ] },
    { group: "Empezar", items: [
      { id: "guia", label: "Como funciona", tabs: [["flujo", "Flujo general"], ["estados", "Estados y resultados"], ["pasos", "Primeros pasos"]] },
    ] },
    { group: "Monitoreo", items: [
      { id: "reportes", label: "Reportes", basic: true, tabs: [["resumen", "Resumen"], ["graficos", "Graficos"], ["registros", "Registros"], ["cumplimiento", "Cumplimiento"]] },
      { id: "operacion", label: "Operacion", tabs: [["estado", "Estado"], ["ventana", "Ingesta manual"], ["clicks", "Clicks manuales"]] },
    ] },
    { group: "Reglas", items: [
      // El editor no tiene pestana: se abre solo con "Nueva politica" o "Editar".
      { id: "politicas", label: "Politicas", tabs: [["lista", "Lista"], ["ayuda", "Como funcionan"], ["editor", "Editor", { hidden: true }]] },
      { id: "capturas", label: "Capturas", tabs: [["guardadas", "Guardadas"], ["pedir", "Pedir un rango"], ["ayuda", "Como funcionan"]] },
    ] },
    { group: "Sistema", items: [
      { id: "configuracion", label: "Configuracion", tabs: [["edr", "Fuente Alaris"], ["alarisRest", "Alaris REST"], ["scheduler", "Ingesta automatica"], ["worker", "Worker y Chromium"], ["horario", "Horario de visitas"], ["checker", "Verificacion"], ["clicker", "Clicks manuales"], ["capture", "Capturas"]] },
      { id: "entorno", label: "Entorno (.env)", tabs: [["variables", "Solo en .env"], ["pisadas", "Pisadas desde la web"], ["como", "Como cambiarlas"]] },
      { id: "historial", label: "Historial", tabs: [["todo", "Todo"], ["setting", "Configuracion"], ["policy", "Politicas"], ["action", "Acciones"], ["capture", "Capturas"]] },
    ] },
  ];
  const VIEWS = new Map(NAV.flatMap((g) => g.items).map((v) => [v.id, v]));
  // Pestanas que se muestran (las ocultas solo se abren desde el codigo con CM.go).
  const shownTabs = (v) => v.tabs.filter((t) => !(t[2] && t[2].hidden));

  const $ = (id) => document.getElementById(id);

  function el(tag, attrs, text) {
    const node = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? "" : v);
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function storageGet(store, key) {
    try {
      return window[store].getItem(key) || "";
    } catch {
      return "";
    }
  }
  function storageSet(store, key, value) {
    try {
      window[store].setItem(key, value);
    } catch {
      // Sin storage (modo privado): solo no se recuerda.
    }
  }

  const token = () => storageGet("sessionStorage", "cm_token");
  const actor = () => $("actor").value.trim();

  function showBanner(message, opts = {}) {
    $("banner-text").textContent = message;
    $("banner").className = `banner show${opts.error ? " error" : ""}`;
    $("token-form").className = `token-form${opts.auth ? " show" : ""}`;
  }
  function hideBanner() {
    $("banner").className = "banner";
  }

  /**
   * fetch con token y X-Actor. Devuelve el JSON; si falla tira un Error con
   * .status, .details (validaciones) y .auth (falta el token).
   */
  async function api(path, opts = {}) {
    const headers = {};
    const t = token();
    if (t) headers.Authorization = `Bearer ${t}`;
    const a = actor();
    if (a) headers["X-Actor"] = encodeURIComponent(a);
    let body;
    if (opts.body !== undefined) {
      if (typeof opts.body === "string") {
        headers["Content-Type"] = "text/plain";
        body = opts.body;
      } else {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(opts.body);
      }
    }
    const qs = opts.params ? `?${new URLSearchParams(opts.params).toString()}` : "";
    const res = await fetch(`${path}${qs}`, { method: opts.method || "GET", headers, body });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      showBanner("Hace falta el token de administrador", { auth: true, error: true });
      const err = new Error("Hace falta el token de administrador");
      err.auth = true;
      err.status = 401;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(data.error || `Error ${res.status}`);
      err.status = res.status;
      err.details = data.details || null;
      err.data = data;
      throw err;
    }
    return data;
  }

  function errorText(err) {
    return err.details && err.details.length ? `${err.message}: ${err.details.join(" · ")}` : err.message;
  }

  // ---------- Formato ----------

  const nf = new Intl.NumberFormat("es-AR");
  const dtFull = new Intl.DateTimeFormat("es-AR", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const fmtNum = (n) => (n === null || n === undefined ? "—" : nf.format(n));
  const fmtDate = (v) => (v ? dtFull.format(new Date(v)) : "—");
  function fmtValue(v) {
    if (v === null || v === undefined || v === "") return "(vacio)";
    if (typeof v === "boolean") return v ? "si" : "no";
    if (typeof v === "object") return JSON.stringify(v);
    return String(v);
  }
  function fmtAgo(v) {
    if (!v) return "—";
    const s = Math.round((Date.now() - new Date(v).getTime()) / 1000);
    if (s < 60) return `hace ${Math.max(0, s)} s`;
    if (s < 3600) return `hace ${Math.round(s / 60)} min`;
    if (s < 86400) return `hace ${(s / 3600).toFixed(1)} h`;
    return fmtDate(v);
  }

  function kv(target, pairs) {
    target.replaceChildren();
    for (const [k, v] of pairs) {
      const dd = el("dd");
      if (v instanceof Node) dd.append(v);
      else dd.textContent = v === null || v === undefined ? "—" : String(v);
      target.append(el("dt", null, k), dd);
    }
  }

  function table(target, columns, rows, emptyText) {
    target.replaceChildren();
    if (rows.length === 0) {
      target.appendChild(el("div", { class: "empty" }, emptyText || "Sin datos"));
      return;
    }
    const t = el("table");
    const head = el("tr");
    for (const c of columns) head.appendChild(el("th", c.num ? { style: "text-align:right" } : null, c.label));
    t.appendChild(el("thead")).appendChild(head);
    const tbody = t.appendChild(el("tbody"));
    for (const r of rows) {
      const tr = el("tr");
      for (const c of columns) {
        const td = el("td", { class: c.cls || (c.num ? "num" : "") });
        const v = c.render(r);
        if (v instanceof Node) td.appendChild(v);
        else td.textContent = v === null || v === undefined ? "—" : String(v);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    target.appendChild(t);
  }

  /** Pestanas internas (ej. detalle de una captura). Devuelve { select }. */
  function subtabs(container, tabs, onSelect) {
    const bar = el("div", { class: "subtabs", role: "tablist" });
    const buttons = tabs.map(([id, label]) => {
      const b = el("button", { type: "button", role: "tab", "aria-selected": "false" }, label);
      b.addEventListener("click", () => select(id));
      bar.append(b);
      return [id, b];
    });
    function select(id) {
      for (const [bid, b] of buttons) b.setAttribute("aria-selected", String(bid === id));
      onSelect(id);
    }
    container.append(bar);
    return { select };
  }

  // ---------- Sidebar y pestanas ----------

  function icon(id) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.innerHTML = ICONS[id] || "";
    return svg;
  }

  // ---------- Vista basica / avanzada ----------

  let uiMode = storageGet("localStorage", "cm_ui_mode") === "avanzada" ? "avanzada" : "basica";
  const visible = (v) => uiMode === "avanzada" || v.basic === true;

  function setUiMode(mode) {
    uiMode = mode === "avanzada" ? "avanzada" : "basica";
    storageSet("localStorage", "cm_ui_mode", uiMode);
    document.body.dataset.ui = uiMode;
    for (const b of $("ui-mode").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.ui === uiMode));
    buildSidebar();
    // Si la seccion abierta no existe en este modo, route() lleva al panel.
    if (current) route();
  }

  function buildSidebar() {
    const nav = $("side-nav");
    nav.replaceChildren();
    for (const g of NAV) {
      const items = g.items.filter(visible);
      if (items.length === 0) continue;
      // En la basica hay pocas secciones: los titulos de grupo sobran.
      if (uiMode === "avanzada") nav.append(el("div", { class: "side-group" }, g.group));
      const ul = el("ul");
      for (const v of items) {
        const li = el("li", { class: "side-item", "data-side": v.id });
        const a = el("a", { href: `#${v.id}/${v.tabs[0][0]}` });
        const tabs = shownTabs(v);
        a.append(icon(v.id), document.createTextNode(v.label));
        li.append(a);
        if (tabs.length < 2) {
          ul.append(li);
          continue;
        }
        const sub = el("ul", { class: "side-sub" });
        for (const [tab, label] of tabs) {
          const item = el("li");
          item.append(el("a", { href: `#${v.id}/${tab}`, "data-side-tab": `${v.id}/${tab}` }, label));
          sub.append(item);
        }
        li.append(sub);
        ul.append(li);
      }
      nav.append(ul);
    }
    if (current) markActive();
  }

  function buildTabs() {
    for (const bar of document.querySelectorAll(".vtabs[data-tabs]")) {
      const v = VIEWS.get(bar.dataset.tabs);
      bar.setAttribute("role", "tablist");
      for (const [tab, label] of shownTabs(v)) {
        bar.append(el("a", { href: `#${v.id}/${tab}`, role: "tab", "aria-selected": "false", "data-tab-link": `${v.id}/${tab}` }, label));
      }
    }
  }

  // ---------- Navegacion ----------

  const enterHandlers = {};
  const leaveHandlers = {};
  const tabHandlers = {};
  let current = null;
  let currentTab = null;

  function onEnter(view, fn) {
    (enterHandlers[view] = enterHandlers[view] || []).push(fn);
  }
  function onLeave(view, fn) {
    (leaveHandlers[view] = leaveHandlers[view] || []).push(fn);
  }
  /** Se llama en cada cambio de pestana de la seccion (incluida la primera). */
  function onTab(view, fn) {
    (tabHandlers[view] = tabHandlers[view] || []).push(fn);
  }

  function parseHash() {
    const [view, tab] = location.hash.replace(/^#/, "").split("/");
    return { view, tab };
  }

  function route() {
    let { view, tab } = parseHash();
    if (!VIEWS.has(view) || !visible(VIEWS.get(view))) {
      // Basica: siempre el panel. Avanzada: la primera vez la guia, despues el panel.
      if (uiMode === "basica" || storageGet("localStorage", "cm_seen_guide")) view = "inicio";
      else view = "guia";
      if (uiMode === "avanzada") storageSet("localStorage", "cm_seen_guide", "1");
      tab = null;
      history.replaceState(null, "", `#${view}`);
    }
    const def = VIEWS.get(view);
    if (!def.tabs.some(([t]) => t === tab)) tab = def.tabs[0][0];

    const previous = current;
    const viewChanged = view !== current;
    const tabChanged = viewChanged || tab !== currentTab;
    current = view;
    currentTab = tab;

    document.body.dataset.view = view;
    document.body.classList.remove("menu-open");
    for (const node of document.querySelectorAll("[data-view]")) node.hidden = node.dataset.view !== view;
    for (const node of document.querySelectorAll("[data-panel]")) {
      if (node.dataset.panel.startsWith(`${view}/`)) node.hidden = node.dataset.panel !== `${view}/${tab}`;
    }
    markActive();
    const tabLabel = def.tabs.find(([t]) => t === tab)[1];
    $("topbar-section").textContent = shownTabs(def).length > 1 ? `· ${def.label} · ${tabLabel}` : `· ${def.label}`;
    document.title = `${def.label} · ClickMaster`;

    if (viewChanged) {
      hideBanner();
      window.scrollTo(0, 0);
      if (previous) for (const fn of leaveHandlers[previous] || []) fn();
      for (const fn of enterHandlers[view] || []) fn();
    }
    if (tabChanged) for (const fn of tabHandlers[view] || []) fn(tab);
  }

  function markActive() {
    for (const a of document.querySelectorAll("[data-tab-link]")) a.setAttribute("aria-selected", String(a.dataset.tabLink === `${current}/${currentTab}`));
    for (const li of document.querySelectorAll("[data-side]")) li.classList.toggle("active", li.dataset.side === current);
    for (const a of document.querySelectorAll("[data-side-tab]")) {
      if (a.dataset.sideTab === `${current}/${currentTab}`) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    }
  }

  function go(view, tab) {
    const hash = `#${view}/${tab}`;
    if (location.hash === hash) route();
    else location.hash = hash;
  }

  function refreshCurrent() {
    for (const fn of enterHandlers[current] || []) fn();
    for (const fn of tabHandlers[current] || []) fn(currentTab);
  }

  /** Marca (punto) en una pestana: ej. configuracion con cambios sin guardar. */
  function setTabDot(view, tab, on) {
    const a = document.querySelector(`[data-tab-link="${view}/${tab}"]`);
    if (!a) return;
    const dot = a.querySelector(".dot");
    if (on && !dot) a.append(el("span", { class: "dot", "aria-label": "con cambios" }));
    if (!on && dot) dot.remove();
  }

  // ---------- Estado en el sidebar ----------

  async function refreshSideStatus() {
    const box = $("side-status");
    try {
      const s = await api("/admin/status");
      const pill = (ok, text) => el("span", { class: `pill ${ok ? "ok" : "bad"}` }, text);
      const worker = s.worker;
      const clicking = Boolean(s.clicks.current) || s.clicks.queued > 0;
      if (s.policy && s.policy.problem) {
        box.replaceChildren(
          el("span", { class: "pill bad" }, "Bloqueado: politicas mal configuradas"),
          el("span", null, s.queue ? `Cola: ${fmtNum(s.queue.pending + s.queue.retry)} pendientes` : "")
        );
        return;
      }
      if (!s.policy || !s.policy.active) {
        // Sin politica activa no corre nada: un solo aviso claro.
        box.replaceChildren(
          el("span", { class: "pill warn" }, "En espera: sin politica activa"),
          el("span", null, s.queue ? `Cola: ${fmtNum(s.queue.pending + s.queue.retry)} pendientes` : "")
        );
        return;
      }
      const actives = s.policy.actives || [s.policy.active];
      box.replaceChildren(
        el("span", null, actives.length === 1 ? `Politica: ${actives[0].name}` : `Politicas: ${actives.map((p) => p.name).join(", ")}`),
        pill(s.scheduler.enabled && s.scheduler.running, s.scheduler.enabled ? "Ingesta activa" : "Ingesta pausada"),
        pill(
          worker.enabled && worker.running && !worker.paused && !worker.outsideHours,
          !worker.enabled ? "Worker pausado" : clicking ? "Worker en pausa (clicks)" : worker.outsideHours ? "Worker fuera de horario" : "Worker activo"
        ),
        el("span", null, s.queue ? `Cola: ${fmtNum(s.queue.pending + s.queue.retry)} pendientes` : "")
      );
    } catch {
      box.replaceChildren();
    }
  }

  // ---------- Arranque ----------

  document.body.dataset.ui = uiMode;
  for (const b of $("ui-mode").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.ui === uiMode));
  $("ui-mode").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-ui]");
    if (b && b.dataset.ui !== uiMode) setUiMode(b.dataset.ui);
  });
  buildSidebar();
  buildTabs();

  // El nombre se recuerda en este navegador: es solo para el historial.
  $("actor").value = storageGet("localStorage", "cm_actor");
  $("actor").addEventListener("change", () => storageSet("localStorage", "cm_actor", actor()));

  // El token tambien lo usa la seccion actual (dashboard.js maneja el de reportes).
  $("token-form").addEventListener("submit", (e) => {
    e.preventDefault();
    storageSet("sessionStorage", "cm_token", $("token").value.trim());
    hideBanner();
    if (current !== "reportes") refreshCurrent();
    refreshSideStatus();
  });

  $("menu-btn").addEventListener("click", () => document.body.classList.toggle("menu-open"));
  $("scrim").addEventListener("click", () => document.body.classList.remove("menu-open"));
  window.addEventListener("hashchange", route);

  // ---------- Politicas activas: lo mismo que valida el servidor (src/policies/activeSet.ts) ----------
  const TEXT_KEYS = ["clients", "senders", "countries", "networks", "mccmnc", "vendors"];
  const norm = (v) => String(v).trim().toLowerCase();
  const normDomain = (v) => norm(v).replace(/^www\./, "");
  function domainCovers(outer, inner) {
    const o = normDomain(outer);
    const i = normDomain(inner);
    if (o === i) return true;
    if (!o.startsWith("*.")) return false;
    const base = o.slice(2);
    const ib = i.startsWith("*.") ? i.slice(2) : i;
    return ib === base || ib.endsWith(`.${base}`);
  }
  /** `first` toma todos los SMS que tomaria `second`. */
  function covers(first, second) {
    const a = first.rules.match || {};
    const b = second.rules.match || {};
    const list = (m, k) => m[k] || [];
    const textOk = TEXT_KEYS.every((k) => {
      if (!list(a, k).length) return true;
      const theirs = new Set(list(a, k).map(norm));
      return list(b, k).length > 0 && list(b, k).every((v) => theirs.has(norm(v)));
    });
    if (!textOk) return false;
    if (!list(a, "domains").length) return true;
    return list(b, "domains").length > 0 && list(b, "domains").every((d) => list(a, "domains").some((o) => domainCovers(o, d)));
  }
  const BASE_NAMES = { dia_vencido: "dia vencido", semana_anterior: "semana anterior" };
  /**
   * Problema de las activas de `list` (ordenada por prioridad), o null:
   * { kind: "descarte" | "tapada", message, policy?, by? }.
   */
  function activeSetProblem(list) {
    const active = list.filter((p) => p.enabled);
    const visiting = active.filter((p) => p.rules.selection.action === "visitar");
    const discard = visiting.find((p) => p.rules.selection.base === "semana_referencia");
    const bad = discard ? visiting.filter((p) => BASE_NAMES[p.rules.selection.base]) : [];
    if (discard && bad.length) {
      const names = bad.map((p) => `"${p.name}" (${BASE_NAMES[p.rules.selection.base]})`).join(", ");
      return {
        kind: "descarte",
        message: `${names} no puede estar activa junto con "${discard.name}" (semana de referencia). Con semana de referencia solo se guardan los SMS elegidos, y esa base necesita todos los SMS guardados: elegiria sobre casi nada. Apaga una de las dos.`,
      };
    }
    for (let i = 0; i < active.length; i++) {
      const by = active.slice(0, i).find((q) => covers(q, active[i]));
      if (by) {
        return {
          kind: "tapada",
          policy: active[i],
          by,
          message: `"${active[i].name}" nunca recibiria SMS: "${by.name}" esta antes en el orden y toma todos los que tomaria ella. Activarla asi no haria nada.`,
        };
      }
    }
    return null;
  }
  /** Activa que tapa a `p` en `list` (nunca recibe SMS), o null. */
  function shadowedBy(list, p) {
    const active = list.filter((x) => x.enabled);
    const i = active.findIndex((x) => x.id === p.id);
    if (i < 0) return null;
    return active.slice(0, i).find((q) => covers(q, p)) || null;
  }
  /** `list` con `p` movida justo antes de `before`. */
  function moveBefore(list, p, before) {
    const out = list.filter((x) => x.id !== p.id);
    out.splice(out.findIndex((x) => x.id === before.id), 0, p);
    return out;
  }

  /**
   * Modal generico. buttons: [{ label, value, cls }]. Devuelve el value del
   * boton elegido (null si se cierra con Escape).
   */
  function modal({ title, message, details = [], buttons, tone = "bad" }) {
    const dialog = $("cm-modal");
    $("cm-modal-title").textContent = title;
    const box = $("cm-modal-box");
    box.className = `info ${tone}`;
    box.replaceChildren(el("p", null, message));
    if (details.length) {
      const ul = el("ul");
      for (const d of details) ul.append(el("li", null, d));
      box.append(ul);
    }
    const actions = $("cm-modal-actions");
    return new Promise((resolve) => {
      const done = (value) => {
        dialog.removeEventListener("cancel", onCancel);
        dialog.close();
        resolve(value);
      };
      const onCancel = (e) => {
        e.preventDefault();
        done(null);
      };
      actions.replaceChildren(
        ...buttons.map((b) => {
          const btn = el("button", { class: `btn ${b.cls || ""}`, type: "button" }, b.label);
          btn.addEventListener("click", () => done(b.value));
          return btn;
        })
      );
      dialog.addEventListener("cancel", onCancel);
      dialog.showModal();
      const primary = actions.querySelector(".primary") || actions.lastElementChild;
      if (primary) primary.focus();
    });
  }

  const VISITS_PER_SESSION_HOUR = 1800;
  /**
   * Antes de aplicar un cambio de politicas. `next` = como quedaria la lista
   * (por prioridad). Si no se puede usar, modal de bloqueo (con el arreglo,
   * si hay uno); si las activas pasan la capacidad del worker, pide confirmar.
   * Devuelve { ok, order }: order = ids a guardar ANTES del cambio (el arreglo
   * elegido), o null.
   */
  async function guardActiveSet(next, { concurrency = 4, verb = "Este cambio" } = {}) {
    const problem = activeSetProblem(next);
    if (problem) {
      let fixed = null;
      if (problem.kind === "tapada") {
        const candidate = moveBefore(next, problem.policy, problem.by);
        if (!activeSetProblem(candidate)) fixed = candidate;
      }
      const details = problem.kind === "tapada"
        ? [
            `Cada SMS va a la primera activa que lo toma, en el orden de Politicas.`,
            fixed
              ? `Arreglo: poner "${problem.policy.name}" antes de "${problem.by.name}". Asi "${problem.policy.name}" toma lo suyo y "${problem.by.name}" el resto.`
              : `Las dos toman los mismos SMS: acota la coincidencia de una (clientes, senders, dominios) o apaga la otra.`,
          ]
        : [];
      const choice = await modal({
        title: `${verb}: no se puede aplicar`,
        message: problem.message,
        details,
        buttons: [
          { label: "Cancelar", value: null },
          ...(fixed ? [{ label: `Poner "${problem.policy.name}" primero y seguir`, value: "fix", cls: "primary" }] : []),
        ],
      });
      if (choice !== "fix") return { ok: false, order: null };
      next = fixed;
    }
    const visiting = next.filter((p) => p.enabled && p.rules.selection.action === "visitar");
    const capacity = concurrency * VISITS_PER_SESSION_HOUR;
    const capped = visiting.filter((p) => p.rules.limits && p.rules.limits.perHour);
    const sum = capped.reduce((a, p) => a + p.rules.limits.perHour, 0);
    if (visiting.length > 1 && capped.length === visiting.length && sum > capacity) {
      const go = await modal({
        title: "Pasa la capacidad del worker",
        tone: "warn",
        message: `Los topes por hora de las activas suman ${fmtNum(sum)} visitas y el worker hace unas ${fmtNum(capacity)} por hora con ${concurrency} sesiones de Chromium. La cola va a crecer y las visitas van a llegar tarde.`,
        details: visiting.map((p) => `${p.name}: ${fmtNum(p.rules.limits.perHour)}/hora`),
        buttons: [
          { label: "Cancelar", value: null },
          { label: "Aplicar igual", value: "ok", cls: "primary" },
        ],
      });
      if (go !== "ok") return { ok: false, order: null };
    }
    return { ok: true, order: problem ? next.map((p) => p.id) : null };
  }

  /** Error 400 del servidor por una combinacion invalida (otra persona cambio algo a la vez). */
  async function showActiveSetError(err) {
    await modal({
      title: "No se aplico el cambio",
      message: (err.details && err.details.join(" · ")) || err.message,
      details: ["La lista se actualizo con lo que hay ahora: revisala y volve a intentar."],
      buttons: [{ label: "Entendido", value: null, cls: "primary" }],
    });
  }
  const isActiveSetError = (err) => err && err.status === 400 && /combinar esas politicas/.test(err.message || "");

  window.CM = {
    shadowedBy, activeSetProblem, guardActiveSet, showActiveSetError, isActiveSetError, modal,
    $, el, api, errorText, showBanner, hideBanner,
    fmtNum, fmtDate, fmtValue, fmtAgo, kv, table, subtabs,
    onEnter, onLeave, onTab, go, setTabDot,
    uiMode: () => uiMode,
    setUiMode,
    currentView: () => current,
    currentTab: () => currentTab,
    refreshSideStatus,
    // Las secciones registran sus handlers y despues se llama start().
    start() {
      route();
      refreshSideStatus();
      setInterval(() => {
        if (document.visibilityState === "visible") refreshSideStatus();
      }, 30000);
    },
  };
})();
