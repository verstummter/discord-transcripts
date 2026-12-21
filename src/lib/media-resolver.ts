import dns from "node:dns/promises";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import { BlockList, isIPv6 } from "node:net";
import { pipeline, type Readable } from "node:stream";
import { createBrotliDecompress, createUnzip } from "node:zlib";
import type {
  TranscriptData,
  DiscordMessage,
  DiscordMessageSnapshot,
  DiscordEmbed,
  DiscordComponent,
} from "../types/discord.js";
import { emojiUrl, getAvatarUrl, guildIconUrl } from "./markdown.js";

const CONCURRENCY = 10;
const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB per resource
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 30_000; // per resource, including redirects

/**
 * Collect all media URLs from transcript data, download them,
 * and return a Map of original URL → base64 data URI.
 *
 * Use with `generateTranscriptHtml`:
 * ```ts
 * const mediaMap = await resolveMediaUrls(data);
 * const html = generateTranscriptHtml(data, { _resolvedMedia: mediaMap });
 * ```
 *
 * Or simply pass `embedMedia: true` to `createTranscript` and it's handled automatically.
 */
export async function resolveMediaUrls(
  data: TranscriptData,
): Promise<Map<string, string>> {
  const urls = new Set<string>();

  if (data.guild?.icon) urls.add(guildIconUrl(data.guild.id, data.guild.icon));

  for (const msg of data.messages) {
    collectMessageUrls(msg, urls);
    for (const threadMsg of msg.thread?.messages ?? []) {
      collectMessageUrls(threadMsg, urls);
    }
  }

  return downloadAll(urls);
}

function collectMessageUrls(msg: DiscordMessage, urls: Set<string>): void {
  for (const user of [msg.author, msg.referencedMessage?.author, msg.interaction?.user]) {
    if (user) urls.add(getAvatarUrl(user.id, user.avatar, user.discriminator));
  }

  for (const r of msg.reactions ?? []) {
    if (r.emoji.id) urls.add(emojiUrl(r.emoji.id, r.emoji.animated));
  }
  for (const comp of msg.components ?? []) collectComponentUrls(comp, urls);
  for (const answer of msg.poll?.answers ?? []) {
    const emoji = answer.pollMedia.emoji;
    if (emoji?.id) urls.add(emojiUrl(emoji.id, emoji.animated));
  }

  collectContentUrls(msg, urls);
  for (const snap of msg.messageSnapshots ?? []) collectContentUrls(snap, urls);
}

/** Text, attachments, embeds and stickers: the parts a message and a forwarded snapshot share */
function collectContentUrls(
  msg: DiscordMessageSnapshot,
  urls: Set<string>,
): void {
  for (const att of msg.attachments ?? []) {
    if (att.url) urls.add(att.url);
  }
  for (const embed of msg.embeds ?? []) collectEmbedUrls(embed, urls);
  for (const s of msg.stickers ?? []) {
    if (s.url) urls.add(s.url);
  }
  collectTextEmojis(msg.content, urls);
}

/** Extract custom emoji CDN URLs from any text that may contain Discord emoji markup */
function collectTextEmojis(text: string | undefined | null, urls: Set<string>): void {
  if (!text) return;
  const emojiPattern = /<(a?):(\w+):(\d+)>/g;
  let match: RegExpExecArray | null;
  while ((match = emojiPattern.exec(text)) !== null) {
    urls.add(emojiUrl(match[3], !!match[1]));
  }
}

function collectEmbedUrls(embed: DiscordEmbed, urls: Set<string>): void {
  if (embed.image?.url) urls.add(embed.image.url);
  if (embed.thumbnail?.url) urls.add(embed.thumbnail.url);
  if (embed.video?.url) urls.add(embed.video.url);
  if (embed.video?.proxyUrl) urls.add(embed.video.proxyUrl);
  if (embed.author?.iconUrl) urls.add(embed.author.iconUrl);
  if (embed.footer?.iconUrl) urls.add(embed.footer.iconUrl);

  collectTextEmojis(embed.description, urls);
  collectTextEmojis(embed.title, urls);
  for (const field of embed.fields ?? []) {
    collectTextEmojis(field.name, urls);
    collectTextEmojis(field.value, urls);
  }
  collectTextEmojis(embed.author?.name, urls);
  collectTextEmojis(embed.footer?.text, urls);
}

function collectComponentUrls(comp: DiscordComponent, urls: Set<string>): void {
  if (comp.emoji?.id) urls.add(emojiUrl(comp.emoji.id, comp.emoji.animated));
  if (comp.accessory) collectComponentUrls(comp.accessory, urls);
  for (const item of comp.items ?? []) {
    if (item.media?.url) urls.add(item.media.url);
  }
  if (comp.media?.url) urls.add(comp.media.url);
  if (comp.file?.url) urls.add(comp.file.url);
  collectTextEmojis(comp.content, urls);
  for (const child of comp.components ?? []) collectComponentUrls(child, urls);
}

/** Download all URLs with concurrency limit, return map of URL → data URI */
async function downloadAll(urls: Set<string>): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const queue = [...urls];
  let idx = 0;

  async function worker(): Promise<void> {
    while (idx < queue.length) {
      const url = queue[idx++];
      const dataUri = await downloadAsDataUri(url);
      if (dataUri) result.set(url, dataUri);
    }
  }

  const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker());
  await Promise.all(workers);
  return result;
}

const SAFE_CONTENT_TYPES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif",
  "audio/ogg", "audio/mpeg", "audio/wav", "audio/webm", "audio/aac", "audio/flac", "audio/mp4",
  "video/mp4", "video/webm", "video/ogg", "video/quicktime",
  "application/ogg",
]);

/** Map URL file extensions to safe MIME types (fallback when server returns unexpected content-type) */
const EXT_TO_MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", avif: "image/avif",
  ogg: "audio/ogg", oga: "audio/ogg", mp3: "audio/mpeg", wav: "audio/wav",
  m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac", opus: "audio/ogg",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
};

function mimeFromUrl(url: string): string | undefined {
  try {
    const path = new URL(url).pathname.toLowerCase();
    const dot = path.lastIndexOf(".");
    if (dot < 0) return undefined;
    return EXT_TO_MIME[path.slice(dot + 1)];
  } catch { return undefined; }
}

const INTERNAL_HOSTNAME = /(^|\.)(localhost|local|internal)\.?$/;

/** IPv6 is limited to global unicast plus NAT64, which IPv6-only networks use to reach IPv4 hosts */
const allowedIPv6 = new BlockList();
allowedIPv6.addSubnet("2000::", 3, "ipv6");
allowedIPv6.addSubnet("64:ff9b::", 96, "ipv6");

const blockedAddresses = new BlockList();
blockedAddresses.addSubnet("2001::", 23, "ipv6"); // Teredo and other protocol assignments
blockedAddresses.addSubnet("2002::", 16, "ipv6"); // 6to4
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15], // benchmarking
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) {
  blockedAddresses.addSubnet(network, prefix, "ipv4");
  blockedAddresses.addSubnet(`64:ff9b::${network}`, 96 + prefix, "ipv6");
}

function isPublicAddress(address: string): boolean {
  if (!isIPv6(address)) return !blockedAddresses.check(address, "ipv4");
  return allowedIPv6.check(address, "ipv6") && !blockedAddresses.check(address, "ipv6");
}

/** GET a URL without following redirects, refusing hosts on internal networks (SSRF) */
async function requestPublic(url: URL, signal: AbortSignal): Promise<http.IncomingMessage> {
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Unsupported protocol");
  if (INTERNAL_HOSTNAME.test(url.hostname)) throw new Error("Internal hostname");

  const addresses = await dns.lookup(url.hostname.replace(/^\[|\]$/g, ""), { all: true });
  if (!addresses.every(({ address }) => isPublicAddress(address))) throw new Error("Internal address");

  const { request } = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    request(url, {
      headers: {
        "User-Agent": "discord-transcripts/media-resolver",
        Accept: "*/*",
        "Accept-Encoding": "identity",
      },
      signal,
      // A pooled socket may have been opened to an address that was never checked
      agent: false,
      // Connect to the checked addresses: a second DNS query could return different ones
      lookup: (_hostname, options, callback) => {
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      },
    }, resolve)
      .on("error", reject)
      // Without this listener Node drops a 101 response and the promise never settles
      .on("upgrade", (_res, socket) => {
        socket.destroy();
        reject(new Error("Unexpected protocol upgrade"));
      })
      .end();
  });
}

/** Response body, decompressed for servers that ignore `Accept-Encoding: identity` */
function decodedBody(res: http.IncomingMessage): Readable {
  const encoding = res.headers["content-encoding"]?.toLowerCase();
  // Pipeline errors also surface while reading the returned stream
  if (encoding === "br") return pipeline(res, createBrotliDecompress(), () => {});
  if (encoding === "gzip" || encoding === "deflate") return pipeline(res, createUnzip(), () => {});
  return res;
}

async function readBody(res: http.IncomingMessage): Promise<Buffer | null> {
  if (Number(res.headers["content-length"]) > MAX_FILE_SIZE) {
    res.destroy();
    return null;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of decodedBody(res)) {
    size += chunk.length;
    if (size > MAX_FILE_SIZE) return null; // leaving the loop destroys the stream
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function downloadAsDataUri(url: string): Promise<string | null> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    // A DNS lookup cannot be aborted, so the timeout has to be raced
    return await Promise.race([fetchDataUri(url, signal), once(signal, "abort").then(() => null)]);
  } catch {
    return null;
  }
}

async function fetchDataUri(url: string, signal: AbortSignal): Promise<string | null> {
  let current = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await requestPublic(current, signal);
    const { statusCode = 0, headers } = res;
    if (statusCode >= 200 && statusCode < 300) return toDataUri(res, url);

    res.destroy();
    if (statusCode < 300 || statusCode >= 400 || !headers.location) return null;
    current = new URL(headers.location, current);
  }
  return null;
}

async function toDataUri(res: http.IncomingMessage, url: string): Promise<string | null> {
  const body = await readBody(res);
  if (!body) return null;

  const rawType = (res.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  // Servers often send a generic type; the extension keeps audio and video playable
  const contentType = [rawType, mimeFromUrl(url)].find((type) => type && SAFE_CONTENT_TYPES.has(type))
    ?? "application/octet-stream";
  return `data:${contentType};base64,${body.toString("base64")}`;
}
