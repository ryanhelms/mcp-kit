import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ViewHtml } from "./types.js";

export interface LoadedHtml {
  text: string;
  /** SHA-256 of the text, hex. */
  hash: string;
  /** A strong entity tag for the HTML. */
  etag: string;
}

/** Reads per definition: the HTML is read once per process, however often a view registers. */
const loaded = new WeakMap<object, LoadedHtml>();
let reads = 0;

/** How many times a view's HTML file has been read since the process started. */
export function htmlReadCount(): number {
  return reads;
}

function hashed(text: string): LoadedHtml {
  const hash = createHash("sha256").update(text, "utf8").digest("hex");
  return { text, hash, etag: `"sha256-${hash}"` };
}

/** Loads a view's HTML, once per definition object. */
export function loadHtml(owner: object, html: ViewHtml): LoadedHtml {
  const cached = loaded.get(owner);
  if (cached) return cached;
  let text: string;
  if (typeof html === "object" && !(html instanceof URL)) {
    text = html.text;
  } else {
    reads += 1;
    text = readFileSync(html, "utf8");
  }
  const out = hashed(text);
  loaded.set(owner, out);
  return out;
}

/** A non-empty HTML5 document: it starts with the HTML5 doctype. */
export function isHtmlDocument(text: string | undefined): boolean {
  return typeof text === "string" && /^\s*<!doctype html>/i.test(text);
}
