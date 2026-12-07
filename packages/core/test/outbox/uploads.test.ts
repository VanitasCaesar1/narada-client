import { describe, expect, it } from "vitest";
import type { FileRow } from "../../src/outbox/entries";
import { CALL_TIMEOUT_MS } from "../../src/outbox/run";
import { failure, hang, ok, reply, seed, settle } from "../helpers";
import type { Call } from "../helpers";
import { file, fakeFiles, fakeUpload } from "./files";
import type { FakeFiles, FakeUpload } from "./files";
import { ROOM, SEND_PATH, entries, entryOf, entryRow, ofKind, rows, rulesRig, sentReply, startAsUser, outboxRig } from "./rig";
import type { OutboxRig } from "./rig";

const UPLOADS_PATH = `/rooms/${ROOM}/uploads`;
const bodyOf = (call: Call | undefined): Record<string, unknown> => (call?.body ?? {}) as Record<string, unknown>;

interface Kit {
  r: OutboxRig & { uploads: ReturnType<typeof outboxRig>["uploads"] };
  files: FakeFiles;
  up: FakeUpload;
  posts: (route: string) => Call[];
}

/** An outbox with uploads, a fake `FileAccess` and a fake storage. The server allocates `upload1`, `upload2` … and verifies every completion. */
function kit(opts: { random?: () => number } = {}): Kit {
  const files = fakeFiles();
  const up = fakeUpload();
  const r = outboxRig({ ...opts, adapter: { files, upload: up.upload } });
  let n = 0;
  r.server.on(`POST ${UPLOADS_PATH}`, (call) => {
    const asked = (call.body as { files: unknown[] }).files;
    return reply(201, {
      data: asked.map(() => {
        const id = `upload${++n}`;
        return { id, expires_at: null, upload: { url: `https://storage.example.com/${id}`, method: "PUT", headers: { "content-type": "image/png", "x-amz-meta": id }, expires_at: "2030-01-01T00:00:00Z" } };
      }),
    });
  });
  for (let i = 1; i <= 30; i++) r.server.on(`POST /uploads/upload${i}/complete`, () => ok({ id: `upload${i}`, state: "verified" }));
  let sequence = 1;
  r.server.on(`POST ${SEND_PATH}`, (call) => {
    const s = sequence++;
    return sentReply(s, `message${s}`, (call.body as { client_message_id: string }).client_message_id);
  });
  return { r, files, up, posts: (route) => r.server.calls.filter((c) => `${c.method} ${c.path}` === route) };
}

/** Moves the clock to the scheduler's timer and fires it. */
async function wake(r: OutboxRig): Promise<void> {
  const ms = r.timers.delays[0] ?? 0;
  r.adapter.clock.now += ms;
  r.timers.fire(ms);
  await settle(16);
}

const fileRows = async (r: OutboxRig): Promise<FileRow[]> => (await rows(r, "outbox_files")) as unknown as FileRow[];

// ── Actions.send with attachments ─────────────────────────────────────────────────────────────

describe("send with attachments", () => {
  it("keeps each file under the send's op id and writes the entry and the rows together", async () => {
    const files = fakeFiles();
    const r = rulesRig({ adapter: { files } });
    await startAsUser(r);
    await r.actions.send(ROOM, "", { attachments: [file("a.png"), file("b.png", { type: "" })] });
    const [entry] = await entries(r);
    expect(files.keepCalls).toEqual([
      { name: "a.png", opId: entry?.op_id },
      { name: "b.png", opId: entry?.op_id },
    ]);
    const stored = await fileRows(r);
    expect(stored.map((f) => [f.name, f.type, f.size, f.op_id])).toEqual([
      ["a.png", "image/png", 10, entry?.op_id],
      ["b.png", "application/octet-stream", 10, entry?.op_id],
    ]);
    expect(stored.every((f) => f.sha256 === undefined && f.upload_id === undefined)).toBe(true);
    expect(entry?.payload).toMatchObject({ text: null, file_ids: stored.map((f) => f.file_id) });
  });

  it("a message with text and files keeps its text", async () => {
    const r = rulesRig({ adapter: { files: fakeFiles() } });
    await startAsUser(r);
    await r.actions.send(ROOM, "look", { attachments: [file("a.png")] });
    expect((await entries(r))[0]?.payload).toMatchObject({ text: "look" });
  });

  it("with attachments off in the cached /server it is not_supported, and nothing is kept or written", async () => {
    const files = fakeFiles();
    const r = rulesRig({ adapter: { files } });
    r.server.on("GET /server", () => ok({ feature_level: 5, server_version: "test", features: {}, limits: { rate_limits: {} } }));
    await startAsUser(r);
    await expect(r.actions.send(ROOM, "x", { attachments: [file("a.png")] })).rejects.toMatchObject({ code: "not_supported" });
    expect(files.keepCalls).toEqual([]);
    expect(await entries(r)).toEqual([]);
  });

  it("limits are checked before anything is kept", async () => {
    const files = fakeFiles();
    const r = rulesRig({ adapter: { files } });
    await startAsUser(r);
    await expect(r.actions.send(ROOM, "x", { attachments: [file("big.png", { size: 1001 })] })).rejects.toMatchObject({ code: "limit_exceeded", details: { limit: "upload_max_bytes", value: 1000 } });
    await expect(r.actions.send(ROOM, "x", { attachments: Array.from({ length: 11 }, (_, i) => file(`f${i}.png`)) })).rejects.toMatchObject({ details: { limit: "attachments_max" } });
    expect(files.keepCalls).toEqual([]);
  });

  it("a full device is storage_full at once; the copies already kept are removed", async () => {
    const files = fakeFiles();
    files.failKeep = (_f, i) => (i === 1 ? Object.assign(new Error("full"), { name: "QuotaExceededError" }) : undefined);
    const r = rulesRig({ adapter: { files } });
    await startAsUser(r);
    await expect(r.actions.send(ROOM, "x", { attachments: [file("a.png"), file("b.png")] })).rejects.toMatchObject({ code: "storage_full", action: "retry_backoff" });
    expect(files.removeCalls).toEqual(["a.png"]);
    expect(files.stored.size).toBe(0);
    expect(await entries(r)).toEqual([]);
    expect(await fileRows(r)).toEqual([]);
  });

  it("an ENOSPC from a native copy is storage_full too", async () => {
    const files = fakeFiles();
    files.failKeep = () => Object.assign(new Error("no space"), { code: "ENOSPC" });
    const r = rulesRig({ adapter: { files } });
    await startAsUser(r);
    await expect(r.actions.send(ROOM, "x", { attachments: [file("a.png")] })).rejects.toMatchObject({ code: "storage_full" });
  });

  it("a failure after keep (the write is refused) removes the kept copies", async () => {
    const files = fakeFiles();
    const r = rulesRig({ adapter: { files } });
    await startAsUser(r);
    await seed(r, "outbox", [entryRow("send1", { status: "failed" })]);
    await expect(r.actions.send(ROOM, "x", { attachments: [file("a.png")], replyTo: "c:send1" })).rejects.toMatchObject({ code: "dependency_failed" });
    expect(files.removeCalls).toEqual(["a.png"]);
    expect(files.stored.size).toBe(0);
    expect(await fileRows(r)).toEqual([]);
  });
});

// ── The upload ────────────────────────────────────────────────────────────────────────────────

describe("the upload", () => {
  it("hashes, allocates once for all files, PUTs, completes, then sends the verified ids in order", async () => {
    const k = kit();
    k.up.auto = () => 200;
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "two files", { attachments: [file("a.png", { size: 5 }), file("b.png", { size: 7 })] });
    await settle(16);
    expect(k.posts(`POST ${UPLOADS_PATH}`)).toHaveLength(1);
    expect(bodyOf(k.posts(`POST ${UPLOADS_PATH}`)[0])).toEqual({
      files: [
        { filename: "a.png", content_type: "image/png", size_bytes: 5, checksum_sha256: "sha-a.png", checksum_md5: "md5-a.png" },
        { filename: "b.png", content_type: "image/png", size_bytes: 7, checksum_sha256: "sha-b.png", checksum_md5: "md5-b.png" },
      ],
    });
    expect(k.up.puts.map((p) => [p.url, p.headers])).toEqual([
      ["https://storage.example.com/upload1", { "content-type": "image/png", "x-amz-meta": "upload1" }],
      ["https://storage.example.com/upload2", { "content-type": "image/png", "x-amz-meta": "upload2" }],
    ]);
    expect(k.posts("POST /uploads/upload1/complete")).toHaveLength(1);
    expect(k.posts("POST /uploads/upload2/complete")).toHaveLength(1);
    const [send] = k.posts(`POST ${SEND_PATH}`);
    expect(bodyOf(send)).toMatchObject({ body: "two files", attachments: ["upload1", "upload2"] });
    expect(await ofKind(k.r, "send")).toMatchObject([{ status: "done", attempts: 2 }]);
  });

  it("while it uploads the send is sending with phase uploading; its progress is in memory, then gone", async () => {
    const k = kit();
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png", { size: 100 })] });
    await settle(16);
    const [entry] = await entries(k.r);
    expect(entry).toMatchObject({ status: "sending", phase: "uploading" });
    const seen: unknown[] = [];
    const off = k.r.uploads?.subscribe(() => seen.push(k.r.uploads?.progress(entry?.op_id ?? "")));
    k.up.puts[0]?.progress(40, 100);
    expect(k.r.uploads?.progress(entry?.op_id ?? "")).toEqual({ sent: 40, total: 100 });
    k.up.puts[0]?.finish(200);
    await settle(16);
    off?.();
    expect(seen).toContainEqual({ sent: 40, total: 100 });
    expect(k.r.uploads?.progress(entry?.op_id ?? "")).toBeUndefined();
  });

  it("at most two files upload at once", async () => {
    const k = kit();
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: ["a", "b", "c"].map((n) => file(`${n}.png`)) });
    await settle(16);
    expect(k.up.puts).toHaveLength(2);
    k.up.puts[0]?.finish(200);
    await settle(16);
    expect(k.up.puts).toHaveLength(3);
  });

  it("a send that is uploading does not hold the room's line; it takes its place behind the sends that went first", async () => {
    const k = kit();
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "with a file", { attachments: [file("a.png")] });
    await k.r.actions.send(ROOM, "text only");
    await settle(16);
    expect(k.posts(`POST ${SEND_PATH}`).map((c) => bodyOf(c)["body"])).toEqual(["text only"]);
    const before = await entries(k.r);
    k.up.puts[0]?.finish(200);
    await settle(16);
    expect(k.posts(`POST ${SEND_PATH}`).map((c) => bodyOf(c)["body"])).toEqual(["text only", "with a file"]);
    expect(before.find((e) => (e.payload as { text: string }).text === "with a file")?.created_at).toBeLessThan(before.find((e) => (e.payload as { text: string }).text === "text only")?.created_at ?? 0);
    const sent = await entries(k.r);
    expect(sent.map((e) => e.status)).toEqual(["done", "done"]);
    expect(sent[0]?.result?.sequence).toBeLessThan(sent[1]?.result?.sequence ?? 0);
  });

  it("once the files are uploaded the send holds the room's line again while its message is on its way", async () => {
    const k = kit();
    const waiting: ((res: Response) => void)[] = [];
    k.r.server.on(`POST ${SEND_PATH}`, () => new Promise<Response>((resolve) => void waiting.push(resolve)));
    k.up.auto = () => 200;
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "with a file", { attachments: [file("a.png")] });
    await settle(16);
    expect(waiting).toHaveLength(1);
    expect((await entries(k.r))[0]).toMatchObject({ status: "sending" });
    expect((await entries(k.r))[0]?.phase).toBeUndefined();
    await k.r.actions.send(ROOM, "text only");
    await settle(16);
    expect(waiting).toHaveLength(1);
  });

  it("the hashes are stored: a retry does not hash again, and allocates again", async () => {
    const k = kit();
    k.up.auto = (put) => (put.url.endsWith("upload1") ? 503 : 200);
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    await settle(16);
    expect(k.files.hashCalls).toEqual(["a.png"]);
    expect((await fileRows(k.r))[0]).toMatchObject({ sha256: "sha-a.png", md5: "md5-a.png" });
    expect((await fileRows(k.r))[0]?.upload_id).toBeUndefined();
    expect(await entryOf(k.r, (await entries(k.r))[0]?.op_id ?? "")).toMatchObject({ status: "queued", server_failures: 1, error: { code: "upload_failed" } });
    await wake(k.r);
    await settle(16);
    expect(k.files.hashCalls).toEqual(["a.png"]);
    expect(k.posts(`POST ${UPLOADS_PATH}`)).toHaveLength(2);
    expect(bodyOf(k.posts(`POST ${SEND_PATH}`)[0])).toMatchObject({ attachments: ["upload2"] });
  });

  it("a failed file starts over alone: the one that completed keeps its upload id and is not allocated again", async () => {
    const k = kit();
    k.up.auto = (put) => (put.url.endsWith("upload2") ? 403 : 200);
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png"), file("b.png")] });
    await settle(16);
    expect((await fileRows(k.r)).map((f) => [f.name, f.upload_id])).toEqual([
      ["a.png", "upload1"],
      ["b.png", undefined],
    ]);
    k.up.auto = () => 200;
    await wake(k.r);
    await settle(16);
    expect(k.posts(`POST ${UPLOADS_PATH}`).map((c) => (bodyOf(c)["files"] as { filename: string }[]).map((f) => f.filename))).toEqual([["a.png", "b.png"], ["b.png"]]);
    expect(bodyOf(k.posts(`POST ${SEND_PATH}`)[0])).toMatchObject({ attachments: ["upload1", "upload3"] });
  });

  it("a lost PUT never counts toward the failure limit", async () => {
    const k = kit();
    k.up.auto = () => new Error("offline");
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    await settle(16);
    expect(await entryOf(k.r, (await entries(k.r))[0]?.op_id ?? "")).toMatchObject({ status: "queued", server_failures: 0, error: { code: "network_error" } });
  });

  it("a completion the server does not call verified is a counted retry", async () => {
    const k = kit();
    k.up.auto = () => 200;
    k.r.server.on("POST /uploads/upload1/complete", () => ok({ id: "upload1", state: "pending" }));
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    await settle(16);
    expect(await ofKind(k.r, "send")).toMatchObject([{ status: "queued", server_failures: 1, error: { code: "upload_incomplete" } }]);
  });

  it.each([
    // The file starts over from its kept copy (the one upload rule), so a lost completion sends the second allocation.
    ["allocate", `POST ${UPLOADS_PATH}`, "upload1"],
    ["complete", "POST /uploads/upload1/complete", "upload2"],
  ])("a %s call nobody answers is a lost call after 30 s: the send is tried again and goes through", async (_name, route, uploadId) => {
    const k = kit();
    k.up.auto = () => 200;
    k.r.server.queue(route, hang);
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    await settle(16);
    expect(await ofKind(k.r, "send")).toMatchObject([{ status: "sending", phase: "uploading" }]);
    expect(k.r.timers.delays).toContain(CALL_TIMEOUT_MS);
    k.r.adapter.clock.now += CALL_TIMEOUT_MS;
    k.r.timers.fire(CALL_TIMEOUT_MS);
    await settle(16);
    expect(await ofKind(k.r, "send")).toMatchObject([{ status: "queued", server_failures: 0, error: { code: "network_error", details: { timeout: true } } }]);
    await wake(k.r);
    await settle(16);
    expect(await ofKind(k.r, "send")).toMatchObject([{ status: "done" }]);
    expect(bodyOf(k.posts(`POST ${SEND_PATH}`)[0])).toMatchObject({ attachments: [uploadId] });
  });

  it("an error of the allocate call follows the catalog: a rejected type fails the send", async () => {
    const k = kit();
    k.r.server.on(`POST ${UPLOADS_PATH}`, () => failure(422, "file_type_not_allowed"));
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    await settle(16);
    expect(await ofKind(k.r, "send")).toMatchObject([{ status: "failed", error: { code: "file_type_not_allowed" } }]);
  });

  it("an allocation reply of the wrong size is invalid_response, a retry", async () => {
    const k = kit();
    k.r.server.on(`POST ${UPLOADS_PATH}`, () => reply(201, { data: [] }));
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    await settle(16);
    expect(await ofKind(k.r, "send")).toMatchObject([{ status: "queued", error: { code: "invalid_response" } }]);
  });

  it("when the kept copy is gone the send fails with attachment_missing and nothing is allocated", async () => {
    const k = kit();
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    k.files.lose("a.png");
    k.r.outbox.kick();
    await settle(16);
    expect(await ofKind(k.r, "send")).toMatchObject([{ status: "failed", error: { code: "attachment_missing", action: "give_up" } }]);
    expect(k.posts(`POST ${UPLOADS_PATH}`)).toEqual([]);
  });

  it("the same when it is gone after hashing, at the PUT", async () => {
    const k = kit();
    k.up.auto = () => 200;
    await startAsUser(k.r);
    k.r.server.on(`POST ${UPLOADS_PATH}`, () => {
      k.files.lose("a.png");
      return reply(201, { data: [{ id: "upload1", expires_at: null, upload: { url: "https://storage.example.com/upload1", method: "PUT", headers: {}, expires_at: "2030-01-01T00:00:00Z" } }] });
    });
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    await settle(16);
    expect(await ofKind(k.r, "send")).toMatchObject([{ status: "failed", error: { code: "attachment_missing" } }]);
    expect(k.up.puts).toEqual([]);
  });

  it("a kept file that cannot be read for another reason is a counted retry, not attachment_missing", async () => {
    const k = kit();
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    k.files.jam("a.png");
    k.r.outbox.kick();
    await settle(16);
    expect(await ofKind(k.r, "send")).toMatchObject([{ status: "queued", server_failures: 1, error: { code: "upload_failed", action: "give_up" } }]);
    expect(k.posts(`POST ${UPLOADS_PATH}`)).toEqual([]);
  });

  it("the same at the PUT: the copy hashed but cannot be opened, so the file starts over and the attempt counts", async () => {
    const k = kit();
    k.up.auto = () => 200;
    await startAsUser(k.r);
    k.r.server.on(`POST ${UPLOADS_PATH}`, () => {
      k.files.jam("a.png");
      return reply(201, { data: [{ id: "upload1", expires_at: null, upload: { url: "https://storage.example.com/upload1", method: "PUT", headers: {}, expires_at: "2030-01-01T00:00:00Z" } }] });
    });
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    await settle(16);
    expect(await ofKind(k.r, "send")).toMatchObject([{ status: "queued", server_failures: 1, error: { code: "upload_failed" } }]);
    expect(k.up.puts).toEqual([]);
  });

  it("upload_invalid_state on the message starts every file over", async () => {
    const k = kit();
    k.up.auto = () => 200;
    k.r.server.queue(`POST ${SEND_PATH}`, failure(409, "upload_invalid_state"));
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    await settle(16);
    expect(await ofKind(k.r, "send")).toMatchObject([{ status: "queued", server_failures: 1, error: { code: "upload_invalid_state" } }]);
    expect((await fileRows(k.r))[0]?.upload_id).toBeUndefined();
    await wake(k.r);
    await settle(16);
    expect(k.posts(`POST ${UPLOADS_PATH}`)).toHaveLength(2);
    expect(bodyOf(k.posts(`POST ${SEND_PATH}`)[1])).toMatchObject({ attachments: ["upload2"] });
    expect(await ofKind(k.r, "send")).toMatchObject([{ status: "done" }]);
  });

  it("a send that fails after its upload is retried without uploading again", async () => {
    const k = kit();
    k.up.auto = () => 200;
    k.r.server.queue(`POST ${SEND_PATH}`, failure(500, "internal"));
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    await settle(16);
    expect(await ofKind(k.r, "send")).toMatchObject([{ status: "queued", server_failures: 1 }]);
    await wake(k.r);
    await settle(16);
    expect(k.up.puts).toHaveLength(1);
    expect(k.posts(`POST ${SEND_PATH}`).map((c) => bodyOf(c)["attachments"])).toEqual([["upload1"], ["upload1"]]);
  });

  it("without an upload step a send with files fails with not_supported", async () => {
    const r = outboxRig({ uploads: null });
    await seed(r, "outbox", [entryRow("send1", { payload: { text: "x", type: "text", custom: {}, reply_to_id: null, file_ids: ["file1"] } })]);
    await seed(r, "outbox_files", [{ file_id: "file1", op_id: "send1", name: "a.png", type: "image/png", size: 1, kept: { id: "kept1", name: "a.png" } }]);
    await startAsUser(r);
    expect(await entryOf(r, "send1")).toMatchObject({ status: "failed", error: { code: "not_supported" } });
  });

  it("a send whose file row is gone fails with attachment_missing", async () => {
    const k = kit();
    await seed(k.r, "outbox", [entryRow("send1", { payload: { text: "x", type: "text", custom: {}, reply_to_id: null, file_ids: ["file1"] } })]);
    await startAsUser(k.r);
    expect(await entryOf(k.r, "send1")).toMatchObject({ status: "failed", error: { code: "attachment_missing" } });
  });
});

// ── Cancel and clean-up ───────────────────────────────────────────────────────────────────────

describe("removing the kept files", () => {
  it("deleting a send that is uploading cancels the upload, removes the entry and the copies, and never POSTs the message", async () => {
    const k = kit();
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    await settle(16);
    const [entry] = await entries(k.r);
    await k.r.actions.remove(ROOM, `c:${entry?.op_id}`);
    await settle(16);
    expect(await entries(k.r)).toEqual([]);
    expect(await fileRows(k.r)).toEqual([]);
    expect(k.files.stored.size).toBe(0);
    k.up.puts[0]?.finish(200);
    await settle(16);
    expect(k.posts(`POST ${SEND_PATH}`)).toEqual([]);
    expect(k.posts("POST /uploads/upload1/complete")).toEqual([]);
  });

  it("a cancelled upload reaches the adapter as an aborted signal, so the PUT stops", async () => {
    const k = kit();
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    await settle(16);
    const [entry] = await entries(k.r);
    expect(k.up.puts[0]?.signal.aborted).toBe(false);
    await k.r.actions.remove(ROOM, `c:${entry?.op_id}`);
    await settle(16);
    expect(k.up.puts[0]?.signal.aborted).toBe(true);
  });

  it("a client stop aborts the signal of a running PUT", async () => {
    const k = kit();
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    await settle(16);
    await k.r.client.stop();
    expect(k.up.puts[0]?.signal.aborted).toBe(true);
  });

  it("deleting a send that waits in the queue removes its copies at once", async () => {
    const k = kit();
    k.up.auto = () => 503;
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    await settle(16);
    const [entry] = await entries(k.r);
    expect(entry).toMatchObject({ status: "queued", server_failures: 1 });
    expect(k.files.stored.size).toBe(1);
    await k.r.actions.remove(ROOM, `c:${entry?.op_id}`);
    await settle(16);
    expect(await entries(k.r)).toEqual([]);
    expect(k.files.stored.size).toBe(0);
  });

  it("a sent message's copies are removed as soon as it is done, even while the entry waits for the cursor", async () => {
    const k = kit();
    k.up.auto = () => 200;
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    await settle(16);
    expect(await ofKind(k.r, "send")).toMatchObject([{ status: "done" }]);
    expect(k.files.stored.size).toBe(0);
    expect(await fileRows(k.r)).toEqual([]);
  });

  it("a failed send keeps its copies for retry(); discard() removes them", async () => {
    const k = kit();
    k.up.auto = () => 200;
    k.r.server.on(`POST ${SEND_PATH}`, () => failure(422, "validation_failed"));
    await startAsUser(k.r);
    await k.r.actions.send(ROOM, "x", { attachments: [file("a.png")] });
    await settle(16);
    const [entry] = await entries(k.r);
    expect(entry?.status).toBe("failed");
    expect(k.files.stored.size).toBe(1);
    await k.r.actions.discard(ROOM, `c:${entry?.op_id}`);
    await settle(16);
    expect(k.files.stored.size).toBe(0);
    expect(await fileRows(k.r)).toEqual([]);
  });

  it("start removes the copies of sends that are gone or done and keeps those of queued and failed sends", async () => {
    const k = kit();
    const keep = async (name: string): Promise<unknown> => k.files.keep(file(name), "op");
    const row = async (id: string, op: string, name: string): Promise<Record<string, unknown>> => ({ file_id: id, op_id: op, name, type: "image/png", size: 1, kept: await keep(name) });
    await seed(k.r, "outbox_files", [await row("f1", "gone", "gone.png"), await row("f2", "done1", "done.png"), await row("f3", "failed1", "failed.png"), await row("f4", "queued1", "queued.png")]);
    await seed(k.r, "outbox", [
      entryRow("done1", { status: "done", result: { message_id: "message9", revision: 1, sequence: 9 } }),
      entryRow("failed1", { status: "failed" }),
      entryRow("queued1", { status: "queued", next_attempt_at: 9e15 }),
    ]);
    await startAsUser(k.r);
    await settle(16);
    expect((await fileRows(k.r)).map((f) => f.file_id).sort()).toEqual(["f3", "f4"]);
    expect([...k.files.stored.values()].map((f) => f.name).sort()).toEqual(["failed.png", "queued.png"]);
  });

  it("a copy that cannot be removed keeps its row, and the next sweep tries again", async () => {
    const k = kit();
    const kept = await k.files.keep(file("a.png"), "op");
    await seed(k.r, "outbox_files", [{ file_id: "f1", op_id: "gone", name: "a.png", type: "image/png", size: 1, kept }]);
    k.files.failRemove = true;
    await startAsUser(k.r);
    await settle(16);
    expect(await fileRows(k.r)).toHaveLength(1);
    k.files.failRemove = false;
    await k.r.uploads?.sweep();
    expect(await fileRows(k.r)).toEqual([]);
    expect(k.files.stored.size).toBe(0);
  });
});
