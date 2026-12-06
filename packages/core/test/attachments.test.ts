import { afterEach, describe, expect, it } from "vitest";
import { Attachments, MAX_FETCHES, URL_REFRESH_MARGIN_MS } from "../src/attachments";
import type { ClientContext, Service } from "../src/client";
import { failure, ok, settle, setup } from "./helpers";
import type { Setup } from "./helpers";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

interface Rig extends Setup {
  attachments: Attachments;
  ctx: () => ClientContext;
}

const LIFETIME_MS = 600_000;

function download(r: Setup, name: string, lifetime = LIFETIME_MS): ReturnType<typeof ok> {
  return ok({
    url: `https://files.example.com/${name}?n=${r.server.count(`GET /attachments/${name}/download`)}`,
    expires_at: new Date(r.adapter.clock.now + lifetime).toISOString(),
    filename: `${name}.png`,
    content_type: "image/png",
    size_bytes: 10,
  });
}

function rig(): Rig {
  const attachments = new Attachments();
  let captured: ClientContext | undefined;
  const service: Service = {
    start: (ctx) => {
      captured = ctx;
      attachments.attach(ctx);
    },
    stop: () => {
      attachments.detach();
      return Promise.resolve();
    },
  };
  const s = setup({ services: [service] });
  cleanup.push(() => void s.client.stop());
  return { ...s, attachments, ctx: () => captured as ClientContext };
}

async function started(): Promise<Rig> {
  const r = rig();
  await r.client.start();
  await settle(6);
  return r;
}

function route(r: Rig, id: string, lifetime = LIFETIME_MS): void {
  r.server.on(`GET /attachments/${id}/download`, () => download(r, id, lifetime));
}

function watch(r: Rig, id: string): { get(): ReturnType<Rig["attachments"]["query"]>["get"] extends () => infer T ? T : never; stop(): void } {
  const query = r.attachments.query(id);
  const stop = query.subscribe(() => undefined);
  cleanup.push(stop);
  return { get: () => query.get(), stop };
}

describe("a download URL", () => {
  it("is loading, then ready with the URL and the details the call returned", async () => {
    const r = await started();
    route(r, "attachment1");
    const query = r.attachments.query("attachment1");
    expect(query.get()).toMatchObject({ status: "loading", url: undefined });
    const stop = query.subscribe(() => undefined);
    await settle(6);
    expect(query.get()).toMatchObject({ status: "ready", url: "https://files.example.com/attachment1?n=1", contentType: "image/png", filename: "attachment1.png" });
    stop();
  });

  it("is kept until 60 s before it expires, then fetched again for the next watcher", async () => {
    const r = await started();
    route(r, "attachment1");
    watch(r, "attachment1").stop();
    await settle(6);
    expect(r.server.count("GET /attachments/attachment1/download")).toBe(1);
    // a watcher again, while the URL is still good: no new call
    r.adapter.clock.now += LIFETIME_MS - URL_REFRESH_MARGIN_MS - 1;
    watch(r, "attachment1");
    await settle(6);
    expect(r.server.count("GET /attachments/attachment1/download")).toBe(1);
  });

  it("is replaced once it is within 60 s of expiry", async () => {
    const r = await started();
    route(r, "attachment1");
    watch(r, "attachment1").stop();
    await settle(6);
    r.adapter.clock.now += LIFETIME_MS - URL_REFRESH_MARGIN_MS;
    const w = watch(r, "attachment1");
    await settle(6);
    expect(r.server.count("GET /attachments/attachment1/download")).toBe(2);
    expect(w.get().url).toBe("https://files.example.com/attachment1?n=2");
  });

  it("refresh() fetches a new URL at once, even when the one held is good", async () => {
    const r = await started();
    route(r, "attachment1");
    const w = watch(r, "attachment1");
    await settle(6);
    await w.get().refresh();
    expect(r.server.count("GET /attachments/attachment1/download")).toBe(2);
    expect(w.get()).toMatchObject({ status: "ready", url: "https://files.example.com/attachment1?n=2" });
  });

  it("turns expired when its time is up, and ready again after refresh()", async () => {
    const r = await started();
    route(r, "attachment1");
    const w = watch(r, "attachment1");
    await settle(6);
    r.adapter.clock.now += LIFETIME_MS;
    r.timers.fire(LIFETIME_MS);
    expect(w.get()).toMatchObject({ status: "expired", url: "https://files.example.com/attachment1?n=1" });
    await w.get().refresh();
    expect(w.get().status).toBe("ready");
  });

  it("is an error when the call fails, and refresh() can recover", async () => {
    const r = await started();
    r.server.on("GET /attachments/attachment1/download", () => failure(404, "attachment_not_found"));
    const w = watch(r, "attachment1");
    await settle(6);
    expect(w.get()).toMatchObject({ status: "error", error: { code: "attachment_not_found" } });
    route(r, "attachment1");
    await w.get().refresh();
    expect(w.get().status).toBe("ready");
  });
});

describe("fetches in flight", () => {
  function gated(r: Rig, ids: string[]): { open(): void; flight: () => number; peak: () => number } {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let inFlight = 0;
    let peak = 0;
    for (const id of ids) {
      r.server.on(`GET /attachments/${id}/download`, async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await gate;
        inFlight -= 1;
        return download(r, id);
      });
    }
    return { open, flight: () => inFlight, peak: () => peak };
  }

  it("runs at most 4 at once, and the rest follow as slots free", async () => {
    const r = await started();
    const ids = ["attachment1", "attachment2", "attachment3", "attachment4", "attachment5", "attachment6"];
    const g = gated(r, ids);
    const watchers = ids.map((id) => watch(r, id));
    await settle(8);
    expect(g.flight()).toBe(MAX_FETCHES);
    g.open();
    await settle(12);
    expect(g.peak()).toBe(MAX_FETCHES);
    expect(watchers.map((w) => w.get().status)).toEqual(Array(6).fill("ready"));
  });

  it("does not fetch for an attachment that left the screen while it waited", async () => {
    const r = await started();
    const ids = ["attachment1", "attachment2", "attachment3", "attachment4", "attachment5"];
    const g = gated(r, ids);
    const watchers = ids.map((id) => watch(r, id));
    await settle(8);
    watchers[4]?.stop();
    g.open();
    await settle(12);
    expect(r.server.count("GET /attachments/attachment5/download")).toBe(0);
    expect(r.server.count("GET /attachments/attachment4/download")).toBe(1);
  });

  it("gives one query object per id and one call for two watchers", async () => {
    const r = await started();
    route(r, "attachment1");
    expect(r.attachments.query("attachment1")).toBe(r.attachments.query("attachment1"));
    watch(r, "attachment1");
    watch(r, "attachment1");
    await settle(6);
    expect(r.server.count("GET /attachments/attachment1/download")).toBe(1);
  });
});
