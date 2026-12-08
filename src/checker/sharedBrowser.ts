import { errorMessage, log } from "../logger";

/** Lo que se usa del Browser de Playwright (los tests pasan uno falso). */
export interface BrowserLike {
  isConnected(): boolean;
  close(): Promise<void>;
  on(event: "disconnected", listener: () => void): unknown;
}

/**
 * Un Chromium compartido por todas las visitas, que se reemplaza por uno
 * nuevo cada `maxUses()` visitas (0 = nunca).
 *
 * Por que reciclar: con el mismo Chromium abierto dias enteros el proceso de
 * Node fue creciendo hasta el limite del heap y se cayo (~97 h prendido).
 * Cerrar el navegador suelta todo lo que Playwright y Chromium acumularon.
 *
 * Al reciclar, las visitas nuevas van al Chromium nuevo y el viejo se cierra
 * cuando terminan las que tenia abiertas: ninguna visita se corta. Durante
 * esos segundos conviven dos Chromium.
 */
export class SharedBrowser<B extends BrowserLike> {
  private current: B | null = null;
  private launching: Promise<B> | null = null;
  private uses = 0;
  private readonly inFlight = new Map<B, number>();
  private readonly retired = new Set<B>();
  // Desde que arranco el proceso, para el estado.
  recycled = 0;

  constructor(
    private readonly launch: () => Promise<B>,
    private readonly maxUses: () => number
  ) {}

  get isOpen(): boolean {
    return this.current !== null;
  }

  /** Corre `fn` con el Chromium de turno (lo lanza o lo recicla si hace falta). */
  async use<T>(fn: (browser: B) => Promise<T>): Promise<T> {
    const browser = await this.acquire();
    this.inFlight.set(browser, (this.inFlight.get(browser) ?? 0) + 1);
    try {
      return await fn(browser);
    } finally {
      const left = (this.inFlight.get(browser) ?? 1) - 1;
      if (left > 0) this.inFlight.set(browser, left);
      else {
        this.inFlight.delete(browser);
        if (this.retired.delete(browser)) await closeQuietly(browser);
      }
    }
  }

  /** Cierra el de turno (apagado, pausa o inactividad). Los retirados cierran solos al terminar. */
  async close(): Promise<void> {
    const browser = this.current;
    this.current = null;
    if (browser) await closeQuietly(browser);
  }

  private async acquire(): Promise<B> {
    const limit = this.maxUses();
    if (this.current && limit > 0 && this.uses >= limit) this.retire(limit);
    if (this.current?.isConnected()) {
      this.uses++;
      return this.current;
    }
    if (!this.launching) {
      this.launching = this.launch()
        .then((browser) => {
          this.current = browser;
          this.uses = 0;
          browser.on("disconnected", () => {
            if (this.current === browser) this.current = null;
          });
          log.info("worker: chromium iniciado");
          return browser;
        })
        .finally(() => {
          this.launching = null;
        });
    }
    const browser = await this.launching;
    this.uses++;
    return browser;
  }

  private retire(limit: number): void {
    const browser = this.current as B;
    this.current = null;
    this.recycled++;
    log.info("worker: chromium reciclado", { visits: this.uses, limit, recycled: this.recycled });
    if ((this.inFlight.get(browser) ?? 0) === 0) void closeQuietly(browser);
    else this.retired.add(browser);
  }
}

async function closeQuietly(browser: BrowserLike): Promise<void> {
  try {
    await browser.close();
  } catch (err) {
    log.warn("worker: no se pudo cerrar chromium", { error: errorMessage(err) });
  }
}
