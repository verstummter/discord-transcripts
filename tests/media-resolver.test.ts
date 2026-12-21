import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { LookupAddress } from "node:dns";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { gzipSync } from "node:zlib";
import { resolveMediaUrls } from "../src/index.js";
import { message, transcript } from "./helpers.js";

/** Documentation address (RFC 5737): public as far as the resolver knows, never routed */
const PUBLIC_IP = "203.0.113.10";

let server: ReturnType<typeof Bun.serve> | undefined;
async function restoreNetwork(): Promise<void> {
  mock.restore();
  await server?.stop(true);
  server = undefined;
}
afterEach(restoreNetwork);

type Handler = (url: string) => Response | Promise<Response>;

/**
 * Serve every request from a handler on 127.0.0.1 and record the URLs requested.
 * Names resolve through `hosts`, or to a public address when not listed there.
 * Connections to down.example fail.
 */
function mockNetwork(handler: Handler, hosts: Record<string, string[]> = {}) {
  const calls: string[] = [];
  const connectedTo: string[] = [];
  const local = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => handler(req.headers.get("x-requested-url")!),
  });
  server = local;

  spyOn(dns, "lookup").mockImplementation((async (host: string) =>
    (isIP(host) ? [host] : hosts[host] ?? [PUBLIC_IP]).map((address) => ({ address, family: isIP(address) }))
  ) as unknown as typeof dns.lookup);

  const realRequest = http.request;
  const request = (url: URL, options: http.RequestOptions, callback: (res: http.IncomingMessage) => void) => {
    calls.push(String(url));
    options.lookup!(url.hostname, { all: true }, (_err, addresses) => {
      connectedTo.push(...(addresses as LookupAddress[]).map((a) => a.address));
    });
    const req = realRequest(local.url, {
      ...options,
      lookup: undefined,
      headers: { ...options.headers, "x-requested-url": String(url) },
    }, callback);
    if (url.hostname === "down.example") queueMicrotask(() => req.emit("error", new Error("network down")));
    return req;
  };
  spyOn(http, "request").mockImplementation(request as typeof http.request);
  spyOn(https, "request").mockImplementation(request as typeof https.request);
  return { calls, connectedTo };
}

const png = () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });

function withAttachment(url: string) {
  return transcript([message("", {
    author: { id: "1", username: "u", avatar: "https://cdn.example/avatar.png" },
    attachments: [{ id: "1", filename: "f", size: 1, url, contentType: "image/png" }],
  })]);
}

describe("resolveMediaUrls", () => {
  test("downloads media and returns data URIs", async () => {
    mockNetwork(png);
    const map = await resolveMediaUrls(withAttachment("https://cdn.example/a.png"));
    expect(map.get("https://cdn.example/a.png")).toBe("data:image/png;base64,AQID");
    expect(map.get("https://cdn.example/avatar.png")).toBe("data:image/png;base64,AQID");
  });

  test("collects avatars, embeds, reactions, emoji, components and forwards", async () => {
    const { calls } = mockNetwork(png);
    await resolveMediaUrls(transcript([message("hi <:wave:111>", {
      author: { id: "1", username: "u", avatar: "https://cdn.example/avatar.png" },
      embeds: [{ image: { url: "https://cdn.example/embed.png" }, footer: { text: "f", iconUrl: "https://cdn.example/footer.png" } }],
      reactions: [{ emoji: { id: "222", name: "x", animated: true }, count: 1 }],
      components: [{
        type: 17, components: [
          { type: 13, file: { url: "https://cdn.example/file.pdf" } },
          { type: 11, media: { url: "https://cdn.example/thumb.png" } },
          { type: 12, items: [{ media: { url: "https://cdn.example/gallery.png" } }] },
          { type: 9, accessory: { type: 11, media: { url: "https://cdn.example/accessory.png" } } },
          { type: 9, accessory: { type: 2, emoji: { id: "333", name: "b" } } },
        ]
      }],
      messageSnapshots: [{ content: "", attachments: [{ id: "9", filename: "s", size: 1, url: "https://cdn.example/forwarded.png" }] }],
    })], { guild: { id: "5", name: "g", icon: "abc" } }));

    for (const expected of [
      "https://cdn.example/avatar.png",
      "https://cdn.example/embed.png",
      "https://cdn.example/footer.png",
      "https://cdn.example/file.pdf",
      "https://cdn.example/thumb.png",
      "https://cdn.example/gallery.png",
      "https://cdn.example/forwarded.png",
      "https://cdn.discordapp.com/emojis/111.webp?size=48&quality=lossless",
      "https://cdn.discordapp.com/emojis/222.gif?size=48&quality=lossless",
      "https://cdn.discordapp.com/emojis/333.webp?size=48&quality=lossless",
      "https://cdn.example/accessory.png",
      "https://cdn.discordapp.com/icons/5/abc.webp?size=64",
    ]) {
      expect(calls).toContain(expected);
    }
  });

  test("never requests internal or non-http addresses", async () => {
    const blocked = [
      "http://localhost/a.png",
      "http://app.localhost/a.png",
      "http://127.0.0.1/a.png",
      "http://127.8.8.8/a.png",
      "http://10.0.0.5/a.png",
      "http://192.168.1.1/a.png",
      "http://172.16.0.1/a.png",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]/a.png",
      "http://service.internal/a.png",
      "http://service.internal./a.png",
      "http://localhost./a.png",
      "http://0.1.2.3/a.png",
      "http://100.64.0.1/a.png",
      "http://100.127.255.255/a.png",
      "http://192.0.0.8/a.png",
      "http://198.19.0.1/a.png",
      "http://224.0.0.1/a.png",
      "http://255.255.255.255/a.png",
      "http://0x7f.1/a.png",
      "http://[::]/a.png",
      "http://[::7f00:1]/a.png",
      "http://[::ffff:127.0.0.1]/a.png",
      "http://[64:ff9b::127.0.0.1]/a.png",
      "http://[64:ff9b:1::1]/a.png",
      "http://[2001:0:7f00:1::]/a.png",
      "http://[2002:7f00:1::]/a.png",
      "http://[fd00::1]/a.png",
      "http://[fe80::1]/a.png",
      "http://[fe90::1]/a.png",
      "http://[febf::1]/a.png",
      "http://[ff02::1]/a.png",
      "file:///etc/passwd",
    ];
    for (const url of blocked) {
      const { calls } = mockNetwork(png);
      const map = await resolveMediaUrls(withAttachment(url));
      // The avatar is the only request, whatever form the blocked URL is normalised to
      expect(calls).toEqual(["https://cdn.example/avatar.png"]);
      expect(map.has(url)).toBe(false);
      await restoreNetwork();
    }
  });

  test("addresses next to the blocked ranges stay reachable", async () => {
    for (const host of ["100.128.0.1", "172.32.0.1", "198.20.0.1", "[2606:4700::1]", "[64:ff9b::808:808]"]) {
      const url = `http://${host}/a.png`;
      mockNetwork(png);
      expect((await resolveMediaUrls(withAttachment(url))).has(url)).toBe(true);
      await restoreNetwork();
    }
  });

  test("a name with any internal address is not requested", async () => {
    for (const addresses of [["127.0.0.1"], ["169.254.169.254"], [PUBLIC_IP, "10.0.0.1"], ["2606:4700::1", "fe90::1"]]) {
      const { calls } = mockNetwork(png, { "media.example": addresses });
      const map = await resolveMediaUrls(withAttachment("https://media.example/a.png"));
      expect(calls).toEqual(["https://cdn.example/avatar.png"]);
      expect(map.has("https://media.example/a.png")).toBe(false);
      await restoreNetwork();
    }
  });

  test("a redirect to a name with an internal address is not followed", async () => {
    const { calls } = mockNetwork(
      (url) => url.endsWith("/a.png")
        ? new Response(null, { status: 302, headers: { location: "http://rebind.example/secret" } })
        : png(),
      { "rebind.example": ["169.254.169.254"] },
    );
    const map = await resolveMediaUrls(withAttachment("https://cdn.example/a.png"));
    expect(calls).not.toContain("http://rebind.example/secret");
    expect(map.has("https://cdn.example/a.png")).toBe(false);
  });

  test("connects to the addresses that were checked", async () => {
    const hosts = { "cdn.example": [PUBLIC_IP, "2606:4700::1"] };
    const { connectedTo } = mockNetwork(png, hosts);
    await resolveMediaUrls(withAttachment("https://cdn.example/avatar.png"));
    expect(connectedTo).toEqual(hosts["cdn.example"]);
    expect(dns.lookup).toHaveBeenCalledTimes(1);
  });

  test("a redirect to an internal address is not followed", async () => {
    const { calls } = mockNetwork((url) =>
      url === "https://cdn.example/a.png"
        ? new Response(null, { status: 302, headers: { location: "http://169.254.169.254/secret" } })
        : png(),
    );
    const map = await resolveMediaUrls(withAttachment("https://cdn.example/a.png"));
    expect(calls).not.toContain("http://169.254.169.254/secret");
    expect(map.has("https://cdn.example/a.png")).toBe(false);
  });

  test("a redirect to a public address is followed and stored under the original URL", async () => {
    mockNetwork((url) =>
      url === "https://cdn.example/a.png"
        ? new Response(null, { status: 301, headers: { location: "/moved/a.png" } })
        : png(),
    );
    const map = await resolveMediaUrls(withAttachment("https://cdn.example/a.png"));
    expect(map.get("https://cdn.example/a.png")).toBe("data:image/png;base64,AQID");
  });

  test("redirect loops give up", async () => {
    const { calls } = mockNetwork(() => new Response(null, { status: 302, headers: { location: "https://cdn.example/a.png" } }));
    const map = await resolveMediaUrls(withAttachment("https://cdn.example/a.png"));
    expect(map.has("https://cdn.example/a.png")).toBe(false);
    // Two URLs are resolved (avatar and attachment), each allowed one request plus five redirects
    expect(calls.length).toBeLessThanOrEqual(12);
  });

  test("unsafe content types are never passed through", async () => {
    mockNetwork(() => new Response("<script>alert(1)</script>", { headers: { "content-type": "text/html" } }));
    const map = await resolveMediaUrls(withAttachment("https://cdn.example/page"));
    expect(map.get("https://cdn.example/page")?.startsWith("data:application/octet-stream;base64,")).toBe(true);
  });

  test("content type falls back to the file extension", async () => {
    mockNetwork(() => new Response(new Uint8Array([1]), { headers: { "content-type": "binary/octet-stream" } }));
    const map = await resolveMediaUrls(withAttachment("https://cdn.example/voice.ogg?x=1"));
    expect(map.get("https://cdn.example/voice.ogg?x=1")?.startsWith("data:audio/ogg;base64,")).toBe(true);
  });

  test("failed downloads are skipped", async () => {
    const { calls } = mockNetwork(() => new Response(null, { status: 404 }));
    const map = await resolveMediaUrls(withAttachment("https://down.example/a.png"));
    expect(calls).toHaveLength(2);
    expect(map.size).toBe(0);
  });

  test("compressed responses are decompressed", async () => {
    mockNetwork(() => new Response(gzipSync(new Uint8Array([1, 2, 3])), {
      headers: { "content-type": "image/png", "content-encoding": "gzip" },
    }));
    const map = await resolveMediaUrls(withAttachment("https://cdn.example/a.png"));
    expect(map.get("https://cdn.example/a.png")).toBe("data:image/png;base64,AQID");
  });

  test("an endless body is cut off at the size cap", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    mockNetwork((url) => url.endsWith("/a.png")
      ? new Response(new ReadableStream({
        async pull(controller) {
          await Bun.sleep(1);
          controller.enqueue(chunk);
        },
      }), { headers: { "content-type": "image/png" } })
      : png());
    const map = await resolveMediaUrls(withAttachment("https://cdn.example/a.png"));
    expect(map.has("https://cdn.example/a.png")).toBe(false);
    expect(map.has("https://cdn.example/avatar.png")).toBe(true);
  });
});
